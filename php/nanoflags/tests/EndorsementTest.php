<?php

declare(strict_types=1);

namespace NanoFlags\Tests;

use NanoFlags\Client;
use NanoFlags\Engine\Engine;
use NanoFlags\Keys;
use NanoFlags\NanoFlagsException;
use NanoFlags\Status;
use NanoFlags\Store\MemoryStore;
use PHPUnit\Framework\TestCase;

/**
 * Client behaviour with endorsement checking on (docs/design/key-endorsement.md; port of packages/sdk/test/endorsement.test.ts).
 * Roots are passed as verify['endorsementRoots']; the SDK embeds none yet. Every key here is a throwaway.
 */
final class EndorsementTest extends TestCase
{
    private FakeEdge $edge;
    private MemoryStore $store;
    private float $now = 1_800_000_000.0;
    /** @var list<NanoFlagsException> */
    private array $errors = [];
    /** @var array{id: string, secret: string, x: string} */
    private array $primary;
    private array $backup;
    private array $stranger;
    private string $attacker;
    /** @var list<array{id: string, x: string}> */
    private array $roots;

    private static function b64(string $b): string
    {
        return rtrim(strtr(base64_encode($b), '+/', '-_'), '=');
    }

    private static function root(string $id): array
    {
        $kp = sodium_crypto_sign_keypair();
        return ['id' => $id, 'secret' => sodium_crypto_sign_secretkey($kp), 'x' => self::b64(sodium_crypto_sign_publickey($kp))];
    }

    protected function setUp(): void
    {
        FakeEdge::resetProcessState();
        $this->forgetMemo();
        $this->edge = new FakeEdge();
        $this->store = new MemoryStore();
        $this->errors = [];
        $this->primary = self::root('primary');
        $this->backup = self::root('backup');
        $this->stranger = self::root('stranger');
        $this->attacker = sodium_crypto_sign_secretkey(sodium_crypto_sign_keypair());
        $this->roots = [['id' => 'primary', 'x' => $this->primary['x']], ['id' => 'backup', 'x' => $this->backup['x']]];
    }

    /** The parsed / verified bundle memory of the client class is per process: tests start without it. */
    private function forgetMemo(): void
    {
        (new \ReflectionProperty(Client::class, 'memo'))->setValue(null, []);
    }

    private function sign(array $root, string $message): string
    {
        return self::b64(sodium_crypto_sign_detached($message, $root['secret']));
    }

    /** @param array<string, mixed> $o */
    private function endorsement(array $root, array $o = []): array
    {
        $f = [
            'kid' => $o['kid'] ?? $this->edge->kid,
            'publicKey' => $o['publicKey'] ?? $this->edge->jwk['x'],
            'purpose' => $o['purpose'] ?? 'bundle-signing',
            'notBefore' => $o['notBefore'] ?? (int) $this->now - 3600,
            'notAfter' => array_key_exists('notAfter', $o) ? $o['notAfter'] : (int) $this->now + 86400,
        ];
        $msg = implode("\n", ['nanoflags-key-endorsement-v1', $f['kid'], $f['publicKey'], $f['purpose'], (string) $f['notBefore'], $f['notAfter'] === null ? '-' : (string) $f['notAfter']]);
        return ['v' => 1, 'type' => 'key-endorsement'] + $f + ['rootId' => $root['id'], 'signature' => $this->sign($root, $msg)];
    }

    /** @param list<string> $kids */
    private function revocation(array $root, int $sequence, array $kids): array
    {
        sort($kids);
        $revoked = array_map(fn (string $k) => ['kid' => $k, 'revokedAt' => (int) $this->now - 10], $kids);
        $issued = (int) $this->now;
        $msg = implode("\n", ['nanoflags-key-revocation-v1', (string) $sequence, (string) $issued, (string) count($revoked), ...array_map(fn ($r) => $r['kid'] . ' ' . $r['revokedAt'], $revoked)]);
        return ['v' => 1, 'type' => 'key-revocation', 'sequence' => $sequence, 'issuedAt' => $issued, 'revoked' => $revoked, 'rootId' => $root['id'], 'signature' => $this->sign($root, $msg)];
    }

    private function listed(): array
    {
        return [$this->edge->jwk + ['alg' => 'EdDSA', 'use' => 'sig', 'status' => 'active']];
    }

    /** @param array<string, mixed> $options */
    private function client(?array $keysBody, array $options = [], array|bool|null $verify = null): Client
    {
        $this->edge->keysBody = $keysBody;
        return new Client(...$options + [
            'sdkKey' => 'nf_srv_test',
            'baseUrl' => FakeEdge::BASE,
            'cache' => $this->store,
            'http' => $this->edge,
            'verify' => $verify ?? ['fetchKeys' => true, 'require' => true, 'endorsementRoots' => $this->roots],
            'events' => false,
            'onError' => function (NanoFlagsException $e): void {
                $this->errors[] = $e;
            },
            'clock' => fn (): float => $this->now,
        ]);
    }

    /** @return list<string> */
    private function codes(): array
    {
        return array_map(static fn (NanoFlagsException $e) => $e->errorCode, $this->errors);
    }

    private function entryKey(): string
    {
        return 'nanoflags.bundle.' . sprintf('%08x', Engine::murmur3(FakeEdge::BASE . '|nf_srv_test'));
    }

    private function assertRejected(?array $keysBody): Client
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client($keysBody);
        self::assertNull($c->revision());
        self::assertSame(Status::NOT_READY, $c->status());
        self::assertSame('signature', $this->codes()[0] ?? null);
        self::assertSame(1, $this->edge->count('/v1/keys'));
        return $c;
    }

    public function testAValidEndorsementMakesTheUnknownKidTrusted(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary)]]);
        self::assertSame(3, $c->revision());
        self::assertSame(Status::READY, $c->status());
        self::assertSame([], $this->codes());
    }

    public function testTheBackupRootIsAcceptedToo(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        self::assertSame(3, $this->client(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->backup)]])->revision());
    }

    public function testNoEndorsementsAtAllAPlainKeysAnswer(): void
    {
        $this->assertRejected(['keys' => $this->listed()]);
    }

    public function testAnOldEdgeAnswerWithoutTheNewMembers(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'unknown' => 1]);
    }

    public function testAnEndorsementByARootTheSdkDoesNotTrust(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->stranger)]]);
    }

    public function testAnEndorsementForAnotherKid(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary, ['kid' => 'k9'])]]);
    }

    public function testAnEndorsementForAnotherPublicKeyUnderTheSameKid(): void
    {
        // The attacker's key is listed under the kid the owner's key has; the bundle is signed by the attacker's key.
        $other = ['x' => self::b64(sodium_crypto_sign_publickey_from_secretkey($this->attacker))] + $this->edge->jwk;
        $this->edge->setBundle(FakeEdge::bundle(3));
        $this->edge->signWith($this->attacker);
        $this->edge->keysBody = null;
        $c = $this->client(['keys' => [$other], 'endorsements' => [$this->endorsement($this->primary)]]);
        self::assertNull($c->revision());
        self::assertSame('signature', $this->codes()[0] ?? null);
    }

    public function testAnExpiredEndorsement(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary, ['notBefore' => (int) $this->now - 7200, 'notAfter' => (int) $this->now - 1000])]]);
    }

    public function testANotYetValidEndorsement(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary, ['notBefore' => (int) $this->now + 1000])]]);
    }

    public function testATamperedSignature(): void
    {
        $e = $this->endorsement($this->primary);
        $e['signature'] = ($e['signature'][0] === 'A' ? 'B' : 'A') . substr($e['signature'], 1);
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$e]]);
    }

    public function testAnotherPurposeOrAWrongForm(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary, ['purpose' => 'root-signing']), ['v' => 1], null, 'x']]);
    }

    public function testARevocationSignatureDoesNotEndorse(): void
    {
        $e = $this->endorsement($this->primary);
        $e['signature'] = $this->revocation($this->primary, 1, [])['signature'];
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$e]]);
    }

    public function testARejectedUpdateKeepsTheLastGoodBundleMakesTheClientStaleAndTheFloorHolds(): void
    {
        $body = ['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary)]];
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client($body);
        self::assertSame(3, $c->revision());
        // The attacker's key signs r9 under the endorsed kid.
        $this->edge->setBundle(FakeEdge::bundle(9));
        $this->edge->signWith($this->attacker);
        $this->now += 31;
        $c->refresh();
        self::assertSame([3, Status::STALE, 'signature'], [$c->revision(), $c->status(), end($this->errors)->errorCode]);
        // The honest key still works afterwards, and an older revision is refused (rollback floor).
        $this->edge->setBundle(FakeEdge::bundle(4));
        $this->now += 31;
        $c->refresh();
        self::assertSame(4, $c->revision());
        $this->edge->setBundle(FakeEdge::bundle(2));
        $this->now += 31;
        $c->refresh();
        self::assertSame([4, 'rollback'], [$c->revision(), end($this->errors)->errorCode]);
    }

    public function testAPinnedKeyNeedsNoEndorsementAndKeysIsNotConsulted(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed()], [], ['publicKeys' => [$this->edge->jwk], 'require' => true, 'endorsementRoots' => $this->roots]);
        self::assertSame([3, 0], [$c->revision(), $this->edge->count('/v1/keys')]);
    }

    public function testTheAttackersKeyListedUnderAPinnedKidIsNotTrusted(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $this->edge->signWith($this->attacker);
        $other = ['x' => self::b64(sodium_crypto_sign_publickey_from_secretkey($this->attacker))] + $this->edge->jwk;
        $c = $this->client(['keys' => [$other]], [], ['publicKeys' => [$this->edge->jwk], 'require' => true, 'endorsementRoots' => $this->roots]);
        self::assertNull($c->revision());
        self::assertSame(['signature', 0], [$this->codes()[0] ?? null, $this->edge->count('/v1/keys')]);
    }

    public function testWithAnEmptyRootsListNothingChanges(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed()], [], ['fetchKeys' => true, 'require' => true, 'endorsementRoots' => []]);
        self::assertSame([3, []], [$c->revision(), $this->codes()]);
    }

    public function testWithoutTheOptionAnotherEdgeIsNotSubjectToTheCheck(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed()], [], true);
        self::assertSame([3, []], [$c->revision(), $this->codes()]);
    }

    public function testTheOfficialEdgeIsCheckedWithTheEmbeddedRootsUnlessTheOptionGivesAnEmptyList(): void
    {
        $flag = static function (Client $c): bool {
            return (new \ReflectionProperty(Client::class, 'endorsing'))->getValue($c);
        };
        $mk = fn (?array $verify) => new Client(sdkKey: 'nf_srv_test', baseUrl: Keys::OFFICIAL_EDGE_URL, http: $this->edge, events: false, verify: $verify, offline: true);
        self::assertTrue($flag($mk(null)));
        self::assertTrue($flag($mk(['endorsementRoots' => $this->roots])));
        self::assertFalse($flag($mk(['endorsementRoots' => []])));
    }

    // ---------------------------------------------------------------------------------------------- revocation

    public function testARevokedKidIsNotTrustedEvenWithAValidEndorsement(): void
    {
        $this->assertRejected(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary)], 'revocation' => $this->revocation($this->primary, 2, [$this->edge->kid])]);
    }

    public function testAForgedRevocationIsIgnored(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary)], 'revocation' => $this->revocation($this->stranger, 2, [$this->edge->kid])]);
        self::assertSame(3, $c->revision());
    }

    public function testALaterRevocationStopsATrustedKeyAndAnOlderListDoesNotUndoIt(): void
    {
        $e = $this->endorsement($this->primary, ['notAfter' => null]);
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed(), 'endorsements' => [$e]]);
        self::assertSame(3, $c->revision());
        self::assertSame(1, $this->edge->count('/v1/keys'));
        // Within the hour nothing is asked again; two hours later /v1/keys is reloaded and its revocation (sequence 5) applies.
        $this->edge->setBundle(FakeEdge::bundle(4));
        $this->now += 600;
        $c->refresh();
        self::assertSame([4, 1], [$c->revision(), $this->edge->count('/v1/keys')]);
        $this->edge->keysBody = ['keys' => $this->listed(), 'endorsements' => [$e], 'revocation' => $this->revocation($this->primary, 5, [$this->edge->kid])];
        $this->edge->setBundle(FakeEdge::bundle(5));
        $this->now += 2 * 3600;
        $c->refresh();
        self::assertSame(2, $this->edge->count('/v1/keys'));
        self::assertSame([4, Status::STALE, 'signature'], [$c->revision(), $c->status(), end($this->errors)->errorCode]);
        // The edge (or someone in the middle) replays the older, shorter list (sequence 1, nothing revoked): nothing changes.
        $this->edge->keysBody = ['keys' => $this->listed(), 'endorsements' => [$e], 'revocation' => $this->revocation($this->primary, 1, [])];
        $this->edge->setBundle(FakeEdge::bundle(6));
        $this->now += 2 * 3600 + 120;
        $c->refresh();
        self::assertSame([4, 'signature'], [$c->revision(), end($this->errors)->errorCode]);
        // A new client of the same process starts with the highest sequence seen (never lowered), also without a cache.
        $d = $this->client($this->edge->keysBody, ['cache' => false]);
        self::assertNull($d->revision());
    }

    // ---------------------------------------------------------------------------------------------- persistence

    public function testTheRevocationIsStoredWithTheBundleVerifiedAgainOnReadAndATamperedCopyCannotLowerIt(): void
    {
        $e = $this->endorsement($this->primary);
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed(), 'endorsements' => [$e], 'revocation' => $this->revocation($this->primary, 7, ['old'])]);
        self::assertSame(3, $c->revision());
        $saved = json_decode((string) $this->store->get($this->entryKey()), true);
        self::assertSame([7, 'old'], [$saved['revocation']['sequence'], $saved['revocation']['revoked'][0]['kid']]);

        // A new process: the stored statement (verified again against the roots) revokes the edge's kid at sequence 9; the edge
        // answers with an older revocation and the endorsement, and the key stays refused (the stored copy is not trusted either).
        FakeEdge::resetProcessState();
        $this->forgetMemo();
        $kRev = $this->revocation($this->primary, 9, [$this->edge->kid]);
        $store2 = new MemoryStore();
        $store2->set($this->entryKey(), (string) json_encode(['revocation' => $kRev] + $saved));
        $this->edge->setBundle(FakeEdge::bundle(4));
        $this->errors = [];
        $c2 = $this->client(['keys' => $this->listed(), 'endorsements' => [$e], 'revocation' => $this->revocation($this->primary, 7, [])], ['cache' => $store2]);
        self::assertNull($c2->revision());
        self::assertContains('signature', $this->codes());

        // The same record with a tampered statement (sequence edited, the signature no longer fits) is ignored.
        FakeEdge::resetProcessState();
        $this->forgetMemo();
        $store3 = new MemoryStore();
        $store3->set($this->entryKey(), (string) json_encode(['revocation' => ['sequence' => 1] + $kRev] + $saved));
        $this->errors = [];
        $c3 = $this->client(['keys' => $this->listed(), 'endorsements' => [$e]], ['cache' => $store3]);
        self::assertSame([3, []], [$c3->revision(), $this->codes()]); // the cached copy verifies again and is used
    }

    public function testWithoutAStoreTheRevocationIsKeptInMemoryOnly(): void
    {
        $this->edge->setBundle(FakeEdge::bundle(3));
        $c = $this->client(['keys' => $this->listed(), 'endorsements' => [$this->endorsement($this->primary)], 'revocation' => $this->revocation($this->primary, 2, ['other'])], ['cache' => false]);
        self::assertSame(3, $c->revision());
        self::assertSame(2, (new \ReflectionProperty(Client::class, 'revocation'))->getValue($c)['sequence']);
    }
}
