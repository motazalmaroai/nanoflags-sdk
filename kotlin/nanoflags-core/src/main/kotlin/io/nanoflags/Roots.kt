package io.nanoflags

/**
 * An Ed25519 root public key that vouches for bundle-signing keys (key endorsement, SDK bug 4). Same shape as the
 * `{ id, x }` entries of the JS SDK. Only the public key is handled here; never put a private key (a JWK with `d`) anywhere.
 */
data class RootKey(
    /** Conventionally `primary` or `backup`. */
    val id: String,
    /** Raw Ed25519 public key, base64url without padding (the `x` member of the public JWK, 43 characters). */
    val x: String,
)

/**
 * Embedded ROOT public keys (Ed25519) that vouch for bundle-signing keys. Specification: `docs/design/key-endorsement.md`.
 *
 * The real primary and backup roots are embedded, so the endorsement check is ON for the official edge: a key fetched
 * from `GET /v1/keys` is trusted only with a valid, current endorsement for exactly its (kid, public key), and only until
 * a root-signed revocation names its kid. Pinned ([VerifyOptions.publicKeys]) and embedded ([OFFICIAL_SIGNING_KEYS]) keys
 * never need an endorsement. Rotating a root means a new SDK release.
 *
 * A self-hosted edge with its own roots passes them as [VerifyOptions.endorsementRoots].
 */
@JvmField
val ROOT_PUBLIC_KEYS: List<RootKey> = listOf(
    RootKey("primary", "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU"),
    RootKey("backup", "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo"),
)

/** True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge. */
@JvmField
val ROOT_KEYS_EMBEDDED: Boolean = ROOT_PUBLIC_KEYS.isNotEmpty()
