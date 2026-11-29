package nanoflags

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

const keysRefetchInterval = time.Minute

// keysRevalidateInterval: with endorsement checking on, /v1/keys is reloaded in the background this
// often while a fetched key is in use (to learn revocations).
const keysRevalidateInterval = time.Hour

// verifier holds the effective verification settings and the key cache.
type verifier struct {
	c       *Client
	base    []publicKey
	require bool
	refetch bool

	// Endorsement checking (SDK bug 4, docs/design/key-endorsement.md): with at least one root, a key
	// learned from /v1/keys is trusted only through a root-signed endorsement. No roots = the earlier
	// behaviour (fetched keys are trusted).
	endorsing bool
	roots     []publicKey
	now       func() time.Time // the clock; nil = time.Now (tests set it)

	mu           sync.Mutex
	fetched      []publicKey
	fetchedAt    time.Time
	revalidateAt time.Time
	revalidating bool

	revMu      sync.Mutex
	revocation *revocationState // highest verified revocation statement
}

func (v *verifier) clock() time.Time {
	if v.now != nil {
		return v.now()
	}
	return time.Now()
}

// setRoots switches endorsement checking on for the given roots (an empty list leaves it off).
func (v *verifier) setRoots(roots []RootKey) {
	v.endorsing = len(roots) > 0
	v.roots = importRoots(roots)
}

// endorsementRootsFor: VerifyOptions.EndorsementRoots when set (an empty non-nil list switches the
// check off), else the roots embedded in this SDK on the official edge, else none.
func endorsementRootsFor(o *VerifyOptions, official bool) []RootKey {
	if o != nil && o.EndorsementRoots != nil {
		return o.EndorsementRoots
	}
	if official {
		return embeddedRootKeys
	}
	return nil
}

// usable reports whether a fetched key may be used now: not endorsement-checked (checking off), or
// an endorsement window holds now and its kid is not revoked. Evaluated at every use.
func (v *verifier) usable(k publicKey) bool {
	if !v.endorsing {
		return true
	}
	if k.windows == nil || v.isRevoked(k.kid) {
		return false
	}
	now := v.clock().Unix()
	for _, w := range k.windows {
		if inWindow(w, now) {
			return true
		}
	}
	return false
}

func (v *verifier) isRevoked(kid string) bool {
	v.revMu.Lock()
	defer v.revMu.Unlock()
	if v.revocation == nil || kid == "" {
		return false
	}
	_, ok := v.revocation.kids[kid]
	return ok
}

// revocationDocument is the statement to persist next to the bundle (nil: none held).
func (v *verifier) revocationDocument() json.RawMessage {
	v.revMu.Lock()
	defer v.revMu.Unlock()
	if v.revocation == nil {
		return nil
	}
	return v.revocation.doc
}

// noteRevocation takes a revocation statement into account when a root signed it and it is not
// older than the one already held. save: persist the bundle record again with the new statement.
func (v *verifier) noteRevocation(doc json.RawMessage, save bool) {
	if len(doc) == 0 || string(doc) == "null" {
		return
	}
	r, ok := verifyRevocation(doc, v.roots)
	if !ok {
		return // unsigned, malformed, or signed by no embedded root
	}
	v.revMu.Lock()
	if v.revocation != nil && r.sequence < v.revocation.sequence {
		v.revMu.Unlock() // a replay of an older list
		return
	}
	v.revocation = applyRevocation(v.revocation, r, revocationDoc(r))
	v.revMu.Unlock()
	if save && v.c != nil {
		v.c.persistCurrent()
	}
}

func newVerifier(cfg *config, c *Client) (*verifier, []error) {
	official := cfg.baseURL == OfficialEdgeURL
	var errs []error
	if cfg.verifySet && cfg.verify == nil {
		return nil, nil
	}
	if !cfg.verifySet {
		if !official {
			return nil, nil
		}
		v := &verifier{c: c, base: importKeys(OfficialSigningKeys), require: true, refetch: true}
		v.setRoots(endorsementRootsFor(nil, true))
		return v, nil
	}
	o := cfg.verify
	v := &verifier{c: c, require: official}
	if o.Require != nil {
		v.require = *o.Require
	}
	switch {
	case len(o.PublicKeys) > 0:
		for _, k := range o.PublicKeys {
			if !isPublicEd25519(k) {
				errs = append(errs, newError(ErrConfig, "VerifyOptions.PublicKeys must contain public Ed25519 JWKs only; other entries (including private keys) were ignored"))
				break
			}
		}
		v.base, v.refetch = importKeys(o.PublicKeys), o.FetchKeys
	case o.FetchKeys || !official:
		v.refetch = true
	default:
		v.base, v.refetch = importKeys(OfficialSigningKeys), true
	}
	v.setRoots(endorsementRootsFor(o, official))
	return v, errs
}

// keysFor returns the keys to verify a signature by kid with: the pinned or embedded keys plus
// those fetched from /v1/keys. With refetch, a key id that none of them has (rotation) loads
// /v1/keys once — again at most once a minute.
func (v *verifier) keysFor(ctx context.Context, kid string) ([]publicKey, error) {
	if !v.refetch {
		return v.base, nil
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	all := func() []publicKey {
		out := append([]publicKey(nil), v.base...)
		for _, k := range v.fetched {
			if v.usable(k) {
				out = append(out, k)
			}
		}
		return out
	}
	known := all()
	if v.endorsing && len(v.fetched) > 0 && !v.revalidating && v.clock().Sub(v.fetchedAt) > keysRevalidateInterval && v.clock().Sub(v.revalidateAt) > keysRefetchInterval {
		// Learn newer revocations without making this verification wait for the network; a failure is retried after a minute.
		v.revalidateAt, v.revalidating = v.clock(), true
		go v.revalidate()
	}
	if len(known) > 0 {
		if kid == "" {
			return known, nil
		}
		for _, k := range known {
			if k.kid == kid {
				return known, nil
			}
		}
	}
	if !v.fetchedAt.IsZero() && v.clock().Sub(v.fetchedAt) < keysRefetchInterval {
		return known, nil
	}
	keys, err := v.fetch(ctx)
	if err != nil {
		// Without any key the bundle cannot be checked. With the embedded keys the failed reload
		// counts as this minute's reload, so a bad key id cannot make every poll ask for keys.
		if len(v.base) == 0 {
			return nil, err
		}
		v.fetchedAt = v.clock()
		return known, nil
	}
	v.fetched, v.fetchedAt = keys, v.clock()
	return all(), nil
}

// revalidate reloads /v1/keys in the background (endorsement checking only) to learn revocations.
func (v *verifier) revalidate() {
	keys, err := v.fetch(v.c.ctx)
	v.mu.Lock()
	defer v.mu.Unlock()
	v.revalidating = false
	if err == nil {
		v.fetched, v.fetchedAt = keys, v.clock()
	}
}

func (v *verifier) fetch(ctx context.Context) ([]publicKey, error) {
	ctx, cancel := context.WithTimeout(ctx, v.c.cfg.requestTimeout)
	defer cancel()
	// Public endpoint: the SDK key is deliberately not sent.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, v.c.cfg.baseURL+"/v1/keys", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "nanoflags-go/"+SDKVersion)
	res, err := v.c.cfg.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("signing keys request failed with HTTP %d", res.StatusCode)
	}
	if v.endorsing {
		// Nothing in `keys` is trusted on its own: only (kid, public key) pairs a root has endorsed, and only until revoked.
		var body map[string]json.RawMessage
		if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&body); err != nil {
			return nil, fmt.Errorf("invalid signing keys response: %w", err)
		}
		v.noteRevocation(body["revocation"], true)
		var docs []json.RawMessage
		if json.Unmarshal(body["endorsements"], &docs) != nil {
			docs = nil // absent or not an array
		}
		trusted := endorsedKeys(docs, v.roots)
		if len(trusted) == 0 {
			return nil, errors.New("the edge returned no endorsed signing keys")
		}
		return trusted, nil
	}
	var body struct {
		Keys []JWK `json:"keys"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&body); err != nil {
		return nil, fmt.Errorf("invalid signing keys response: %w", err)
	}
	keys := importKeys(body.Keys)
	if len(keys) == 0 {
		return nil, fmt.Errorf("the edge returned no usable signing keys")
	}
	return keys, nil
}
