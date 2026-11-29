/// The hosted NanoFlags edge and the public halves of its bundle-signing keys (Ed25519, safe to embed).
///
/// With `baseUrl` equal to [officialEdgeUrl] the SDK verifies every bundle against these keys by
/// default (and refuses unsigned bundles). A bundle signed with a key id that is not listed here — a
/// rotation that happened after this SDK version was built — makes the SDK load `GET /v1/keys` from
/// the edge once (at most once a minute) and verify against the keys it lists as well.
library;

/// Base URL of the hosted NanoFlags edge.
const String officialEdgeUrl = 'https://edge.nanoflags.io';

/// Public signing keys of [officialEdgeUrl] as JWKs (same kids and keys as every other NanoFlags SDK).
const List<Map<String, String>> officialSigningKeys = [
  {'kty': 'OKP', 'crv': 'Ed25519', 'x': 'wQu1EsaE-yTjqpUbibGyBrajy3IiRb7LyaiqeYRxG4U', 'kid': 'k1'},
];

/// Embedded ROOT public keys (Ed25519, `{id, x}`; `x` = raw public key, base64url, 43 characters) that vouch for
/// bundle-signing keys (SDK bug 4; `docs/design/key-endorsement.md` in the NanoFlags monorepo).
///
/// The real primary and backup roots are embedded, so the endorsement check is ON for the official edge: a key fetched from `/v1/keys` is trusted only through a valid,
/// current, root-signed endorsement for exactly its (kid, public key) that no root-signed revocation names; keys pinned in
/// `VerifyOptions.publicKeys` and the embedded [officialSigningKeys] need no endorsement.
/// Rotating a root means a new SDK release. Never put a private key here.
const List<Map<String, String>> rootPublicKeys = <Map<String, String>>[
  {'id': 'primary', 'x': '2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU'},
  {'id': 'backup', 'x': '3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo'},
];

/// True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge.
bool get rootKeysEmbedded => rootPublicKeys.isNotEmpty;
