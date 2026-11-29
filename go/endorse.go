package nanoflags

// Key endorsements and revocations (SDK bug 4). Specification: docs/design/key-endorsement.md.
//
// An offline ROOT key signs a statement "kid K is public key P, for bundle signing, valid A..B"
// (endorsement) or "these kids are revoked" (revocation, with a sequence number). The SDK trusts a
// key it learned from `GET /v1/keys` only through such a statement. Only PUBLIC keys are handled here.
//
//	endorsement message = "nanoflags-key-endorsement-v1\n<kid>\n<publicKey>\n<purpose>\n<notBefore>\n<notAfter | ->"
//	revocation message  = "nanoflags-key-revocation-v1\n<sequence>\n<issuedAt>\n<count>\n<kid> <revokedAt>\n…" (no trailing newline)

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"math"
	"strconv"
	"strings"
)

const (
	endorsementContext = "nanoflags-key-endorsement-v1"
	revocationContext  = "nanoflags-key-revocation-v1"
	// clockSkewSeconds is allowed at both ends of a validity window.
	clockSkewSeconds     = 300
	purposeBundleSigning = "bundle-signing"
	maxEndorsements      = 64
	maxRevoked           = 1024
	maxSafeInteger       = 1<<53 - 1
)

type endorsement struct {
	kid, publicKey string
	notBefore      int64
	notAfter       int64
	hasNotAfter    bool
	rootID         string // "" = no hint
	signature      string
}

type revokedEntry struct {
	kid       string
	revokedAt int64
}

type revocation struct {
	sequence, issuedAt int64
	revoked            []revokedEntry
	rootID             string
	signature          string
}

func isKidString(s string) bool {
	if len(s) < 1 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// isB64 reports whether s is exactly n base64url characters (no padding).
func isB64(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func decodeDoc(raw []byte) (map[string]any, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, false
	}
	m, ok := v.(map[string]any)
	return m, ok
}

// safeUint reads a JSON number that is an integer in 0 … 2^53-1 (like JavaScript's Number.isSafeInteger and >= 0).
func safeUint(v any) (int64, bool) {
	n, ok := v.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(n), 64)
	if err != nil || math.IsInf(f, 0) || math.IsNaN(f) || f != math.Floor(f) || f < 0 || f > maxSafeInteger {
		return 0, false
	}
	return int64(f), true
}

func isNumber(v any, want float64) bool {
	n, ok := v.(json.Number)
	if !ok {
		return false
	}
	f, err := strconv.ParseFloat(string(n), 64)
	return err == nil && f == want
}

// parseRootID reads the optional, unsigned root hint: absent or null = none; ok=false when present but invalid.
func parseRootID(v any) (string, bool) {
	if v == nil {
		return "", true
	}
	s, ok := v.(string)
	if !ok || !isKidString(s) {
		return "", false
	}
	return s, true
}

// parseEndorsement is the strict form check of an endorsement document; ok=false when it is not a
// valid v1 endorsement. The signature is NOT checked.
func parseEndorsement(raw []byte) (endorsement, bool) {
	var e endorsement
	doc, ok := decodeDoc(raw)
	if !ok || !isNumber(doc["v"], 1) || doc["type"] != "key-endorsement" {
		return e, false
	}
	kid, ok1 := doc["kid"].(string)
	pub, ok2 := doc["publicKey"].(string)
	purpose, ok3 := doc["purpose"].(string)
	sig, ok4 := doc["signature"].(string)
	if !ok1 || !isKidString(kid) || !ok2 || !isB64(pub, 43) || !ok3 || purpose != purposeBundleSigning || !ok4 || !isB64(sig, 86) {
		return e, false
	}
	nb, ok := safeUint(doc["notBefore"])
	if !ok {
		return e, false
	}
	// notAfter must be present: an integer >= notBefore, or null.
	naRaw, present := doc["notAfter"]
	if !present {
		return e, false
	}
	if naRaw != nil {
		na, ok := safeUint(naRaw)
		if !ok || na < nb {
			return e, false
		}
		e.notAfter, e.hasNotAfter = na, true
	}
	rootID, ok := parseRootID(doc["rootId"])
	if !ok {
		return endorsement{}, false
	}
	e.kid, e.publicKey, e.notBefore, e.rootID, e.signature = kid, pub, nb, rootID, sig
	return e, true
}

// parseRevocation is the strict form check of a revocation document (entries sorted by kid,
// unique); the signature is NOT checked.
func parseRevocation(raw []byte) (revocation, bool) {
	var r revocation
	doc, ok := decodeDoc(raw)
	if !ok || !isNumber(doc["v"], 1) || doc["type"] != "key-revocation" {
		return r, false
	}
	seq, ok1 := safeUint(doc["sequence"])
	issued, ok2 := safeUint(doc["issuedAt"])
	if !ok1 || seq < 1 || !ok2 {
		return r, false
	}
	list, ok := doc["revoked"].([]any)
	if !ok || len(list) > maxRevoked {
		return r, false
	}
	sig, ok := doc["signature"].(string)
	if !ok || !isB64(sig, 86) {
		return r, false
	}
	rootID, ok := parseRootID(doc["rootId"])
	if !ok {
		return r, false
	}
	out := make([]revokedEntry, 0, len(list))
	for _, item := range list {
		m, ok := item.(map[string]any)
		if !ok {
			return r, false
		}
		kid, ok := m["kid"].(string)
		at, ok2 := safeUint(m["revokedAt"])
		if !ok || !isKidString(kid) || !ok2 {
			return r, false
		}
		if len(out) > 0 && !(out[len(out)-1].kid < kid) { // sorted ascending (byte order), no duplicates
			return r, false
		}
		out = append(out, revokedEntry{kid, at})
	}
	return revocation{sequence: seq, issuedAt: issued, revoked: out, rootID: rootID, signature: sig}, true
}

func endorsementMessage(e endorsement) string {
	na := "-"
	if e.hasNotAfter {
		na = strconv.FormatInt(e.notAfter, 10)
	}
	return strings.Join([]string{endorsementContext, e.kid, e.publicKey, purposeBundleSigning, strconv.FormatInt(e.notBefore, 10), na}, "\n")
}

func revocationMessage(r revocation) string {
	lines := []string{revocationContext, strconv.FormatInt(r.sequence, 10), strconv.FormatInt(r.issuedAt, 10), strconv.Itoa(len(r.revoked))}
	for _, e := range r.revoked {
		lines = append(lines, e.kid+" "+strconv.FormatInt(e.revokedAt, 10))
	}
	return strings.Join(lines, "\n")
}

// importRoots imports the embedded / configured root public keys, keyed by their id. Malformed
// entries are skipped (an unusable root can never verify).
func importRoots(roots []RootKey) []publicKey {
	var out []publicKey
	for _, r := range roots {
		if !isB64(r.X, 43) {
			continue
		}
		raw, err := base64URLDecode(r.X)
		if err != nil || len(raw) != ed25519.PublicKeySize {
			continue
		}
		out = append(out, publicKey{kid: r.ID, key: ed25519.PublicKey(raw)})
	}
	return out
}

// signedByRoot is true when one of roots (the hinted root first) verifies signature over message.
func signedByRoot(roots []publicKey, rootID, signature, message string) bool {
	sig, err := base64URLDecode(signature)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	data := []byte(message)
	ordered := roots
	if rootID != "" {
		ordered = make([]publicKey, 0, len(roots))
		for _, r := range roots {
			if r.kid == rootID {
				ordered = append(ordered, r)
			}
		}
		for _, r := range roots {
			if r.kid != rootID {
				ordered = append(ordered, r)
			}
		}
	}
	for _, r := range ordered {
		if ed25519.Verify(r.key, data, sig) {
			return true
		}
	}
	return false
}

// verifyEndorsement returns the endorsement when it is well-formed and signed by one of roots; the
// validity window is checked separately.
func verifyEndorsement(raw []byte, roots []publicKey) (endorsement, bool) {
	e, ok := parseEndorsement(raw)
	if !ok || len(roots) == 0 {
		return endorsement{}, false
	}
	if !signedByRoot(roots, e.rootID, e.signature, endorsementMessage(e)) {
		return endorsement{}, false
	}
	return e, true
}

// verifyRevocation returns the revocation when it is well-formed and signed by one of roots.
func verifyRevocation(raw []byte, roots []publicKey) (revocation, bool) {
	r, ok := parseRevocation(raw)
	if !ok || len(roots) == 0 {
		return revocation{}, false
	}
	if !signedByRoot(roots, r.rootID, r.signature, revocationMessage(r)) {
		return revocation{}, false
	}
	return r, true
}

// window is the validity window of an endorsement (unix seconds).
type window struct {
	notBefore   int64
	notAfter    int64
	hasNotAfter bool
}

// inWindow is true when now (unix seconds) is inside the window, allowing clockSkewSeconds at both ends.
func inWindow(w window, now int64) bool {
	return now >= w.notBefore-clockSkewSeconds && (!w.hasNotAfter || now <= w.notAfter+clockSkewSeconds)
}

// endorsedKeys returns the keys that verified endorsements vouch for (first maxEndorsements
// documents only). A kid named with two different public keys is conflicted and dropped (fail
// closed). The windows are kept so that validity is evaluated again at every use.
func endorsedKeys(docs []json.RawMessage, roots []publicKey) []publicKey {
	type entry struct {
		kid, publicKey string
		windows        []window
		conflict       bool
	}
	var order []*entry
	byKid := map[string]*entry{}
	if len(docs) > maxEndorsements {
		docs = docs[:maxEndorsements]
	}
	for _, d := range docs {
		e, ok := verifyEndorsement(d, roots)
		if !ok {
			continue
		}
		w := window{e.notBefore, e.notAfter, e.hasNotAfter}
		have := byKid[e.kid]
		switch {
		case have == nil:
			en := &entry{kid: e.kid, publicKey: e.publicKey, windows: []window{w}}
			byKid[e.kid] = en
			order = append(order, en)
		case have.conflict:
		case have.publicKey != e.publicKey:
			have.conflict = true
		default:
			have.windows = append(have.windows, w)
		}
	}
	var out []publicKey
	for _, en := range order {
		if en.conflict {
			continue
		}
		raw, err := base64URLDecode(en.publicKey)
		if err != nil || len(raw) != ed25519.PublicKeySize {
			continue // not a usable Ed25519 key
		}
		out = append(out, publicKey{kid: en.kid, key: ed25519.PublicKey(raw), windows: en.windows})
	}
	return out
}

// revocationState is what the SDK knows about revocations: the highest verified sequence, the
// revoked kids and the statement to persist.
type revocationState struct {
	sequence int64
	kids     map[string]struct{}
	doc      json.RawMessage
}

// applyRevocation returns the state after seeing r, or held unchanged when r is older than what was
// already seen (replay of a shorter list). An equal or higher sequence is taken; the kids of earlier
// statements stay revoked within the session (a kid is never un-revoked).
func applyRevocation(held *revocationState, r revocation, doc json.RawMessage) *revocationState {
	if held != nil && r.sequence < held.sequence {
		return held
	}
	kids := map[string]struct{}{}
	if held != nil {
		for k := range held.kids {
			kids[k] = struct{}{}
		}
	}
	for _, e := range r.revoked {
		kids[e.kid] = struct{}{}
	}
	return &revocationState{sequence: r.sequence, kids: kids, doc: doc}
}

// revocationDoc is the statement as it is persisted: only the signed members, plus the root hint.
func revocationDoc(r revocation) json.RawMessage {
	type entry struct {
		Kid       string `json:"kid"`
		RevokedAt int64  `json:"revokedAt"`
	}
	list := make([]entry, 0, len(r.revoked))
	for _, e := range r.revoked {
		list = append(list, entry{e.kid, e.revokedAt})
	}
	b, _ := json.Marshal(struct {
		V         int     `json:"v"`
		Type      string  `json:"type"`
		Sequence  int64   `json:"sequence"`
		IssuedAt  int64   `json:"issuedAt"`
		Revoked   []entry `json:"revoked"`
		RootID    string  `json:"rootId,omitempty"`
		Signature string  `json:"signature"`
	}{1, "key-revocation", r.sequence, r.issuedAt, list, r.rootID, r.signature})
	return b
}
