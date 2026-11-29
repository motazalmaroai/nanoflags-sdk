package nanoflags

// RootKey is an offline ROOT public key (Ed25519) that vouches for bundle-signing keys
// (key endorsement, SDK bug 4; design: docs/design/key-endorsement.md in the NanoFlags repository).
type RootKey struct {
	// ID is a hint such as "primary" or "backup"; it is never trusted on its own.
	ID string
	// X is the raw Ed25519 public key, base64url without padding (43 characters), the `x` member of
	// the public JWK. Never a private key.
	X string
}

// embeddedRootKeys holds the real primary and backup root public keys, so the endorsement check is
// ON by default for the official edge: a fetched key is trusted only with a valid, current
// endorsement.
//
// Entry shape: {ID: "primary", X: "<43 characters, base64url>"}. Rotating a root means a new SDK
// release. The Go port has the same embedded list as the JavaScript SDK (packages/sdk/src/roots.ts);
// both are filled by the same release step.
var embeddedRootKeys = []RootKey{
	{ID: "primary", X: "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU"},
	{ID: "backup", X: "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo"},
}

// RootPublicKeys returns a copy of the root public keys embedded in this SDK (primary and backup).
func RootPublicKeys() []RootKey { return append([]RootKey{}, embeddedRootKeys...) }

// RootKeysEmbedded is true when at least one root is embedded, that is, when the endorsement check
// is on by default for the official edge.
func RootKeysEmbedded() bool { return len(embeddedRootKeys) > 0 }
