using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using NanoFlags.Engine;

namespace NanoFlags
{
    /// <summary>The effective verification settings and the key cache.</summary>
    internal sealed class Verifier
    {
        private static readonly TimeSpan RefetchInterval = TimeSpan.FromMinutes(1);

        /// <summary>With endorsement checking on, <c>/v1/keys</c> is reloaded in the background this often while a fetched key is in use (to learn revocations).</summary>
        private static readonly TimeSpan RevalidateInterval = TimeSpan.FromHours(1);

        private readonly NanoFlagsClient _c;
        private readonly List<Signatures.Key> _base;
        private readonly bool _refetch;
        private readonly SemaphoreSlim _lock = new SemaphoreSlim(1, 1);
        private List<Signatures.Key> _fetched = new List<Signatures.Key>();
        private DateTime? _fetchedAt;
        private DateTime _revalidateAt = DateTime.MinValue;
        private bool _revalidating;

        // Endorsement checking (SDK bug 4, docs/design/key-endorsement.md): with at least one root, a key learned from
        // /v1/keys is trusted only through a root-signed endorsement. No roots = the earlier behaviour (fetched keys are trusted).
        private bool _endorsing;
        private List<Signatures.Key> _roots = new List<Signatures.Key>();
        private readonly Func<DateTime> _clock;
        private readonly object _revLock = new object();
        private Endorsements.RevocationState? _revocation;

        private Verifier(NanoFlagsClient c, List<Signatures.Key> keys, bool require, bool refetch)
        {
            _c = c;
            _clock = c.Cfg.Clock ?? (() => DateTime.UtcNow);
            _base = keys;
            Require = require;
            _refetch = refetch;
        }

        internal bool Require { get; }

        internal bool Endorsing => _endorsing;

        /// <summary>The roots of <see cref="VerifyOptions.EndorsementRoots"/> when set (an empty list switches the check off), else those embedded in this SDK on the official edge, else none.</summary>
        private Verifier WithRoots(IEnumerable<RootKey>? configured, bool official)
        {
            var roots = (configured ?? (official ? NanoFlagsOptions.RootPublicKeys : Array.Empty<RootKey>())).ToList();
            _endorsing = roots.Count > 0;
            _roots = Endorsements.ImportRoots(roots);
            return this;
        }

        /// <summary>Null when verification is off.</summary>
        internal static Verifier? Create(NanoFlagsClient c, List<NanoFlagsException> errors)
        {
            var cfg = c.Cfg;
            bool official = cfg.BaseUrl == NanoFlagsOptions.OfficialEdgeUrl;
            if (cfg.DisableVerification) return null;
            var o = cfg.Verify;
            if (o == null)
            {
                if (!official) return null;
                return new Verifier(c, Signatures.ImportKeys(NanoFlagsOptions.OfficialSigningKeys), true, true).WithRoots(null, true);
            }
            bool require = o.Require ?? official;
            if (o.PublicKeys != null && o.PublicKeys.Count > 0)
            {
                if (o.PublicKeys.Any(k => k == null || !k.IsPublicEd25519))
                {
                    errors.Add(new NanoFlagsException(ErrorCode.Config,
                        "VerifyOptions.PublicKeys must contain public Ed25519 JWKs only; other entries (including private keys) were ignored."));
                }
                return new Verifier(c, Signatures.ImportKeys(o.PublicKeys), require, o.FetchKeys).WithRoots(o.EndorsementRoots, official);
            }
            if (o.FetchKeys || !official) return new Verifier(c, new List<Signatures.Key>(), require, true).WithRoots(o.EndorsementRoots, official);
            return new Verifier(c, Signatures.ImportKeys(NanoFlagsOptions.OfficialSigningKeys), require, true).WithRoots(o.EndorsementRoots, official);
        }

        private long NowSeconds()
        {
            var t = _clock().ToUniversalTime();
            return (long)Math.Floor((t - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds);
        }

        /// <summary>
        /// A fetched key is usable when it is not endorsement-checked (checking off), or an endorsement window holds now and its
        /// kid is not revoked. Evaluated at every use, not only when fetched.
        /// </summary>
        private bool Usable(Signatures.Key k)
        {
            if (!_endorsing) return true;
            if (k.Windows == null) return false;
            lock (_revLock)
            {
                if (k.Kid != null && _revocation != null && _revocation.Kids.Contains(k.Kid)) return false;
            }
            var now = NowSeconds();
            return k.Windows.Any(w => Endorsements.InWindow(w, now));
        }

        private List<Signatures.Key> All() => _base.Concat(_fetched.Where(Usable)).ToList();

        /// <summary>The newest verified revocation statement, to persist next to the bundle (null: none held or checking off).</summary>
        internal JsonValue.Obj? RevocationDocument()
        {
            if (!_endorsing) return null;
            lock (_revLock) return _revocation?.Doc;
        }

        internal bool IsRevoked(string kid)
        {
            lock (_revLock) return _revocation != null && _revocation.Kids.Contains(kid);
        }

        /// <summary>
        /// Takes a revocation statement into account when a root signed it and it is not older than the one already held.
        /// True when the held statement changed.
        /// </summary>
        internal bool NoteRevocation(JsonValue doc)
        {
            if (doc.IsUndefined || doc.IsNull) return false;
            var r = Endorsements.VerifyRevocation(doc, _roots);
            if (r == null) return false; // unsigned, malformed, or signed by no embedded root
            lock (_revLock)
            {
                if (_revocation != null && r.Sequence < _revocation.Sequence) return false; // a replay of an older list
                _revocation = Endorsements.Apply(_revocation, r, Endorsements.RevocationDoc(r));
                return true;
            }
        }

        /// <summary>
        /// The keys to verify a signature by <paramref name="kid"/> with. With refetch, a key id that none of the known
        /// keys has (a rotation) loads <c>/v1/keys</c> once, again at most once a minute.
        /// </summary>
        internal async Task<IReadOnlyList<Signatures.Key>> KeysForAsync(string? kid, CancellationToken ct)
        {
            if (!_refetch) return _base;
            await _lock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                var known = All();
                if (_endorsing && _fetched.Count > 0 && !_revalidating && _fetchedAt != null && _clock() - _fetchedAt.Value > RevalidateInterval
                    && _clock() - _revalidateAt > RefetchInterval)
                {
                    // Learn newer revocations without making this verification wait for the network; a failure is retried after a minute.
                    _revalidateAt = _clock();
                    _revalidating = true;
                    _ = Task.Run(RevalidateAsync);
                }
                if (known.Count > 0 && (kid == null || known.Any(k => k.Kid == kid))) return known;
                if (_fetchedAt != null && _clock() - _fetchedAt.Value < RefetchInterval) return known;
                try
                {
                    _fetched = await FetchAsync(ct).ConfigureAwait(false);
                    _fetchedAt = _clock();
                    return All();
                }
                catch (NanoFlagsException)
                {
                    // Without any key the bundle cannot be checked. With the embedded keys the failed reload counts as this
                    // minute's reload, so a bad key id cannot make every poll ask for keys.
                    if (_base.Count == 0) throw;
                    _fetchedAt = _clock();
                    return known;
                }
            }
            finally
            {
                _lock.Release();
            }
        }

        /// <summary>Reloads <c>/v1/keys</c> in the background (endorsement checking only) to learn revocations.</summary>
        private async Task RevalidateAsync()
        {
            List<Signatures.Key>? keys = null;
            try
            {
                keys = await FetchAsync(_c.Cts.Token).ConfigureAwait(false);
            }
            catch (Exception)
            {
                // retried after a minute
            }
            await _lock.WaitAsync().ConfigureAwait(false);
            try
            {
                _revalidating = false;
                if (keys != null)
                {
                    _fetched = keys;
                    _fetchedAt = _clock();
                }
            }
            finally
            {
                _lock.Release();
            }
        }

        private async Task<List<Signatures.Key>> FetchAsync(CancellationToken ct)
        {
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(_c.Cfg.RequestTimeout);
            // Public endpoint: the SDK key is deliberately not sent.
            using var req = new HttpRequestMessage(HttpMethod.Get, _c.Cfg.BaseUrl + "/v1/keys");
            req.Headers.TryAddWithoutValidation("User-Agent", NanoFlagsClient.UserAgent);
            try
            {
                using var res = await _c.Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token).ConfigureAwait(false);
                if ((int)res.StatusCode != 200) throw new NanoFlagsException(ErrorCode.Http, $"signing keys request failed with HTTP {(int)res.StatusCode}", (int)res.StatusCode);
                var body = await NanoFlagsClient.ReadLimitedAsync(res, 1 << 20, cts.Token).ConfigureAwait(false)
                    ?? throw new NanoFlagsException(ErrorCode.Signature, "the signing keys response is too large");
                var doc = JsonValue.Parse(body);
                if (_endorsing)
                {
                    // Nothing in `keys` is trusted on its own: only (kid, public key) pairs a root has endorsed, and only until revoked.
                    if (NoteRevocation(doc.Field("revocation"))) await _c.PersistCurrentAsync().ConfigureAwait(false);
                    var docs = doc.Field("endorsements") is JsonValue.Arr list ? list.Items : (IReadOnlyList<JsonValue>)Array.Empty<JsonValue>();
                    var trusted = Endorsements.EndorsedKeys(docs, _roots);
                    if (trusted.Count == 0) throw new NanoFlagsException(ErrorCode.Signature, "the edge returned no endorsed signing keys");
                    return trusted;
                }
                var jwks = doc.Field("keys") is JsonValue.Arr a ? a.Items.Select(Jwk.FromJson).ToList() : new List<Jwk?>();
                var keys = Signatures.ImportKeys(jwks);
                if (keys.Count == 0) throw new NanoFlagsException(ErrorCode.Signature, "the edge returned no usable signing keys");
                return keys;
            }
            catch (InvalidJsonException e)
            {
                throw new NanoFlagsException(ErrorCode.Signature, "invalid signing keys response: " + e.Message);
            }
            catch (Exception e) when (!(e is NanoFlagsException) && !ct.IsCancellationRequested)
            {
                throw new NanoFlagsException(ErrorCode.Network, e.Message, 0, e);
            }
        }
    }
}
