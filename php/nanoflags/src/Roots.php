<?php

declare(strict_types=1);

namespace NanoFlags;

/**
 * Embedded ROOT public keys (Ed25519) that vouch for bundle-signing keys. Design and cross-language specification:
 * docs/design/key-endorsement.md of the NanoFlags monorepo (port of packages/sdk/src/roots.ts).
 *
 * THIS LIST IS EMPTY ON PURPOSE until the owner has generated the real primary and backup root keys offline and a joint
 * release embeds them. While it is empty the endorsement check is OFF and the SDK behaves exactly as before: keys listed
 * by `GET /v1/keys` are trusted. Once it holds at least one root the check is ON for the official edge and a fetched key
 * is trusted only with a valid endorsement; it is never weaker than the old behaviour.
 *
 * Entry shape: `['id' => 'primary', 'x' => '<43 characters, base64url>']` (`x` = the raw public key, the `x` member of the
 * public JWK). Never put a private key here.
 */
final class Roots
{
    /** @var list<array{id: string, x: string}> */
    public const PUBLIC_KEYS = [];

    /** True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge. */
    public const EMBEDDED = self::PUBLIC_KEYS !== [];
}
