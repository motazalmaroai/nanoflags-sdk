<?php

declare(strict_types=1);

namespace NanoFlags\Verify;

/**
 * Key endorsements and revocations (SDK bug 4). Port of packages/sdk/src/endorse.ts; specification:
 * docs/design/key-endorsement.md of the NanoFlags monorepo.
 *
 * An offline ROOT key signs a statement "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these kids
 * are revoked" (revocation, with a sequence number). The SDK trusts a key it learned from `GET /v1/keys` only through such a
 * statement. Only PUBLIC keys are handled here.
 *
 *   endorsement message = "nanoflags-key-endorsement-v1\n<kid>\n<publicKey>\n<purpose>\n<notBefore>\n<notAfter | ->"
 *   revocation message  = "nanoflags-key-revocation-v1\n<sequence>\n<issuedAt>\n<count>\n<kid> <revokedAt>\n..." (no trailing newline)
 *
 * @internal
 * @phpstan-type Endorsed array{kid: string, publicKey: string, purpose: string, notBefore: int, notAfter: ?int, rootId: ?string, signature: string}
 * @phpstan-type Revoked array{sequence: int, issuedAt: int, revoked: list<array{string, int}>, rootId: ?string, signature: string}
 * @phpstan-type Window array{notBefore: int, notAfter: ?int}
 * @phpstan-type State array{sequence: int, kids: array<string, true>, doc: array<string, mixed>}
 */
final class Endorsement
{
    public const ENDORSEMENT_CONTEXT = 'nanoflags-key-endorsement-v1';
    public const REVOCATION_CONTEXT = 'nanoflags-key-revocation-v1';
    /** Clock skew allowed at both ends of a validity window, in seconds. */
    public const CLOCK_SKEW_SECONDS = 300;
    public const BUNDLE_SIGNING = 'bundle-signing';
    public const MAX_ENDORSEMENTS = 64;
    public const MAX_REVOKED = 1024;
    private const MAX_SAFE_INTEGER = 9007199254740991; // 2^53 - 1

    // \A ... \z on purpose: `$` also matches before a trailing newline.
    private const KID = '~\A[A-Za-z0-9._-]{1,64}\z~';
    private const B64_KEY = '~\A[A-Za-z0-9_-]{43}\z~';
    private const B64_SIG = '~\A[A-Za-z0-9_-]{86}\z~';

    /** A JSON number that is an integer in 0 ... 2^53-1 (like JS Number.isSafeInteger: 5.0 counts), else null. */
    private static function uint(mixed $v): ?int
    {
        if (is_int($v)) {
            $n = $v;
        } elseif (is_float($v) && is_finite($v) && floor($v) === $v && abs($v) <= self::MAX_SAFE_INTEGER) {
            $n = (int) $v;
        } else {
            return null;
        }
        return $n >= 0 && $n <= self::MAX_SAFE_INTEGER ? $n : null;
    }

    private static function isKid(mixed $v): bool
    {
        return is_string($v) && preg_match(self::KID, $v) === 1;
    }

    /**
     * Strict form check of an endorsement document; null when it is not a valid v1 endorsement. The signature is NOT checked.
     *
     * @return Endorsed|null
     */
    public static function parseEndorsement(mixed $doc): ?array
    {
        if (!is_array($doc) || self::uint($doc['v'] ?? null) !== 1 || ($doc['type'] ?? null) !== 'key-endorsement') {
            return null;
        }
        $kid = $doc['kid'] ?? null;
        $publicKey = $doc['publicKey'] ?? null;
        $signature = $doc['signature'] ?? null;
        $rootId = $doc['rootId'] ?? null;
        if (!self::isKid($kid) || !is_string($publicKey) || preg_match(self::B64_KEY, $publicKey) !== 1) {
            return null;
        }
        if (($doc['purpose'] ?? null) !== self::BUNDLE_SIGNING) {
            return null;
        }
        $notBefore = self::uint($doc['notBefore'] ?? null);
        if ($notBefore === null) {
            return null;
        }
        $notAfter = null;
        if (($doc['notAfter'] ?? null) !== null) {
            $notAfter = self::uint($doc['notAfter']);
            if ($notAfter === null || $notAfter < $notBefore) {
                return null;
            }
        }
        if (!is_string($signature) || preg_match(self::B64_SIG, $signature) !== 1) {
            return null;
        }
        if ($rootId !== null && !self::isKid($rootId)) {
            return null;
        }
        return ['kid' => $kid, 'publicKey' => $publicKey, 'purpose' => self::BUNDLE_SIGNING, 'notBefore' => $notBefore, 'notAfter' => $notAfter, 'rootId' => $rootId, 'signature' => $signature];
    }

    /**
     * Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked.
     *
     * @return Revoked|null
     */
    public static function parseRevocation(mixed $doc): ?array
    {
        if (!is_array($doc) || self::uint($doc['v'] ?? null) !== 1 || ($doc['type'] ?? null) !== 'key-revocation') {
            return null;
        }
        $sequence = self::uint($doc['sequence'] ?? null);
        $issuedAt = self::uint($doc['issuedAt'] ?? null);
        $revoked = $doc['revoked'] ?? null;
        $signature = $doc['signature'] ?? null;
        $rootId = $doc['rootId'] ?? null;
        if ($sequence === null || $sequence < 1 || $issuedAt === null) {
            return null;
        }
        if (!is_array($revoked) || !array_is_list($revoked) || count($revoked) > self::MAX_REVOKED) {
            return null;
        }
        if (!is_string($signature) || preg_match(self::B64_SIG, $signature) !== 1 || ($rootId !== null && !self::isKid($rootId))) {
            return null;
        }
        $out = [];
        foreach ($revoked as $e) {
            if (!is_array($e) || !self::isKid($e['kid'] ?? null)) {
                return null;
            }
            $at = self::uint($e['revokedAt'] ?? null);
            if ($at === null) {
                return null;
            }
            if ($out !== [] && strcmp($out[count($out) - 1][0], $e['kid']) >= 0) { // sorted ascending (bytes), no duplicates
                return null;
            }
            $out[] = [$e['kid'], $at];
        }
        return ['sequence' => $sequence, 'issuedAt' => $issuedAt, 'revoked' => $out, 'rootId' => $rootId, 'signature' => $signature];
    }

    /** @param Endorsed $e */
    public static function endorsementMessage(array $e): string
    {
        return implode("\n", [self::ENDORSEMENT_CONTEXT, $e['kid'], $e['publicKey'], $e['purpose'], (string) $e['notBefore'], $e['notAfter'] === null ? '-' : (string) $e['notAfter']]);
    }

    /** @param Revoked $r */
    public static function revocationMessage(array $r): string
    {
        $lines = [self::REVOCATION_CONTEXT, (string) $r['sequence'], (string) $r['issuedAt'], (string) count($r['revoked'])];
        foreach ($r['revoked'] as [$kid, $at]) {
            $lines[] = $kid . ' ' . $at;
        }
        return implode("\n", $lines);
    }

    /**
     * Imports the embedded / configured root public keys. Malformed entries are skipped (an unusable root can never verify).
     *
     * @param iterable<mixed> $roots
     * @return list<array{kid: ?string, key: string}>
     */
    public static function importRoots(iterable $roots): array
    {
        $jwks = [];
        foreach ($roots as $r) {
            if (is_array($r) && is_string($r['id'] ?? null) && is_string($r['x'] ?? null) && preg_match(self::B64_KEY, $r['x']) === 1) {
                $jwks[] = ['kty' => 'OKP', 'crv' => 'Ed25519', 'x' => $r['x'], 'kid' => $r['id']];
            }
        }
        return Signature::importKeys($jwks);
    }

    /**
     * True when one of $roots (the hinted root first) verifies $signature over $message. Never throws.
     *
     * @param list<array{kid: ?string, key: string}> $roots
     */
    private static function signedByRoot(array $roots, ?string $rootId, string $signature, string $message): bool
    {
        if (!Signature::available()) {
            return false;
        }
        $sig = Signature::base64UrlDecode($signature);
        if ($sig === null || strlen($sig) !== 64) {
            return false;
        }
        $ordered = $roots;
        if ($rootId !== null) {
            $ordered = [...array_filter($roots, static fn ($r) => $r['kid'] === $rootId), ...array_filter($roots, static fn ($r) => $r['kid'] !== $rootId)];
        }
        foreach ($ordered as $r) {
            try {
                if (sodium_crypto_sign_verify_detached($sig, $message, $r['key'])) {
                    return true;
                }
            } catch (\Throwable) {
                // try the next root
            }
        }
        return false;
    }

    /**
     * The endorsement when it is well-formed and signed by one of $roots; the validity window is checked separately.
     *
     * @param list<array{kid: ?string, key: string}> $roots
     * @return Endorsed|null
     */
    public static function verifyEndorsement(mixed $doc, array $roots): ?array
    {
        $e = self::parseEndorsement($doc);
        if ($e === null || $roots === []) {
            return null;
        }
        return self::signedByRoot($roots, $e['rootId'], $e['signature'], self::endorsementMessage($e)) ? $e : null;
    }

    /**
     * The revocation when it is well-formed and signed by one of $roots.
     *
     * @param list<array{kid: ?string, key: string}> $roots
     * @return Revoked|null
     */
    public static function verifyRevocation(mixed $doc, array $roots): ?array
    {
        $r = self::parseRevocation($doc);
        if ($r === null || $roots === []) {
            return null;
        }
        return self::signedByRoot($roots, $r['rootId'], $r['signature'], self::revocationMessage($r)) ? $r : null;
    }

    /** True when $now (unix seconds) is inside the window, allowing CLOCK_SKEW_SECONDS at both ends. */
    public static function inWindow(?int $notBefore, ?int $notAfter, float|int $now): bool
    {
        return $now >= (int) $notBefore - self::CLOCK_SKEW_SECONDS && ($notAfter === null || $now <= $notAfter + self::CLOCK_SKEW_SECONDS);
    }

    /**
     * The keys that verified endorsements vouch for. A kid named with two different public keys is conflicted and dropped
     * (fail closed). Windows are kept so that validity is evaluated again at every use.
     *
     * @param array<mixed> $docs
     * @param list<array{kid: ?string, key: string}> $roots
     * @return list<array{kid: string, key: string, publicKey: string, windows: list<Window>}>
     */
    public static function endorsedKeys(array $docs, array $roots): array
    {
        $byKid = []; // kid => ['publicKey' => ..., 'windows' => [...]] or false (conflict)
        foreach (array_slice(array_values($docs), 0, self::MAX_ENDORSEMENTS) as $doc) {
            $e = self::verifyEndorsement($doc, $roots);
            if ($e === null) {
                continue;
            }
            $window = ['notBefore' => $e['notBefore'], 'notAfter' => $e['notAfter']];
            $have = $byKid[$e['kid']] ?? null;
            if ($have === false) {
                continue;
            }
            if ($have === null) {
                $byKid[$e['kid']] = ['publicKey' => $e['publicKey'], 'windows' => [$window]];
            } elseif ($have['publicKey'] !== $e['publicKey']) {
                $byKid[$e['kid']] = false;
            } else {
                $byKid[$e['kid']]['windows'][] = $window;
            }
        }
        $out = [];
        foreach ($byKid as $kid => $v) {
            if ($v === false) {
                continue;
            }
            $imported = Signature::importKeys([['kty' => 'OKP', 'crv' => 'Ed25519', 'x' => $v['publicKey'], 'kid' => (string) $kid]]);
            if (count($imported) === 1) { // otherwise: not a usable Ed25519 key
                $out[] = ['kid' => (string) $kid, 'key' => $imported[0]['key'], 'publicKey' => $v['publicKey'], 'windows' => $v['windows']];
            }
        }
        return $out;
    }

    /**
     * The state after seeing $r, or $held unchanged when $r is older than what was already seen (replay of a shorter list).
     * An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session.
     *
     * @param State|null $held
     * @param Revoked $r
     * @param array<string, mixed> $doc
     * @return State
     */
    public static function applyRevocation(?array $held, array $r, array $doc): array
    {
        if ($held !== null && $r['sequence'] < $held['sequence']) {
            return $held;
        }
        $kids = $held['kids'] ?? [];
        foreach ($r['revoked'] as [$kid]) {
            $kids[$kid] = true;
        }
        return ['sequence' => $r['sequence'], 'kids' => $kids, 'doc' => $doc];
    }

    /**
     * The statement as it is persisted: only the members that are signed, plus the root hint.
     *
     * @param Revoked $r
     * @return array<string, mixed>
     */
    public static function revocationDoc(array $r): array
    {
        $d = ['v' => 1, 'type' => 'key-revocation', 'sequence' => $r['sequence'], 'issuedAt' => $r['issuedAt'],
            'revoked' => array_map(static fn (array $e) => ['kid' => $e[0], 'revokedAt' => $e[1]], $r['revoked'])];
        if ($r['rootId'] !== null && $r['rootId'] !== '') {
            $d['rootId'] = $r['rootId'];
        }
        $d['signature'] = $r['signature'];
        return $d;
    }
}
