<?php

declare(strict_types=1);

namespace NanoFlags;

/**
 * Embedded ROOT public keys (Ed25519) that vouch for bundle-signing keys. Design and cross-language specification:
 * docs/design/key-endorsement.md of the NanoFlags monorepo (port of packages/sdk/src/roots.ts).
 *
 * The real primary and backup root keys are embedded, so the endorsement check is ON for the official edge: a fetched key
 * is trusted only with a valid endorsement.
 *
 * Entry shape: `['id' => 'primary', 'x' => '<43 characters, base64url>']` (`x` = the raw public key, the `x` member of the
 * public JWK). Never put a private key here.
 */
final class Roots
{
    /** @var list<array{id: string, x: string}> */
    public const PUBLIC_KEYS = [
        ['id' => 'primary', 'x' => '2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU'],
        ['id' => 'backup', 'x' => '3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo'],
    ];

    /** True when at least one root is embedded, i.e. the endorsement check is on by default for the official edge. */
    public const EMBEDDED = self::PUBLIC_KEYS !== [];
}
