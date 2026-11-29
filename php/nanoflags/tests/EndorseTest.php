<?php

declare(strict_types=1);

namespace NanoFlags\Tests;

use NanoFlags\Roots;
use NanoFlags\Verify\Endorsement as E;
use PHPUnit\Framework\TestCase;

/**
 * Key endorsement: the cross-language test vectors and the form / state rules (docs/design/key-endorsement.md).
 *
 * tests/vectors/key-endorsement-v1.json is a verbatim copy of packages/sdk/test/vectors/key-endorsement-v1.json of the
 * NanoFlags monorepo, produced by packages/sdk/scripts/gen-endorsement-vectors.mjs (test keys only, no authority anywhere).
 * Do not edit it by hand: regenerate it there and copy it. Every SDK runs the same cases and must reach the same outcomes.
 */
final class EndorseTest extends TestCase
{
    private const VECTORS = __DIR__ . '/vectors/key-endorsement-v1.json';
    /** sha256 of the monorepo's committed vector file; a change here means the vectors were regenerated (copy them again). */
    private const VECTORS_SHA256 = '9b58d8eddb17afedcdec98b4eeee7f74bd5a892cb169e33f8b9d103aa3c8107e';

    /** @var array<string, mixed> */
    private array $v;

    protected function setUp(): void
    {
        $this->v = json_decode((string) file_get_contents(self::VECTORS), true, 512, JSON_THROW_ON_ERROR);
    }

    /** @param list<string> $ids */
    private function roots(array $ids): array
    {
        return E::importRoots(array_map(fn (string $i) => ['id' => $i, 'x' => $this->v['roots'][$i]], $ids));
    }

    private function kase(string $kind, string $name): array
    {
        foreach ($this->v[$kind] as $c) {
            if ($c['name'] === $name) {
                return $c;
            }
        }
        self::fail("no case $name");
    }

    public function testEmbeddedRootsAreTheRealPrimaryAndBackupRoots(): void
    {
        self::assertSame([
            ['id' => 'primary', 'x' => '2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU'],
            ['id' => 'backup', 'x' => '3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo'],
        ], Roots::PUBLIC_KEYS);
        self::assertTrue(Roots::EMBEDDED);
    }

    public function testTheVectorFileIsTheCopyOfTheMonorepoFile(): void
    {
        self::assertSame(self::VECTORS_SHA256, hash_file('sha256', self::VECTORS));
        self::assertSame('nanoflags-key-endorsement-v1', $this->v['spec']);
        self::assertSame([22, 10, 12], [count($this->v['endorsements']), count($this->v['revocations']), count($this->v['scenarios'])]);
    }

    public function testEveryEndorsementCase(): void
    {
        $roots = $this->roots(['primary', 'backup']);
        self::assertSame(E::CLOCK_SKEW_SECONDS, $this->v['clockSkewSeconds']);
        foreach ($this->v['endorsements'] as $c) {
            $parsed = E::parseEndorsement($c['doc']);
            self::assertSame($c['expect']['form'], $parsed !== null, $c['name'] . ': form');
            if ($c['expect']['rootVerified']) {
                self::assertSame($c['message'], E::endorsementMessage($parsed), $c['name'] . ': message');
            }
            $verified = E::verifyEndorsement($c['doc'], $roots);
            self::assertSame($c['expect']['rootVerified'], $verified !== null, $c['name'] . ': rootVerified');
            if ($verified !== null) {
                self::assertSame($c['expect']['current'], E::inWindow($verified['notBefore'], $verified['notAfter'], $this->v['now']), $c['name'] . ': current');
            }
        }
    }

    public function testEveryRevocationCase(): void
    {
        $roots = $this->roots(['primary', 'backup']);
        foreach ($this->v['revocations'] as $c) {
            $parsed = E::parseRevocation($c['doc']);
            self::assertSame($c['expect']['form'], $parsed !== null, $c['name'] . ': form');
            if ($c['expect']['rootVerified']) {
                self::assertSame($c['message'], E::revocationMessage($parsed), $c['name'] . ': message');
            }
            self::assertSame($c['expect']['rootVerified'], E::verifyRevocation($c['doc'], $roots) !== null, $c['name'] . ': rootVerified');
        }
    }

    public function testEveryScenario(): void
    {
        foreach ($this->v['scenarios'] as $sc) {
            $roots = $this->roots($sc['roots']);
            $keys = E::endorsedKeys(array_map(fn (string $n) => $this->kase('endorsements', $n)['doc'], $sc['endorsements']), $roots);
            $state = null;
            foreach ($sc['revocations'] as $n) {
                $r = E::verifyRevocation($this->kase('revocations', $n)['doc'], $roots);
                if ($r !== null) {
                    $state = E::applyRevocation($state, $r, E::revocationDoc($r));
                }
            }
            $trusted = [];
            foreach ($keys as $k) {
                if (isset($state['kids'][$k['kid']])) {
                    continue;
                }
                foreach ($k['windows'] as $w) {
                    if (E::inWindow($w['notBefore'], $w['notAfter'], $sc['now'])) {
                        $trusted[$k['kid']] = $k['publicKey'];
                        break;
                    }
                }
            }
            self::assertSame($sc['expectTrusted'], $trusted === [] ? [] : $trusted, $sc['name']);
        }
    }

    public function testFormChecksForEndorsements(): void
    {
        $good = $this->kase('endorsements', 'valid-primary')['doc'];
        self::assertNotNull(E::parseEndorsement($good));
        self::assertNotNull(E::parseEndorsement($good + ['extra' => 1])); // unknown members are ignored
        foreach ([['kid', 5], ['publicKey', null], ['purpose', null], ['notBefore', '1'], ['notBefore', 1.5], ['notBefore', -1], ['notBefore', true],
                  ['notAfter', 'x'], ['signature', 'short'], ['rootId', 7], ['v', true], ['v', 2], ['kid', "k2\n"], ['kid', '']] as [$k, $v]) {
            self::assertNull(E::parseEndorsement([$k => $v] + $good), $k . '=' . var_export($v, true));
        }
        $d = $good;
        unset($d['purpose']);
        self::assertNull(E::parseEndorsement($d));
        self::assertNotNull(E::parseEndorsement(['rootId' => null] + $good));
        self::assertNull(E::parseEndorsement(['notBefore' => 2 ** 53] + $good));
        self::assertNotNull(E::parseEndorsement(['notBefore' => 1790000000.0, 'notAfter' => null] + $good)); // JS: 5.0 is the integer 5
        foreach ([null, 'x', 7, true] as $junk) {
            self::assertNull(E::parseEndorsement($junk));
        }
    }

    public function testFormChecksForRevocations(): void
    {
        $rev = $this->kase('revocations', 'revokes-k1-k2-seq3')['doc'];
        self::assertNotNull(E::parseRevocation($rev));
        self::assertNull(E::parseRevocation(['revoked' => array_reverse($rev['revoked'])] + $rev));
        self::assertNull(E::parseRevocation(['revoked' => 'k1'] + $rev));
        self::assertNull(E::parseRevocation(['revoked' => array_fill(0, 1025, ['kid' => 'k', 'revokedAt' => 1])] + $rev));
        self::assertNull(E::parseRevocation(['sequence' => 0] + $rev));
        self::assertNull(E::parseRevocation(['rootId' => 5] + $rev));
    }

    public function testTheEndorsementCapIs64Documents(): void
    {
        $good = $this->kase('endorsements', 'valid-primary')['doc'];
        $roots = $this->roots(['primary']);
        self::assertSame([], E::endorsedKeys([...array_fill(0, 64, null), $good], $roots)); // the valid one is the 65th and is not looked at
        self::assertCount(1, E::endorsedKeys([$good], $roots));
    }

    public function testMalformedRootsAreSkippedAndNoRootsVerifyNothing(): void
    {
        $x = $this->v['roots']['primary'];
        self::assertSame([], E::importRoots([['id' => 'primary', 'x' => 'short'], ['id' => 1, 'x' => $x], null, 'x', ['x' => $x]]));
        self::assertNull(E::verifyEndorsement($this->kase('endorsements', 'valid-primary')['doc'], []));
    }

    public function testRevocationState(): void
    {
        $mk = static fn (int $seq, array $kids) => ['sequence' => $seq, 'issuedAt' => 1, 'revoked' => array_map(static fn ($k) => [$k, 1], $kids), 'rootId' => null, 'signature' => ''];
        $s1 = E::applyRevocation(null, $mk(5, ['a', 'b']), ['d' => 5]);
        self::assertSame($s1, E::applyRevocation($s1, $mk(2, ['a']), ['d' => 2])); // an older sequence changes nothing
        $equal = E::applyRevocation($s1, $mk(5, ['c']), ['d' => '5b']);
        self::assertSame([5, ['a', 'b', 'c']], [$equal['sequence'], array_keys($equal['kids'])]);
        $newer = E::applyRevocation($equal, $mk(7, []), ['d' => 7]); // kids are never un-revoked within a session
        self::assertSame([7, ['a', 'b', 'c'], ['d' => 7]], [$newer['sequence'], array_keys($newer['kids']), $newer['doc']]);
    }
}
