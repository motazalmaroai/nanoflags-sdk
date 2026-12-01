/**
 * Reliability matrix (docs/reliability/sdk-matrix.md): behaviour of the JS client against a fake edge when the
 * network, the store or the application misbehave. Each `describe` is one scenario row of the matrix.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type Bundle, type ClientOptions, type NanoFlagsClient, type NanoFlagsError, type Store, type WebSocketConstructor } from "../src/index";
import { BASE, SERVER_KEY, bundleResponse, makeBundle, memoryStore, mockEdge, tick } from "./helpers";
import { makeSigner, mockRoutes, signedResponse } from "./v2helpers";

const clients: NanoFlagsClient[] = [];
function make(opts: Partial<ClientOptions> = {}) {
  const c = createClient({ sdkKey: SERVER_KEY, baseUrl: BASE, streaming: false, pollIntervalMs: 0, events: false, store: false, ...opts });
  clients.push(c);
  return c;
}
const errorsOf = (c: NanoFlagsClient) => {
  const errors: NanoFlagsError[] = [];
  c.on("error", (e) => errors.push(e as NanoFlagsError));
  return errors;
};
afterEach(() => {
  clients.splice(0).forEach((c) => c.close());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("initial load failure, then recovery by polling", () => {
  it("failed → ready without any call by the application, with growing back-off", async () => {
    vi.useFakeTimers();
    const edge = mockEdge({ bundle: new TypeError("fetch failed") });
    const c = make({ fetch: edge.fetch, pollIntervalMs: 30_000 });
    const states: string[] = [];
    c.on("state", (e) => states.push(e.state));
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(0);
    await c.ready();
    expect(c.state).toBe("failed");
    expect(c.boolean("checkout-v2", true)).toBe(true);
    edge.replies.bundle = bundleResponse(makeBundle(7));
    await vi.advanceTimersByTimeAsync(2_000); // first retry is 1s ± 20%
    expect(c.state).toBe("ready");
    expect(c.revision).toBe(7);
    expect(c.lastError).toBeNull();
    expect(states).toEqual(["failed", "ready"]);
  });
});

describe("hang on first load", () => {
  it("a fetch that ignores the abort signal cannot keep ready() pending forever", async () => {
    vi.useFakeTimers();
    const hang = vi.fn(() => new Promise<Response>(() => undefined));
    const c = make({ fetch: hang as unknown as typeof fetch });
    errorsOf(c);
    let ready = false;
    void c.ready().then(() => (ready = true));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(ready).toBe(true);
    expect(c.state).toBe("failed");
    expect(c.lastError?.code).toBe("TIMEOUT");
  });

  it("headers arrive but the body never does: the 10 s timeout still applies and the client recovers", async () => {
    vi.useFakeTimers();
    let stalls = true;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!stalls) return bundleResponse(makeBundle(5));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const c = make({ fetch: fetchImpl as unknown as typeof fetch, pollIntervalMs: 30_000 });
    errorsOf(c);
    let ready = false;
    void c.ready().then(() => (ready = true));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(ready).toBe(true);
    expect(c.state).toBe("failed");
    expect(c.lastError?.code).toBe("TIMEOUT");
    stalls = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.state).toBe("ready"); // the single-flight request is not stuck: the next poll goes through
    expect(c.revision).toBe(5);
  });

  it("a body that stalls and ignores the abort signal is also cut off", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 }));
    const c = make({ fetch: fetchImpl as unknown as typeof fetch });
    errorsOf(c);
    let ready = false;
    void c.ready().then(() => (ready = true));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(ready).toBe(true);
    expect(c.lastError?.code).toBe("TIMEOUT");
  });

  it("a persistence layer that never answers does not keep ready() pending when the edge is down", async () => {
    vi.useFakeTimers();
    const store: Store = { get: () => new Promise<string | null>(() => undefined), set: async () => undefined };
    const c = make({ fetch: mockEdge().fetch, store });
    errorsOf(c);
    let ready = false;
    void c.ready().then(() => (ready = true));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(ready).toBe(true);
    expect(c.state).toBe("failed");
  });

  it("a persistence layer that never answers does not delay a bundle from the edge", async () => {
    const store: Store = { get: () => new Promise<string | null>(() => undefined), set: async () => undefined };
    const c = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(2)) }).fetch, store });
    await c.ready();
    expect(c.state).toBe("ready");
  });
});

describe("edge down while a stored bundle exists", () => {
  it("serves the stored bundle as stale with lastError, then turns ready when the edge is back", async () => {
    vi.useFakeTimers();
    const store = memoryStore();
    await make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(4)) }).fetch, store }).ready();
    await vi.advanceTimersByTimeAsync(5);
    const edge = mockEdge({ bundle: new Response("down", { status: 503 }) });
    const c = make({ fetch: edge.fetch, store, pollIntervalMs: 30_000 });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(0);
    await c.ready();
    expect(c.state).toBe("stale");
    expect(c.revision).toBe(4);
    expect(c.lastError).toMatchObject({ code: "HTTP_ERROR", httpStatus: 503 });
    expect(c.string("search-ranking", "fb")).toBe("relevance-v4");
    edge.replies.bundle = bundleResponse(makeBundle(5));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(c.state).toBe("ready");
    expect(c.revision).toBe(5);
    expect(c.lastError).toBeNull();
  });
});

describe("offline cold start", () => {
  it("without a stored bundle: failed, fallbacks, allFlags() is empty, nothing throws", async () => {
    const c = make({ fetch: mockEdge().fetch, store: memoryStore() });
    errorsOf(c);
    await c.ready();
    expect(c.state).toBe("failed");
    expect(c.allFlags({ key: "u" })).toEqual({});
    expect(c.evaluate("checkout-v2", false)).toMatchObject({ value: false, errorCode: "CONFIG_NOT_LOADED" });
    expect(c.number("max-items", 9)).toBe(9);
  });

  it("with a stored bundle: stale, real values, no network answer needed", async () => {
    const store = memoryStore();
    await make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(3)) }).fetch, store }).ready();
    await tick();
    const c = make({ fetch: mockEdge().fetch, store });
    errorsOf(c);
    await c.ready();
    expect(c.state).toBe("stale");
    expect(c.number("max-items", 1)).toBe(20);
    expect(Object.keys(c.allFlags()).sort()).toEqual(["checkout-v2", "layout", "max-items", "search-ranking"]);
  });

  it("a corrupt stored value is ignored like an empty store", async () => {
    const c = make({ fetch: mockEdge().fetch, store: memoryStore("{not json") });
    errorsOf(c);
    await c.ready();
    expect(c.state).toBe("failed");
  });

  it("a store whose get() rejects is ignored", async () => {
    const store: Store = { get: () => Promise.reject(new Error("boom")), set: async () => undefined };
    const c = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(1)) }).fetch, store });
    errorsOf(c);
    await c.ready();
    expect(c.state).toBe("ready");
  });

  it("a store whose set() rejects or throws does not affect the client", async () => {
    const store: Store = { get: async () => null, set: () => Promise.reject(new Error("quota")) };
    const c = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(1)) }).fetch, store });
    const errors = errorsOf(c);
    await c.ready();
    await tick();
    expect(c.state).toBe("ready");
    expect(errors.map((e) => e.code)).toEqual(["store"]);
  });
});

describe("refresh after a network change", () => {
  it("the browser `online` event triggers a revalidation and recovers a stale client", async () => {
    vi.useFakeTimers();
    const listeners: Record<string, () => void> = {};
    vi.stubGlobal("addEventListener", (name: string, fn: () => void) => void (listeners[name] = fn));
    vi.stubGlobal("removeEventListener", (name: string) => void delete listeners[name]);
    // A browser-like page: `online` is only listened to when a document exists.
    vi.stubGlobal("document", { visibilityState: "visible", addEventListener() {}, removeEventListener() {} });
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(2)) });
    const c = make({ fetch: edge.fetch });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe("ready");
    edge.replies.bundle = new TypeError("network changed");
    await c.refresh();
    expect(c.state).toBe("stale");
    edge.replies.bundle = bundleResponse(makeBundle(3));
    expect(typeof listeners.online).toBe("function");
    listeners.online!();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe("ready");
    expect(c.revision).toBe(3);
    c.close();
    expect(listeners.online).toBeUndefined(); // listener removed on close
  });

  it("refresh() never rejects and reports the failure through state/lastError", async () => {
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(2)) });
    const c = make({ fetch: edge.fetch });
    errorsOf(c);
    await c.ready();
    edge.replies.bundle = new Error("offline");
    await expect(c.refresh()).resolves.toBeUndefined();
    expect(c.state).toBe("stale");
    expect(c.lastError?.code).toBe("EDGE_UNREACHABLE");
  });
});

describe("streaming drop and reconnect", () => {
  const sse = (chunks: string[], hold = false) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const ch of chunks) controller.enqueue(new TextEncoder().encode(ch));
          if (!hold) controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

  it("a stream that errors mid-way reconnects with back-off, and polling keeps working meanwhile", async () => {
    vi.useFakeTimers();
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    let n = 0;
    edge.replies.stream = () => {
      n++;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(": hello\n\n"));
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 },
      );
    };
    const c = make({ fetch: edge.fetch, streaming: true, live: false, pollIntervalMs: 5_000 });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(n).toBeGreaterThanOrEqual(3);
    expect(n).toBeLessThan(15); // back-off, not a reconnect storm
    edge.replies.bundle = bundleResponse(makeBundle(2));
    await vi.advanceTimersByTimeAsync(6_500);
    expect(c.revision).toBe(2); // polled although the stream is broken
  });

  it("a revision announced over the stream is fetched, then the stream reconnects after it drops", async () => {
    vi.useFakeTimers();
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    edge.replies.stream = () => sse(['event: revision\ndata: {"revision":2,"checksum":"c2"}\n\n']);
    const c = make({ fetch: edge.fetch, streaming: true, live: false });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(0);
    edge.replies.bundle = bundleResponse(makeBundle(2));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(c.revision).toBe(2);
    expect(edge.count("/v1/stream")).toBeGreaterThanOrEqual(2);
  });

  it("a stream refused with 401 is not retried (polling reports the key problem)", async () => {
    vi.useFakeTimers();
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    edge.replies.stream = new Response("", { status: 401 });
    const c = make({ fetch: edge.fetch, streaming: true, live: false });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(edge.count("/v1/stream")).toBe(1);
    expect(c.transport).toBe("poll");
  });

  it("a live socket that drops reconnects, and the client keeps its bundle", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: unknown }) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      constructor(readonly url: string) {
        sockets.push(this);
      }
      send() {}
      close() {
        this.onclose?.({ code: 1000 });
      }
    }
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    const c = make({ fetch: edge.fetch, streaming: true, webSocket: FakeSocket as unknown as WebSocketConstructor });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(10);
    expect(sockets).toHaveLength(1);
    sockets[0]!.onopen?.({});
    sockets[0]!.onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(c.revision).toBe(1);
    expect(c.boolean("checkout-v2", true, { key: "x" })).toBe(false);
  });
});

describe("signature failure", () => {
  it("a tampered bundle keeps the bundle in use, reports lastError and turns stale; the next good answer recovers", async () => {
    const signer = await makeSigner("k1");
    const good = await signedResponse(signer, makeBundle(1));
    const edge = mockRoutes({ "/v1/bundle": good });
    const c = make({ fetch: edge.fetch, verify: { publicKeys: [signer.publicJwk], require: true } });
    const errors = errorsOf(c);
    await c.ready();
    expect(c.state).toBe("ready");
    edge.routes["/v1/bundle"] = await signedResponse(signer, makeBundle(2), { tamper: (b) => b.replace("relevance-v2", "relevance-evil") });
    await c.refresh();
    expect(errors.at(-1)?.code).toBe("signature");
    expect(c.revision).toBe(1);
    expect(c.state).toBe("stale");
    expect(c.lastError).toMatchObject({ code: "BUNDLE_REJECTED", reason: "signature" });
    expect(c.string("search-ranking", "fb")).toBe("relevance-v1");
    edge.routes["/v1/bundle"] = await signedResponse(signer, makeBundle(3));
    await c.refresh();
    expect(c.state).toBe("ready");
    expect(c.revision).toBe(3);
  });

  it("a signature failure on the very first load leaves the client failed with the fallbacks", async () => {
    const signer = await makeSigner("k1");
    const other = await makeSigner("k1");
    const c = make({ fetch: mockRoutes({ "/v1/bundle": await signedResponse(other, makeBundle(1)) }).fetch, verify: { publicKeys: [signer.publicJwk], require: true } });
    errorsOf(c);
    await c.ready();
    expect(c.state).toBe("failed");
    expect(c.lastError).toMatchObject({ code: "BUNDLE_REJECTED", reason: "signature" });
    expect(c.boolean("checkout-v2", true)).toBe(true);
  });
});

describe("evaluation APIs never throw", () => {
  const hostile: [string, unknown][] = [
    ["null context", null],
    ["number context", 42],
    ["string context", "u1"],
    ["array context", [1, 2]],
    ["throwing getter", Object.defineProperty({}, "key", { enumerable: true, get() { throw new Error("getter"); } })],
    ["BigInt attribute", { key: "u", n: 10n }],
    ["circular attribute", (() => { const o: Record<string, unknown> = { key: "u" }; o.self = o; return o; })()],
    ["Symbol attribute", { key: "u", s: Symbol("x") }],
    ["proxy that throws", new Proxy({}, { get() { throw new Error("proxy"); }, ownKeys() { throw new Error("proxy"); } })],
    ["NaN and Infinity", { key: "u", signedIn: NaN, region: Infinity }],
  ];
  for (const events of [false, { sampleRate: 1 }] as const) {
    for (const [name, ctx] of hostile) {
      it(`${name} (events ${events === false ? "off" : "sampled"}): every accessor returns instead of throwing`, async () => {
        const c = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(1)) }).fetch, events: events as ClientOptions["events"] });
        errorsOf(c);
        await c.ready();
        const x = ctx as never;
        expect(typeof c.boolean("checkout-v2", true, x)).toBe("boolean");
        expect(typeof c.string("search-ranking", "fb", x)).toBe("string");
        expect(typeof c.number("max-items", 1, x)).toBe("number");
        expect(c.json("layout", { a: 1 }, x)).toBeDefined();
        expect(c.evaluate("checkout-v2", false, x)).toHaveProperty("value");
        expect(typeof c.allFlags(x)).toBe("object");
        c.track("e", x);
      });
    }
  }

  it("odd keys and fallbacks", async () => {
    const c = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(1)) }).fetch });
    await c.ready();
    for (const k of [undefined, null, 5, "", "__proto__", "constructor", "toString", "a".repeat(100_000)] as unknown[]) {
      expect(c.boolean(k as string, true)).toBe(true);
      expect(c.evaluate(k as string, "fb").value).toBe("fb");
    }
  });

  it("a bundle the edge signed with garbage inside a flag does not break evaluation of other flags", async () => {
    const bad = makeBundle(1, { broken: { type: "boolean", enabled: true, default: false, off: false, rules: [{ id: "x", match: "all", conditions: [{ attribute: "a", op: "no_such_op", value: 1 }], serve: { type: "fixed", value: true } }] } } as never);
    const c = make({ fetch: mockEdge({ bundle: bundleResponse(bad) }).fetch });
    await c.ready();
    expect(c.boolean("broken", false, { key: "u", a: 1 })).toBe(false);
    expect(c.number("max-items", 1)).toBe(20);
    expect(typeof c.allFlags({ key: "u" })).toBe("object");
  });

  it("listeners that throw (update, error, state, subscribe) never break loading", async () => {
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    const c = make({ fetch: edge.fetch });
    for (const ev of ["update", "error", "state"] as const) (c.on as (e: string, cb: () => void) => void)(ev, () => { throw new Error("listener"); });
    c.subscribe(() => { throw new Error("subscriber"); });
    await c.ready();
    expect(c.state).toBe("ready");
    edge.replies.bundle = new Error("x");
    await c.refresh();
    expect(c.state).toBe("stale");
  });
});

describe("evaluation before ready", () => {
  it("returns fallbacks synchronously, then real values once loaded; no flicker back", async () => {
    const c = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(1)) }).fetch });
    expect(c.status).toBe("not-ready");
    expect(c.boolean("checkout-v2", true)).toBe(true);
    expect(c.evaluate("max-items", 7)).toMatchObject({ value: 7, errorCode: "CONFIG_NOT_LOADED" });
    expect(c.revision).toBeNull();
    await c.ready();
    expect(c.number("max-items", 7)).toBe(20);
  });

  it("with a bootstrap bundle, evaluation is correct before any I/O", () => {
    const edge = mockEdge();
    const c = make({ fetch: edge.fetch, bootstrap: makeBundle(9) as Bundle });
    expect(c.number("max-items", 7)).toBe(20);
    expect(c.status).toBe("ready");
  });

  it("ready() called many times (also after close) always resolves", async () => {
    const c = make({ fetch: mockEdge().fetch });
    errorsOf(c);
    await Promise.all([c.ready(), c.ready(), c.ready()]);
    c.close();
    await c.ready();
  });
});

describe("close()", () => {
  it("is idempotent and leaves no timers behind; every method stays safe afterwards", async () => {
    vi.useFakeTimers();
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    const c = make({ fetch: edge.fetch, pollIntervalMs: 1_000, events: { sampleRate: 1, flushIntervalMs: 500 }, streaming: true, live: false });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(10);
    c.boolean("checkout-v2", false, { key: "u" });
    c.close();
    c.close();
    c.close();
    await vi.advanceTimersByTimeAsync(5_000); // drain the final telemetry flush and the stream's reconnect timer
    const calls = edge.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(edge.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
    expect(c.number("max-items", 1)).toBe(20);
    await expect(c.refresh()).resolves.toBeUndefined();
    await expect(c.flush()).resolves.toBeUndefined();
    await expect(c.session("tok")).resolves.toBeDefined();
    c.track("x");
    expect(() => c.on("update", () => undefined)()).not.toThrow();
  });

  it("closing before the first answer: ready() resolves, nothing is adopted afterwards", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async () => {
      await gate;
      return bundleResponse(makeBundle(1));
    });
    const c = make({ fetch: fetchImpl as unknown as typeof fetch });
    c.close();
    await c.ready();
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(c.revision).toBeNull();
    expect(c.state).toBe("starting");
  });
});

describe("many clients in one process", () => {
  it("200 clients load independently, share nothing, and all clean up", async () => {
    vi.useFakeTimers();
    const edges = Array.from({ length: 200 }, (_, i) => mockEdge({ bundle: bundleResponse(makeBundle(i + 1)) }));
    const cs = edges.map((e, i) => make({ fetch: e.fetch, sdkKey: `nf_srv_k${i}`, pollIntervalMs: 10_000, events: { sampleRate: 1 } }));
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(cs.map((c) => c.ready()));
    expect(cs.map((c) => c.revision)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    cs.forEach((c) => c.close());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("one client failing does not affect another (separate stores, separate state)", async () => {
    const store = memoryStore();
    const a = make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(1)) }).fetch, sdkKey: "nf_srv_a", store });
    const b = make({ fetch: mockEdge().fetch, sdkKey: "nf_srv_b", store });
    errorsOf(b);
    await Promise.all([a.ready(), b.ready()]);
    await tick();
    expect(a.state).toBe("ready");
    expect(b.state).toBe("failed"); // a's persisted copy is bound to a's key and is not restored for b
  });
});

describe("clock jumps", () => {
  it("wall clock jumping forward or backward does not stop polling or cause a request storm", async () => {
    vi.useFakeTimers();
    const edge = mockEdge({ bundle: bundleResponse(makeBundle(1)) });
    const c = make({ fetch: edge.fetch, pollIntervalMs: 10_000 });
    errorsOf(c);
    await vi.advanceTimersByTimeAsync(0);
    const base = Date.now();
    vi.setSystemTime(base + 6 * 3600_000); // laptop resumed, NTP step forward
    await vi.advanceTimersByTimeAsync(25_000);
    const afterForward = edge.count("/v1/bundle");
    expect(afterForward).toBeGreaterThanOrEqual(2);
    expect(afterForward).toBeLessThanOrEqual(5);
    vi.setSystemTime(base - 3 * 24 * 3600_000); // clock set far into the past
    edge.replies.bundle = bundleResponse(makeBundle(2));
    await vi.advanceTimersByTimeAsync(25_000);
    expect(c.revision).toBe(2);
    expect(edge.count("/v1/bundle") - afterForward).toBeLessThanOrEqual(5);
  });

  it("a persisted bundle with a savedAt in the future still restores", async () => {
    const store = memoryStore();
    await make({ fetch: mockEdge({ bundle: bundleResponse(makeBundle(4)) }).fetch, store }).ready();
    await tick();
    const raw = JSON.parse(store.peek()!);
    raw.savedAt = "2999-01-01T00:00:00.000Z";
    const c = make({ fetch: mockEdge().fetch, store: memoryStore(JSON.stringify(raw)) });
    errorsOf(c);
    await c.ready();
    expect(c.revision).toBe(4);
  });
});
