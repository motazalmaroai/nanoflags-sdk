package nanoflags

// Reliability matrix (docs/reliability/sdk-matrix.md): goroutines, repeated Close, context cancellation, hangs, many clients.
// Run with `go test -race`.

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// hangingClient never answers: every request waits for its context (like an unreachable edge behind a black-holing firewall).
func hangingClient() *http.Client {
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
}

// stallingBodyClient answers 200 with headers at once and a body that never delivers (until the request context ends).
func stallingBodyClient() *http.Client {
	return &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		pr, pw := io.Pipe()
		go func() {
			<-r.Context().Done()
			_ = pw.CloseWithError(r.Context().Err())
		}()
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: pr, Request: r}, nil
	})}
}

// sdkGoroutines counts the goroutines that run code of the client (not the fake edge, not the test).
func sdkGoroutines() (n int, dump string) {
	buf := make([]byte, 1<<20)
	buf = buf[:runtime.Stack(buf, true)]
	for _, block := range strings.Split(string(buf), "\n\n") {
		if strings.Contains(block, "fakeEdge") || strings.Contains(block, "goroutinesSettle") || strings.Contains(block, "testing.tRunner") || strings.Contains(block, "httptest") {
			continue
		}
		if strings.Contains(block, "nanoflags-sdk/go.(*Client)") || strings.Contains(block, "nanoflags-sdk/go.(*listeners)") || strings.Contains(block, "nanoflags-sdk/go.(*eventQueue)") || strings.Contains(block, "nanoflags-sdk/go.(*verifier)") || strings.Contains(block, "nanoflags-sdk/go.(*sessionCache)") {
			n++
			dump += block + "\n\n"
		}
	}
	return n, dump
}

// goroutinesSettle waits until no goroutine of the client is left (the base argument is kept for readability of the call sites).
func goroutinesSettle(t *testing.T, _ int) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		n, dump := sdkGoroutines()
		if n == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d goroutines of the client are still running after Close:\n%s", n, dump)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestCloseIsIdempotentAndConcurrentSafe(t *testing.T) {
	base := runtime.NumGoroutine()
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	c, err := New(testKey, e.options()...)
	if err != nil {
		t.Fatal(err)
	}
	if err := waitReady(t, c); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _ = c.Close() }()
	}
	wg.Wait()
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	// Evaluations keep working on the last configuration; calls that would need the edge fail loudly, never hang.
	if got := c.StringVariation("accent", nil, "x"); got != "blue" {
		t.Fatalf("after Close: %q", got)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := c.Refresh(ctx); err == nil {
		t.Fatal("Refresh after Close should report an error")
	}
	if err := c.Flush(ctx); err != nil && ctx.Err() != nil {
		t.Fatalf("Flush after Close hung: %v", err)
	}
	if err := c.WaitForReady(ctx); err != nil {
		t.Fatalf("WaitForReady after Close with a configuration: %v", err)
	}
	e.closeSockets(1001)
	e.srv.Close()
	goroutinesSettle(t, base)
}

func TestCloseWhileFirstRequestHangs(t *testing.T) {
	base := runtime.NumGoroutine()
	c, err := New(testKey, WithBaseURL("http://edge.invalid"), WithHTTPClient(hangingClient()), WithoutVerification(), WithEvents(EventsOptions{Disabled: true}))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := c.WaitForReady(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("WaitForReady while loading: %v", err)
	}
	// Evaluation before readiness returns the fallback, immediately.
	if !c.BoolVariation("checkout", nil, true) || c.Revision() != -1 || c.Status() != StatusNotReady {
		t.Fatalf("before ready: revision %d status %s", c.Revision(), c.Status())
	}
	start := time.Now()
	done := make(chan struct{})
	go func() { _ = c.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Close did not return while the first request was hanging")
	}
	if time.Since(start) > 4*time.Second {
		t.Fatalf("Close took %s", time.Since(start))
	}
	// After Close the readiness wait is released.
	if err := c.WaitForReady(context.Background()); err == nil || !errors.Is(err, ErrNotReady) {
		t.Fatalf("WaitForReady after Close without configuration: %v", err)
	}
	goroutinesSettle(t, base)
}

func TestRequestTimeoutOnHangingEdgeAndOnStalledBody(t *testing.T) {
	for name, hc := range map[string]*http.Client{"no answer": hangingClient(), "headers then a stalled body": stallingBodyClient()} {
		t.Run(name, func(t *testing.T) {
			c, err := New(testKey, WithBaseURL("http://edge.invalid"), WithHTTPClient(hc), WithoutVerification(), WithEvents(EventsOptions{Disabled: true}), func(cfg *config) { cfg.requestTimeout = 300 * time.Millisecond }, WithPollInterval(0))
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			r := record(c)
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err = c.WaitForReady(ctx)
			if err == nil || ctx.Err() != nil {
				t.Fatalf("WaitForReady: %v (ctx %v)", err, ctx.Err())
			}
			var ne *Error
			if !errors.As(err, &ne) || ne.Code != ErrNetwork {
				t.Fatalf("error %#v", err)
			}
			eventually(t, "the error to be reported", func() bool { return r.hasError(ErrNetwork) })
			if c.Status() != StatusNotReady {
				t.Fatalf("status %s", c.Status())
			}
		})
	}
}

func TestRefreshHonoursCallerContextAndLeavesTheClientUsable(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	var hang atomic.Bool
	hc := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if hang.Load() && r.URL.Path == "/v1/bundle" {
			<-r.Context().Done()
			return nil, r.Context().Err()
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
	c := must(t)(New(testKey, e.options(WithHTTPClient(hc), WithLive(false), WithStreaming(false))...))
	if err := waitReady(t, c); err != nil {
		t.Fatal(err)
	}
	hang.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	if err := c.Refresh(ctx); err == nil {
		t.Fatal("Refresh with an expired context should fail")
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("Refresh ignored its context: %s", time.Since(start))
	}
	// Cancelled context: immediate error as well.
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if err := c.Refresh(cctx); err == nil {
		t.Fatal("Refresh with a cancelled context should fail")
	}
	if c.StringVariation("accent", nil, "x") != "blue" {
		t.Fatal("evaluation broke after cancelled refreshes")
	}
	hang.Store(false)
	e.set(2, bundleText(2, typedFlags))
	if err := c.Refresh(context.Background()); err != nil || c.Revision() != 2 || c.Status() != StatusReady {
		t.Fatalf("recovery: err %v revision %d status %s", err, c.Revision(), c.Status())
	}
}

func TestWaitForReadyCancellationDoesNotStopLoading(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	gate := make(chan struct{})
	hc := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		select {
		case <-gate:
		case <-r.Context().Done():
			return nil, r.Context().Err()
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
	c := must(t)(New(testKey, e.options(WithHTTPClient(hc), WithLive(false), WithStreaming(false))...))
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if err := c.WaitForReady(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v", err)
	}
	close(gate)
	if err := waitReady(t, c); err != nil {
		t.Fatalf("the client should have finished loading: %v", err)
	}
	if c.Revision() != 1 {
		t.Fatal(c.Revision())
	}
}

func TestEdgeDownRecoveryAndStoredBundle(t *testing.T) {
	e := newFakeEdge(t)
	e.set(4, bundleText(4, typedFlags))
	store := FileStore(filepath.Join(t.TempDir(), "cache.json"))
	c1, err := New(testKey, e.options(WithStore(store), WithLive(false), WithStreaming(false))...)
	if err != nil {
		t.Fatal(err)
	}
	if err := waitReady(t, c1); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the bundle to be persisted", func() bool {
		d, _ := store.Load(context.Background())
		return len(d) > 0
	})
	_ = c1.Close()
	// Edge down (503): a restarted process still evaluates, stale, and recovers when the edge is back.
	var down atomic.Bool
	down.Store(true)
	hc := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if down.Load() {
			return &http.Response{StatusCode: 503, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("down")), Request: r}, nil
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
	c2 := must(t)(New(testKey, e.options(WithStore(store), WithHTTPClient(hc), WithLive(false), WithStreaming(false), WithPollInterval(300*time.Millisecond))...))
	r := record(c2)
	if err := waitReady(t, c2); err != nil {
		t.Fatalf("offline start with a stored bundle: %v", err)
	}
	if c2.Status() != StatusStale || c2.Revision() != 4 || c2.StringVariation("accent", nil, "x") != "blue" {
		t.Fatalf("status %s revision %d", c2.Status(), c2.Revision())
	}
	eventually(t, "an http error to be reported", func() bool { return r.hasError(ErrHTTP) })
	down.Store(false)
	eventually(t, "recovery to ready", func() bool { return c2.Status() == StatusReady })
}

func TestOfflineColdStartWithoutBundleIsLoudAndRecovers(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	var down atomic.Bool
	down.Store(true)
	hc := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if down.Load() {
			return nil, errors.New("dial tcp: no route to host")
		}
		return http.DefaultTransport.RoundTrip(r)
	})}
	c := must(t)(New(testKey, e.options(WithHTTPClient(hc), WithLive(false), WithStreaming(false), WithPollInterval(200*time.Millisecond))...))
	err := waitReady(t, c)
	var ne *Error
	if !errors.As(err, &ne) || ne.Code != ErrNetwork {
		t.Fatalf("WaitForReady must say why: %v", err)
	}
	if c.StringVariation("accent", nil, "fallback") != "fallback" || len(c.AllFlags(nil)) != 0 {
		t.Fatal("fallbacks expected")
	}
	down.Store(false)
	eventually(t, "recovery", func() bool { return c.Status() == StatusReady && c.StringVariation("accent", nil, "x") == "blue" })
}

func TestManyClientsAndConcurrentEvaluationDuringUpdates(t *testing.T) {
	base := runtime.NumGoroutine()
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	const n = 40
	clients := make([]*Client, n)
	for i := range clients {
		c, err := New(testKey, e.options(WithPollInterval(50*time.Millisecond))...)
		if err != nil {
			t.Fatal(err)
		}
		clients[i] = c
	}
	for _, c := range clients {
		if err := waitReady(t, c); err != nil {
			t.Fatal(err)
		}
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var bad atomic.Int64
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				c := clients[(g+i)%n]
				if v := c.StringVariation("accent", Context{"key": "u"}, "x"); v != "blue" && v != "green" {
					bad.Add(1)
				}
				_ = c.AllFlags(Context{"key": "u"})
				_, _ = c.BoolVariationDetail("rollout", Context{"key": "u"}, false)
			}
		}(g)
	}
	for rev := int64(2); rev <= 6; rev++ {
		accent := "green"
		if rev%2 == 1 {
			accent = "blue"
		}
		e.publish(rev, bundleText(rev, strings.Replace(typedFlags, `"default":"blue"`, `"default":"`+accent+`"`, 1)))
		time.Sleep(60 * time.Millisecond)
	}
	close(stop)
	wg.Wait()
	if bad.Load() != 0 {
		t.Fatalf("%d evaluations returned an unexpected value", bad.Load())
	}
	eventually(t, "every client on revision 6", func() bool {
		for _, c := range clients {
			if c.Revision() != 6 {
				return false
			}
		}
		return true
	})
	var cw sync.WaitGroup
	for _, c := range clients {
		cw.Add(1)
		go func(c *Client) { defer cw.Done(); _ = c.Close() }(c)
	}
	cw.Wait()
	e.closeSockets(1001)
	e.srv.Close()
	goroutinesSettle(t, base)
}

func TestListenersThatPanicOrBlockDoNotBreakTheClient(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	c := must(t)(New(testKey, e.options(WithLive(false), WithStreaming(false))...))
	c.OnChange(func(ChangeEvent) { panic("listener") })
	c.OnError(func(error) { panic("listener") })
	c.OnStatus(func(Status) { panic("listener") })
	block := make(chan struct{})
	c.OnChange(func(ChangeEvent) { <-block })
	defer close(block)
	if err := waitReady(t, c); err != nil {
		t.Fatal(err)
	}
	e.set(2, bundleText(2, typedFlags))
	if err := c.Refresh(context.Background()); err != nil || c.Revision() != 2 {
		t.Fatalf("refresh with misbehaving listeners: %v rev %d", err, c.Revision())
	}
}

func TestEvaluationNeverPanicsOnOddInput(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	c := must(t)(New(testKey, e.options(WithLive(false), WithStreaming(false))...))
	if err := waitReady(t, c); err != nil {
		t.Fatal(err)
	}
	cyc := Context{"key": "u"}
	cyc["self"] = cyc
	contexts := []Context{nil, {}, {"key": nil}, {"key": 5}, {"key": []any{1, "a"}}, {"plan": map[string]any{"a": 1}}, {"key": make(chan int)}, {"key": func() {}}, {"key": float64(1) / float64(len(os.Args)-len(os.Args))}, {"x": strings.Repeat("a", 1<<20)}}
	for _, ctx := range contexts {
		_ = c.BoolVariation("checkout", ctx, true)
		_ = c.StringVariation("accent", ctx, "x")
		_ = c.Float64Variation("limit", ctx, 1)
		_ = c.JSONVariation("layout", ctx, nil)
		_ = c.AllFlags(ctx)
		_ = c.Evaluate("checkout", ctx, nil)
	}
	for _, key := range []string{"", "__proto__", "constructor", strings.Repeat("k", 1<<16), "a\x00b", "\xff\xfe"} {
		if !c.BoolVariation(key, nil, true) {
			t.Fatalf("key %q", key)
		}
	}
	// Close the client while evaluations are in flight.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 2000; j++ {
				_ = c.BoolVariation("checkout", Context{"key": j, "plan": "beta"}, false)
			}
		}()
	}
	_ = c.Close()
	wg.Wait()
}

func TestStoreThatFailsOrHangsDoesNotBlockStartup(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	hung := hungStore{}
	c := must(t)(New(testKey, e.options(WithStore(hung), WithLive(false), WithStreaming(false))...))
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	if err := c.WaitForReady(ctx); err != nil {
		t.Fatalf("a store that never answers must not prevent loading from the edge: %v", err)
	}
	if c.Revision() != 1 {
		t.Fatal(c.Revision())
	}
	failing := failingStore{}
	c2 := must(t)(New(testKey, e.options(WithStore(failing), WithLive(false), WithStreaming(false))...))
	if err := waitReady(t, c2); err != nil || c2.Status() != StatusReady {
		t.Fatalf("failing store: %v %s", err, c2.Status())
	}
	_ = os.Remove("")
}

type hungStore struct{}

func (hungStore) Load(ctx context.Context) ([]byte, error) { <-ctx.Done(); return nil, ctx.Err() }
func (hungStore) Save(ctx context.Context, _ []byte) error { <-ctx.Done(); return ctx.Err() }

type failingStore struct{}

func (failingStore) Load(context.Context) ([]byte, error) { return nil, errors.New("disk on fire") }
func (failingStore) Save(context.Context, []byte) error   { return errors.New("disk on fire") }

func TestCloseDoesNotWaitForAListenerThatNeverReturns(t *testing.T) {
	e := newFakeEdge(t)
	e.set(1, bundleText(1, typedFlags))
	c, err := New(testKey, e.options(WithLive(false), WithStreaming(false))...)
	if err != nil {
		t.Fatal(err)
	}
	block := make(chan struct{})
	defer close(block)
	entered := make(chan struct{}, 1)
	c.OnChange(func(ChangeEvent) {
		select {
		case entered <- struct{}{}:
		default:
		}
		<-block
	})
	if err := waitReady(t, c); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("listener was not called")
	}
	done := make(chan struct{})
	go func() { _ = c.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Close hangs while a user callback never returns")
	}
}
