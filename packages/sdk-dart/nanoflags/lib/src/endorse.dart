/// Key endorsements and revocations (SDK bug 4). Specification: `docs/design/key-endorsement.md` in the NanoFlags
/// monorepo; reference implementation: `packages/sdk/src/endorse.ts`. Semantics match it exactly.
///
/// An offline ROOT key signs a statement "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these
/// kids are revoked" (revocation, with a sequence number). The SDK trusts a key it learned from `GET /v1/keys` only through
/// such a statement. Only PUBLIC keys are handled here.
///
///     endorsement message = "nanoflags-key-endorsement-v1\n<kid>\n<publicKey>\n<purpose>\n<notBefore>\n<notAfter | ->"
///     revocation message  = "nanoflags-key-revocation-v1\n<sequence>\n<issuedAt>\n<count>\n<kid> <revokedAt>\n…"  (no trailing newline)
///
/// Internal to the package (not exported); the tests import it directly.
library;

import 'dart:convert';

import 'package:cryptography/cryptography.dart';

import 'verify.dart';

const String endorsementContext = 'nanoflags-key-endorsement-v1';
const String revocationContext = 'nanoflags-key-revocation-v1';

/// Clock skew allowed at both ends of a validity window, in seconds.
const int clockSkewSeconds = 300;
const String bundleSigningPurpose = 'bundle-signing';
const int maxEndorsements = 64;
const int maxRevoked = 1024;

/// 2^53 - 1: the largest integer a JavaScript number holds exactly (the specification's range for integers).
const int _maxSafeInteger = 9007199254740991;

final RegExp _kid = RegExp(r'^[A-Za-z0-9._-]{1,64}$');
final RegExp _b64Key = RegExp(r'^[A-Za-z0-9_-]{43}$');
final RegExp _b64Sig = RegExp(r'^[A-Za-z0-9_-]{86}$');

final class Endorsement {
  const Endorsement({required this.kid, required this.publicKey, required this.purpose, required this.notBefore, required this.notAfter, required this.rootId, required this.signature});
  final String kid;
  final String publicKey;
  final String purpose;
  final int notBefore;
  final int? notAfter;
  final String? rootId;
  final String signature;
}

final class RevokedEntry {
  const RevokedEntry(this.kid, this.revokedAt);
  final String kid;
  final int revokedAt;
}

final class Revocation {
  const Revocation({required this.sequence, required this.issuedAt, required this.revoked, required this.rootId, required this.signature});
  final int sequence;
  final int issuedAt;
  final List<RevokedEntry> revoked;
  final String? rootId;
  final String signature;
}

/// A validity window (unix seconds); [notAfter] null = open ended.
final class Window {
  const Window(this.notBefore, this.notAfter);
  final int notBefore;
  final int? notAfter;
}

/// A JSON number that is an integer in `0 … 2^53-1` (JSON `5.0` counts, like `Number.isSafeInteger` in JavaScript).
int? _uint(Object? v) {
  if (v is! num || !v.isFinite || v != v.truncateToDouble() || v < 0 || v > _maxSafeInteger) return null;
  return v.toInt();
}

/// null = no hint; the string = a valid hint; `false`-like failure is signalled by [_badRootId].
const Object _badRootId = Object();

Object? _parseRootId(Map<dynamic, dynamic> doc) {
  final v = doc['rootId'];
  if (v == null) return null;
  return v is String && _kid.hasMatch(v) ? v : _badRootId;
}

/// Strict form check of an endorsement document; null when it is not a valid v1 endorsement. The signature is NOT checked.
Endorsement? parseEndorsement(Object? doc) {
  if (doc is! Map || doc['v'] != 1 || doc['type'] != 'key-endorsement') return null;
  final kid = doc['kid'], publicKey = doc['publicKey'], purpose = doc['purpose'], signature = doc['signature'];
  final rootId = _parseRootId(doc);
  if (kid is! String || !_kid.hasMatch(kid)) return null;
  if (publicKey is! String || !_b64Key.hasMatch(publicKey)) return null;
  if (purpose != bundleSigningPurpose) return null;
  final notBefore = _uint(doc['notBefore']);
  if (notBefore == null) return null;
  int? notAfter;
  if (doc.containsKey('notAfter') && doc['notAfter'] == null) {
    notAfter = null;
  } else {
    notAfter = _uint(doc['notAfter']);
    if (notAfter == null || notAfter < notBefore) return null;
  }
  if (signature is! String || !_b64Sig.hasMatch(signature)) return null;
  if (identical(rootId, _badRootId)) return null;
  return Endorsement(kid: kid, publicKey: publicKey, purpose: bundleSigningPurpose, notBefore: notBefore, notAfter: notAfter, rootId: rootId as String?, signature: signature);
}

/// Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked.
Revocation? parseRevocation(Object? doc) {
  if (doc is! Map || doc['v'] != 1 || doc['type'] != 'key-revocation') return null;
  final sequence = _uint(doc['sequence']), issuedAt = _uint(doc['issuedAt']);
  final revoked = doc['revoked'], signature = doc['signature'];
  final rootId = _parseRootId(doc);
  if (sequence == null || sequence < 1 || issuedAt == null) return null;
  if (revoked is! List || revoked.length > maxRevoked) return null;
  if (signature is! String || !_b64Sig.hasMatch(signature) || identical(rootId, _badRootId)) return null;
  final out = <RevokedEntry>[];
  for (final e in revoked) {
    if (e is! Map) return null;
    final kid = e['kid'];
    final revokedAt = _uint(e['revokedAt']);
    if (kid is! String || !_kid.hasMatch(kid) || revokedAt == null) return null;
    if (out.isNotEmpty && out.last.kid.compareTo(kid) >= 0) return null; // sorted ascending, no duplicates
    out.add(RevokedEntry(kid, revokedAt));
  }
  return Revocation(sequence: sequence, issuedAt: issuedAt, revoked: out, rootId: rootId as String?, signature: signature);
}

String endorsementMessage(Endorsement e) =>
    [endorsementContext, e.kid, e.publicKey, e.purpose, '${e.notBefore}', e.notAfter == null ? '-' : '${e.notAfter}'].join('\n');

String revocationMessage(Revocation r) =>
    [revocationContext, '${r.sequence}', '${r.issuedAt}', '${r.revoked.length}', ...r.revoked.map((e) => '${e.kid} ${e.revokedAt}')].join('\n');

/// Imports the embedded / configured root public keys (`{id, x}`). Malformed entries are skipped (an unusable root can never verify).
List<ImportedKey> importRoots(Iterable<Object?> roots) {
  final jwks = <Map<String, Object?>>[];
  for (final r in roots) {
    if (r is! Map) continue;
    final id = r['id'], x = r['x'];
    if (id is! String || x is! String || !_b64Key.hasMatch(x)) continue;
    jwks.add({'kty': 'OKP', 'crv': 'Ed25519', 'x': x, 'kid': id});
  }
  return importPublicKeys(jwks);
}

final Ed25519 _ed25519 = Ed25519();

/// True when one of [roots] (the hinted root first) verifies [signature] over [message]. Never throws.
Future<bool> _signedByRoot(List<ImportedKey> roots, String? rootId, String signature, String message) async {
  List<int> sig;
  try {
    sig = base64UrlDecodeStrict(signature);
  } on FormatException {
    return false;
  }
  if (sig.length != 64) return false;
  final data = utf8.encode(message);
  final ordered = rootId == null ? roots : [...roots.where((r) => r.kid == rootId), ...roots.where((r) => r.kid != rootId)];
  for (final r in ordered) {
    try {
      if (await _ed25519.verify(data, signature: Signature(sig, publicKey: r.key))) return true;
    } catch (_) {
      // try the next root
    }
  }
  return false;
}

/// The endorsement when it is well-formed and signed by one of [roots]; the validity window is checked separately.
Future<Endorsement?> verifyEndorsement(Object? doc, List<ImportedKey> roots) async {
  final e = parseEndorsement(doc);
  if (e == null || roots.isEmpty) return null;
  return await _signedByRoot(roots, e.rootId, e.signature, endorsementMessage(e)) ? e : null;
}

/// The revocation when it is well-formed and signed by one of [roots].
Future<Revocation?> verifyRevocation(Object? doc, List<ImportedKey> roots) async {
  final r = parseRevocation(doc);
  if (r == null || roots.isEmpty) return null;
  return await _signedByRoot(roots, r.rootId, r.signature, revocationMessage(r)) ? r : null;
}

/// True when [now] (unix seconds) is inside the window, allowing [clockSkewSeconds] at both ends.
bool inWindow(Window w, int now) => now >= w.notBefore - clockSkewSeconds && (w.notAfter == null || now <= w.notAfter! + clockSkewSeconds);

/// A key trusted through endorsements: usable at `now` when one of its [windows] contains it.
final class EndorsedKey {
  const EndorsedKey(this.key, this.kid, this.publicKey, this.windows);
  final ImportedKey key;
  final String kid;
  final String publicKey;
  final List<Window> windows;
}

/// The keys that verified endorsements vouch for. A kid named with two different public keys is conflicted and dropped
/// (fail closed). Windows are kept so that validity is evaluated again at every use.
Future<List<EndorsedKey>> endorsedKeys(List<Object?> docs, List<ImportedKey> roots) async {
  final byKid = <String, ({String publicKey, List<Window> windows})?>{}; // null value = conflicted
  for (final doc in docs.take(maxEndorsements)) {
    final e = await verifyEndorsement(doc, roots);
    if (e == null) continue;
    if (byKid.containsKey(e.kid)) {
      final have = byKid[e.kid];
      if (have == null) continue;
      if (have.publicKey != e.publicKey) {
        byKid[e.kid] = null;
      } else {
        have.windows.add(Window(e.notBefore, e.notAfter));
      }
    } else {
      byKid[e.kid] = (publicKey: e.publicKey, windows: [Window(e.notBefore, e.notAfter)]);
    }
  }
  final out = <EndorsedKey>[];
  for (final entry in byKid.entries) {
    final v = entry.value;
    if (v == null) continue;
    final imported = importPublicKeys([
      {'kty': 'OKP', 'crv': 'Ed25519', 'x': v.publicKey, 'kid': entry.key}
    ]);
    if (imported.length == 1) out.add(EndorsedKey(imported.single, entry.key, v.publicKey, v.windows));
  }
  return out;
}

/// What the SDK knows about revocations: the highest verified sequence, the revoked kids, and the statement to persist.
final class RevocationState {
  const RevocationState(this.sequence, this.kids, this.doc);
  final int sequence;
  final Set<String> kids;
  final Map<String, Object?> doc;
}

/// The state after seeing [r], or [held] unchanged when [r] is older than what was already seen (replay of a shorter list).
/// An equal or higher sequence is taken; the kids of earlier statements stay revoked within the session (a kid is never un-revoked).
RevocationState applyRevocation(RevocationState? held, Revocation r, Map<String, Object?> doc) {
  if (held != null && r.sequence < held.sequence) return held;
  final kids = <String>{...?held?.kids, for (final e in r.revoked) e.kid};
  return RevocationState(r.sequence, kids, doc);
}

/// The statement as it is persisted: only the members that are signed, plus the root hint.
Map<String, Object?> revocationDoc(Revocation r) => {
      'v': 1,
      'type': 'key-revocation',
      'sequence': r.sequence,
      'issuedAt': r.issuedAt,
      'revoked': [for (final e in r.revoked) {'kid': e.kid, 'revokedAt': e.revokedAt}],
      if (r.rootId != null && r.rootId!.isNotEmpty) 'rootId': r.rootId,
      'signature': r.signature,
    };
