// Key endorsement (SDK bug 4): statement formats, canonical messages and trust rules, against the cross-language vectors.
//
// test/fixtures/key-endorsement-v1.json is a verbatim copy of packages/sdk/test/vectors/key-endorsement-v1.json of the
// NanoFlags monorepo (generated there by packages/sdk/scripts/gen-endorsement-vectors.mjs; test keys only). Do not edit it
// here: regenerate it in the monorepo and copy it, so every SDK agrees byte for byte.
@TestOn('vm')
library;

import 'dart:convert';
import 'dart:io';

import 'package:nanoflags/nanoflags.dart';
import 'package:nanoflags/src/endorse.dart';
import 'package:nanoflags/verify.dart' show ImportedKey;
import 'package:test/test.dart';

void main() {
  final vectors = jsonDecode(File('test/fixtures/key-endorsement-v1.json').readAsStringSync()) as Map<String, Object?>;
  final rootX = (vectors['roots'] as Map).cast<String, String>();
  final now = vectors['now'] as int;
  List<Map<String, Object?>> list(String k) => [for (final e in vectors[k] as List) (e as Map).cast<String, Object?>()];
  final endorsements = list('endorsements'), revocations = list('revocations'), scenarios = list('scenarios');
  Map<String, Object?> expectOf(Map<String, Object?> c) => (c['expect'] as Map).cast<String, Object?>();
  Object? docOf(String name, List<Map<String, Object?>> from) => from.firstWhere((c) => c['name'] == name)['doc'];
  List<ImportedKey> rootsOf(Iterable<String> ids) => importRoots([for (final id in ids) {'id': id, 'x': rootX[id]}]);

  group('the roots embedded in this SDK', () {
    test('are the real primary and backup roots (public keys only), so the endorsement check is on for the official edge', () {
      expect(rootPublicKeys, [
        {'id': 'primary', 'x': '2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU'},
        {'id': 'backup', 'x': '3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo'},
      ]);
      expect(rootKeysEmbedded, isTrue);
    });
  });

  group('test vectors (key-endorsement-v1.json, shared with every SDK)', () {
    test('the vector file is the expected one (counts, spec, skew)', () {
      expect(vectors['spec'], 'nanoflags-key-endorsement-v1');
      expect(vectors['clockSkewSeconds'], clockSkewSeconds);
      expect([endorsements.length, revocations.length, scenarios.length], [22, 10, 12]);
    });

    test('every endorsement case: the SDK message equals the vector message, form / root / validity outcomes match', () async {
      final roots = rootsOf(['primary', 'backup']);
      var n = 0;
      for (final c in endorsements) {
        final name = c['name'];
        final want = expectOf(c);
        final parsed = parseEndorsement(c['doc']);
        expect(parsed != null, want['form'], reason: '$name: form');
        if (want['rootVerified'] == true) expect(endorsementMessage(parsed!), c['message'], reason: '$name: message');
        final verified = await verifyEndorsement(c['doc'], roots);
        expect(verified != null, want['rootVerified'], reason: '$name: rootVerified');
        if (verified != null) expect(inWindow(Window(verified.notBefore, verified.notAfter), now), want['current'], reason: '$name: current');
        n++;
      }
      expect(n, 22);
    });

    test('every revocation case: form and root verification match, messages are byte-identical', () async {
      final roots = rootsOf(['primary', 'backup']);
      var n = 0;
      for (final c in revocations) {
        final name = c['name'];
        final want = expectOf(c);
        final parsed = parseRevocation(c['doc']);
        expect(parsed != null, want['form'], reason: '$name: form');
        if (want['rootVerified'] == true) expect(revocationMessage(parsed!), c['message'], reason: '$name: message');
        expect((await verifyRevocation(c['doc'], roots)) != null, want['rootVerified'], reason: '$name: rootVerified');
        n++;
      }
      expect(n, 10);
    });

    test('every scenario: the trusted (kid, public key) set at `now` matches', () async {
      var n = 0;
      for (final sc in scenarios) {
        final roots = rootsOf((sc['roots'] as List).cast<String>());
        final docs = [for (final name in (sc['endorsements'] as List).cast<String>()) docOf(name, endorsements)];
        final keys = await endorsedKeys(docs, roots);
        RevocationState? state;
        for (final name in (sc['revocations'] as List).cast<String>()) {
          final r = await verifyRevocation(docOf(name, revocations), roots);
          if (r != null) state = applyRevocation(state, r, revocationDoc(r));
        }
        final at = sc['now'] as int;
        final trusted = <String, String>{
          for (final k in keys)
            if (!(state?.kids.contains(k.kid) ?? false) && k.windows.any((w) => inWindow(w, at))) k.kid: k.publicKey,
        };
        expect(trusted, (sc['expectTrusted'] as Map).cast<String, String>(), reason: sc['name'] as String);
        n++;
      }
      expect(n, 12);
    });
  });

  group('form checks', () {
    final good = (docOf('valid-primary', endorsements) as Map).cast<String, Object?>();
    test('a valid document parses; unknown members are ignored; a missing or wrong type of any signed field is refused', () {
      expect(parseEndorsement(good), isNotNull);
      expect(parseEndorsement({...good, 'extra': 1}), isNotNull);
      final bad = <(String, Object?)>[
        ('kid', 5), ('publicKey', null), ('purpose', null), ('notBefore', '1'), ('notBefore', 1.5), ('notBefore', -1), ('notAfter', 'x'), ('signature', 'short'), ('rootId', 7), //
        ('notBefore', 9007199254740992),
      ];
      for (final (k, v) in bad) {
        expect(parseEndorsement({...good, k: v}), isNull, reason: '$k=$v');
      }
      expect(parseEndorsement({...good}..remove('notAfter')), isNull, reason: 'a missing notAfter is not null');
      expect(parseEndorsement({...good, 'notAfter': null}), isNotNull);
      expect(parseEndorsement({...good, 'rootId': null}), isNotNull);
      expect(parseEndorsement(null), isNull);
      expect(parseEndorsement([good]), isNull);
      expect(parseEndorsement('{}'), isNull);
    });

    test('a revocation needs sorted unique kids and sequence >= 1', () {
      final rev = (docOf('revokes-k1-k2-seq3', revocations) as Map).cast<String, Object?>();
      final entries = (rev['revoked'] as List).cast<Object?>();
      expect(parseRevocation(rev), isNotNull);
      expect(parseRevocation({...rev, 'revoked': entries.reversed.toList()}), isNull);
      expect(parseRevocation({...rev, 'revoked': 'k1'}), isNull);
      expect(parseRevocation({...rev, 'revoked': List.filled(1025, {'kid': 'k', 'revokedAt': 1})}), isNull);
      expect(parseRevocation({...rev, 'sequence': 0}), isNull);
    });

    test('more than 64 endorsements: only the first 64 are looked at', () async {
      final roots = rootsOf(['primary']);
      final valid = docOf('valid-primary', endorsements);
      final junk = List<Object?>.filled(64, null);
      expect(await endorsedKeys([...junk, valid], roots), isEmpty);
      expect(await endorsedKeys([...junk.take(63), valid], roots), hasLength(1));
    });
  });

  group('revocation state', () {
    Revocation mk(int sequence, List<String> kids) => Revocation(sequence: sequence, issuedAt: 1, revoked: [for (final k in kids) RevokedEntry(k, 1)], rootId: null, signature: '');
    test('an older sequence changes nothing; an equal or newer one is taken and kids are never un-revoked in a session', () {
      final s1 = applyRevocation(null, mk(5, ['a', 'b']), {'d': 5});
      final stale = applyRevocation(s1, mk(2, ['a']), {'d': 2});
      expect(identical(stale, s1), isTrue);
      final equal = applyRevocation(s1, mk(5, ['c']), {'d': '5b'});
      expect(equal.sequence, 5);
      expect(equal.kids.toList()..sort(), ['a', 'b', 'c']);
      final newer = applyRevocation(equal, mk(7, []), {'d': 7});
      expect(newer.sequence, 7);
      expect(newer.kids.toList()..sort(), ['a', 'b', 'c']);
      expect(newer.doc, {'d': 7});
    });
  });
}
