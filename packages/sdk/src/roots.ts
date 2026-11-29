/**
 * Embedded ROOT public keys (Ed25519) that vouch for bundle-signing keys. Design: docs/design/key-endorsement.md.
 *
 * The real primary and backup roots are embedded (public keys only; the private keys are offline, docs/security/key-custody.md).
 * For the official edge the endorsement check is therefore ON: a key fetched from `GET /v1/keys` is trusted only with a valid,
 * current, root-signed endorsement for exactly that (kid, public key), and never weaker than the pinned keys embedded in the SDK.
 *
 * Release procedure: packages/sdk/scripts/assert-roots.mjs fails unless both the `primary` and the `backup` root are
 * embedded (RUNBOOK.md, "Root keys and key endorsement"). Entry shape: `{ id: "primary", x: "<43 characters, base64url>" }`.
 * Rotating a root means a new SDK release. Never put a private key here (a JWK with `d`); `x` is the public key only.
 */
export interface RootKey {
  id: string;
  /** Raw Ed25519 public key, base64url without padding (the `x` member of the public JWK). */
  x: string;
}

export const ROOT_PUBLIC_KEYS: readonly RootKey[] = Object.freeze([
  { id: "primary", x: "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU" },
  { id: "backup", x: "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo" },
]);

/** True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge. */
export const ROOT_KEYS_EMBEDDED: boolean = ROOT_PUBLIC_KEYS.length > 0;
