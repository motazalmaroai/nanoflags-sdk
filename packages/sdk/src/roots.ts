/**
 * Embedded ROOT public keys (Ed25519) that vouch for bundle-signing keys. Design: docs/design/key-endorsement.md.
 *
 * THIS LIST IS EMPTY ON PURPOSE until the owner has generated the real primary and backup root keys offline
 * (scripts/key-ceremony/generate-root.mjs, docs/security/key-custody.md) and a release embeds them. While it is empty the
 * endorsement check is OFF and the SDK behaves exactly as before: keys listed by `GET /v1/keys` are trusted (SDK bug 4,
 * not yet fixed for released clients). Once it holds at least one root the check is ON for the official edge and a fetched
 * key is trusted only with a valid endorsement; it is never weaker than the old behaviour.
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

export const ROOT_PUBLIC_KEYS: readonly RootKey[] = Object.freeze([]);

/** True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge. */
export const ROOT_KEYS_EMBEDDED: boolean = ROOT_PUBLIC_KEYS.length > 0;
