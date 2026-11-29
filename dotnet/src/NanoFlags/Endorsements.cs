using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using NanoFlags.Engine;

namespace NanoFlags
{
    /// <summary>
    /// An offline ROOT public key (Ed25519) that vouches for bundle-signing keys (key endorsement, SDK bug 4; design:
    /// docs/design/key-endorsement.md in the NanoFlags repository).
    /// </summary>
    public sealed class RootKey
    {
        /// <summary>Creates a root key.</summary>
        /// <param name="id">A hint such as <c>primary</c> or <c>backup</c>; never trusted on its own.</param>
        /// <param name="x">The raw Ed25519 public key, base64url without padding (43 characters): the <c>x</c> member of the public JWK. Never a private key.</param>
        public RootKey(string id, string x)
        {
            Id = id;
            X = x;
        }

        /// <summary>The root's id (a hint).</summary>
        public string Id { get; }

        /// <summary>The public key, base64url without padding.</summary>
        public string X { get; }
    }

    /// <summary>
    /// Key endorsements and revocations (SDK bug 4). Specification: docs/design/key-endorsement.md.
    /// An offline ROOT key signs "kid K is public key P, for bundle signing, valid A..B" (endorsement) or "these kids are
    /// revoked" (revocation, with a sequence number). A key learned from <c>GET /v1/keys</c> is trusted only through such a
    /// statement. Only public keys are handled here.
    /// <code>
    /// endorsement message = "nanoflags-key-endorsement-v1\n&lt;kid&gt;\n&lt;publicKey&gt;\n&lt;purpose&gt;\n&lt;notBefore&gt;\n&lt;notAfter | -&gt;"
    /// revocation message  = "nanoflags-key-revocation-v1\n&lt;sequence&gt;\n&lt;issuedAt&gt;\n&lt;count&gt;\n&lt;kid&gt; &lt;revokedAt&gt;\n…"  (no trailing newline)
    /// </code>
    /// </summary>
    internal static class Endorsements
    {
        internal const string EndorsementContext = "nanoflags-key-endorsement-v1";
        internal const string RevocationContext = "nanoflags-key-revocation-v1";
        /// <summary>Clock skew allowed at both ends of a validity window, in seconds.</summary>
        internal const long ClockSkewSeconds = 300;
        internal const string BundleSigning = "bundle-signing";
        internal const int MaxEndorsements = 64;
        internal const int MaxRevoked = 1024;
        private const double MaxSafeInteger = 9007199254740991d;

        internal sealed class Endorsement
        {
            internal Endorsement(string kid, string publicKey, long notBefore, long? notAfter, string? rootId, string signature)
            {
                Kid = kid;
                PublicKey = publicKey;
                NotBefore = notBefore;
                NotAfter = notAfter;
                RootId = rootId;
                Signature = signature;
            }

            internal string Kid { get; }
            internal string PublicKey { get; }
            internal long NotBefore { get; }
            internal long? NotAfter { get; }
            internal string? RootId { get; }
            internal string Signature { get; }
        }

        internal sealed class Revocation
        {
            internal Revocation(long sequence, long issuedAt, List<KeyValuePair<string, long>> revoked, string? rootId, string signature)
            {
                Sequence = sequence;
                IssuedAt = issuedAt;
                Revoked = revoked;
                RootId = rootId;
                Signature = signature;
            }

            internal long Sequence { get; }
            internal long IssuedAt { get; }
            internal List<KeyValuePair<string, long>> Revoked { get; }
            internal string? RootId { get; }
            internal string Signature { get; }
        }

        /// <summary>The validity window of an endorsement (unix seconds).</summary>
        internal readonly struct Window
        {
            internal Window(long notBefore, long? notAfter)
            {
                NotBefore = notBefore;
                NotAfter = notAfter;
            }

            internal long NotBefore { get; }
            internal long? NotAfter { get; }
        }

        private static bool IsKid(string s)
        {
            if (s.Length < 1 || s.Length > 64) return false;
            foreach (var c in s)
            {
                if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-')) return false;
            }
            return true;
        }

        private static bool IsB64(string s, int n)
        {
            if (s.Length != n) return false;
            foreach (var c in s)
            {
                if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-')) return false;
            }
            return true;
        }

        /// <summary>A JSON number that is an integer in 0 … 2^53-1.</summary>
        private static bool IsUint(JsonValue v, out long value)
        {
            value = 0;
            if (!(v is JsonValue.Num n)) return false;
            var d = n.Value;
            if (double.IsNaN(d) || double.IsInfinity(d) || d != Math.Floor(d) || d < 0 || d > MaxSafeInteger) return false;
            value = (long)d;
            return true;
        }

        /// <summary>The optional, unsigned root hint: absent or null = none; ok=false when present but invalid.</summary>
        private static bool RootId(JsonValue v, out string? id)
        {
            id = null;
            if (v.IsUndefined || v.IsNull) return true;
            if (v is JsonValue.Str s && IsKid(s.Value))
            {
                id = s.Value;
                return true;
            }
            return false;
        }

        /// <summary>Strict form check of an endorsement document; null when it is not a valid v1 endorsement. The signature is NOT checked.</summary>
        internal static Endorsement? ParseEndorsement(JsonValue doc)
        {
            if (!(doc is JsonValue.Obj)) return null;
            if (!(doc.Field("v") is JsonValue.Num v) || v.Value != 1) return null;
            if (!(doc.Field("type") is JsonValue.Str type) || type.Value != "key-endorsement") return null;
            if (!(doc.Field("kid") is JsonValue.Str kid) || !IsKid(kid.Value)) return null;
            if (!(doc.Field("publicKey") is JsonValue.Str pub) || !IsB64(pub.Value, 43)) return null;
            if (!(doc.Field("purpose") is JsonValue.Str purpose) || purpose.Value != BundleSigning) return null;
            if (!IsUint(doc.Field("notBefore"), out var notBefore)) return null;
            long? notAfter = null;
            var na = doc.Field("notAfter"); // a MISSING notAfter is not null: it is invalid
            if (!na.IsNull)
            {
                if (!IsUint(na, out var naValue) || naValue < notBefore) return null;
                notAfter = naValue;
            }
            if (!(doc.Field("signature") is JsonValue.Str sig) || !IsB64(sig.Value, 86)) return null;
            if (!RootId(doc.Field("rootId"), out var rootId)) return null;
            return new Endorsement(kid.Value, pub.Value, notBefore, notAfter, rootId, sig.Value);
        }

        /// <summary>Strict form check of a revocation document (entries sorted by kid, unique); the signature is NOT checked.</summary>
        internal static Revocation? ParseRevocation(JsonValue doc)
        {
            if (!(doc is JsonValue.Obj)) return null;
            if (!(doc.Field("v") is JsonValue.Num v) || v.Value != 1) return null;
            if (!(doc.Field("type") is JsonValue.Str type) || type.Value != "key-revocation") return null;
            if (!IsUint(doc.Field("sequence"), out var sequence) || sequence < 1 || !IsUint(doc.Field("issuedAt"), out var issuedAt)) return null;
            if (!(doc.Field("revoked") is JsonValue.Arr list) || list.Items.Count > MaxRevoked) return null;
            if (!(doc.Field("signature") is JsonValue.Str sig) || !IsB64(sig.Value, 86)) return null;
            if (!RootId(doc.Field("rootId"), out var rootId)) return null;
            var revoked = new List<KeyValuePair<string, long>>();
            foreach (var item in list.Items)
            {
                if (!(item is JsonValue.Obj) || !(item.Field("kid") is JsonValue.Str kid) || !IsKid(kid.Value) || !IsUint(item.Field("revokedAt"), out var at)) return null;
                // Sorted ascending (byte order), no duplicates.
                if (revoked.Count > 0 && string.CompareOrdinal(revoked[revoked.Count - 1].Key, kid.Value) >= 0) return null;
                revoked.Add(new KeyValuePair<string, long>(kid.Value, at));
            }
            return new Revocation(sequence, issuedAt, revoked, rootId, sig.Value);
        }

        private static string N(long n) => n.ToString(CultureInfo.InvariantCulture);

        internal static string EndorsementMessage(Endorsement e) =>
            string.Join("\n", EndorsementContext, e.Kid, e.PublicKey, BundleSigning, N(e.NotBefore), e.NotAfter.HasValue ? N(e.NotAfter.Value) : "-");

        internal static string RevocationMessage(Revocation r)
        {
            var lines = new List<string> { RevocationContext, N(r.Sequence), N(r.IssuedAt), N(r.Revoked.Count) };
            lines.AddRange(r.Revoked.Select(e => e.Key + " " + N(e.Value)));
            return string.Join("\n", lines);
        }

        /// <summary>Imports the embedded / configured root public keys, keyed by their id. Malformed entries are skipped (an unusable root can never verify).</summary>
        internal static List<Signatures.Key> ImportRoots(IEnumerable<RootKey?> roots)
        {
            var output = new List<Signatures.Key>();
            foreach (var r in roots)
            {
                if (r == null || r.Id == null || r.X == null || !IsB64(r.X, 43)) continue;
                var raw = Signatures.Base64UrlDecode(r.X);
                if (raw == null || raw.Length != 32) continue;
                output.Add(new Signatures.Key(r.Id, raw));
            }
            return output;
        }

        /// <summary>True when one of <paramref name="roots"/> (the hinted root first) verifies <paramref name="signature"/> over <paramref name="message"/>.</summary>
        private static bool SignedByRoot(IReadOnlyList<Signatures.Key> roots, string? rootId, string signature, string message)
        {
            var sig = Signatures.Base64UrlDecode(signature);
            if (sig == null || sig.Length != 64) return false;
            var data = Encoding.UTF8.GetBytes(message);
            IEnumerable<Signatures.Key> ordered = rootId == null ? roots : roots.Where(r => r.Kid == rootId).Concat(roots.Where(r => r.Kid != rootId));
            foreach (var r in ordered)
            {
                if (Ed25519.Verify(r.Raw, data, sig)) return true;
            }
            return false;
        }

        /// <summary>The endorsement when it is well-formed and signed by one of the roots; the validity window is checked separately.</summary>
        internal static Endorsement? VerifyEndorsement(JsonValue doc, IReadOnlyList<Signatures.Key> roots)
        {
            var e = ParseEndorsement(doc);
            if (e == null || roots.Count == 0) return null;
            return SignedByRoot(roots, e.RootId, e.Signature, EndorsementMessage(e)) ? e : null;
        }

        /// <summary>The revocation when it is well-formed and signed by one of the roots.</summary>
        internal static Revocation? VerifyRevocation(JsonValue doc, IReadOnlyList<Signatures.Key> roots)
        {
            var r = ParseRevocation(doc);
            if (r == null || roots.Count == 0) return null;
            return SignedByRoot(roots, r.RootId, r.Signature, RevocationMessage(r)) ? r : null;
        }

        /// <summary>True when <paramref name="now"/> (unix seconds) is inside the window, allowing <see cref="ClockSkewSeconds"/> at both ends.</summary>
        internal static bool InWindow(Window w, long now) =>
            now >= w.NotBefore - ClockSkewSeconds && (!w.NotAfter.HasValue || now <= w.NotAfter.Value + ClockSkewSeconds);

        /// <summary>
        /// The keys that verified endorsements vouch for (the first <see cref="MaxEndorsements"/> documents only). A kid named with
        /// two different public keys is conflicted and dropped (fail closed). The windows are kept so that validity is evaluated
        /// again at every use.
        /// </summary>
        internal static List<Signatures.Key> EndorsedKeys(IReadOnlyList<JsonValue> docs, IReadOnlyList<Signatures.Key> roots)
        {
            var order = new List<string>();
            var byKid = new Dictionary<string, (string PublicKey, List<Window> Windows, bool Conflict)>(StringComparer.Ordinal);
            foreach (var doc in docs.Take(MaxEndorsements))
            {
                var e = VerifyEndorsement(doc, roots);
                if (e == null) continue;
                var w = new Window(e.NotBefore, e.NotAfter);
                if (!byKid.TryGetValue(e.Kid, out var have))
                {
                    byKid[e.Kid] = (e.PublicKey, new List<Window> { w }, false);
                    order.Add(e.Kid);
                }
                else if (have.Conflict)
                {
                    continue;
                }
                else if (have.PublicKey != e.PublicKey)
                {
                    byKid[e.Kid] = (have.PublicKey, have.Windows, true);
                }
                else
                {
                    have.Windows.Add(w);
                }
            }
            var output = new List<Signatures.Key>();
            foreach (var kid in order)
            {
                var v = byKid[kid];
                if (v.Conflict) continue;
                var raw = Signatures.Base64UrlDecode(v.PublicKey);
                if (raw == null || raw.Length != 32) continue; // not a usable Ed25519 key
                output.Add(new Signatures.Key(kid, raw, v.Windows));
            }
            return output;
        }

        /// <summary>What the SDK knows about revocations: the highest verified sequence, the revoked kids, and the statement to persist.</summary>
        internal sealed class RevocationState
        {
            internal RevocationState(long sequence, HashSet<string> kids, JsonValue.Obj doc)
            {
                Sequence = sequence;
                Kids = kids;
                Doc = doc;
            }

            internal long Sequence { get; }
            internal HashSet<string> Kids { get; }
            internal JsonValue.Obj Doc { get; }
        }

        /// <summary>
        /// The state after seeing <paramref name="r"/>, or <paramref name="held"/> unchanged when <paramref name="r"/> is older than what was
        /// already seen (replay of a shorter list). An equal or higher sequence is taken; the kids of earlier statements stay revoked
        /// within the session (a kid is never un-revoked).
        /// </summary>
        internal static RevocationState Apply(RevocationState? held, Revocation r, JsonValue.Obj doc)
        {
            if (held != null && r.Sequence < held.Sequence) return held;
            var kids = new HashSet<string>(held?.Kids ?? Enumerable.Empty<string>(), StringComparer.Ordinal);
            foreach (var e in r.Revoked) kids.Add(e.Key);
            return new RevocationState(r.Sequence, kids, doc);
        }

        /// <summary>The statement as it is persisted: only the members that are signed, plus the root hint.</summary>
        internal static JsonValue.Obj RevocationDoc(Revocation r)
        {
            var b = new JsonValue.Obj.Builder()
                .Put("v", new JsonValue.Num(1)).Put("type", new JsonValue.Str("key-revocation"))
                .Put("sequence", new JsonValue.Num(r.Sequence)).Put("issuedAt", new JsonValue.Num(r.IssuedAt))
                .Put("revoked", new JsonValue.Arr(r.Revoked.Select(e => (JsonValue)new JsonValue.Obj.Builder()
                    .Put("kid", new JsonValue.Str(e.Key)).Put("revokedAt", new JsonValue.Num(e.Value)).Build())));
            if (r.RootId != null) b.Put("rootId", new JsonValue.Str(r.RootId));
            return b.Put("signature", new JsonValue.Str(r.Signature)).Build();
        }
    }
}
