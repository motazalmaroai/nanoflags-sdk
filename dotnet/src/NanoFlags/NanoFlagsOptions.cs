using System;
using System.Collections.Generic;
using System.Net.Http;
using Microsoft.Extensions.Logging;
using NanoFlags.Engine;

namespace NanoFlags
{
    /// <summary>Configuration of a <see cref="NanoFlagsClient"/>.</summary>
    public sealed class NanoFlagsOptions
    {
        /// <summary>The hosted NanoFlags edge. With this base URL (the default) every bundle is verified and unsigned bundles are refused.</summary>
        public const string OfficialEdgeUrl = "https://edge.nanoflags.io";

        /// <summary>
        /// The public halves of the production bundle-signing keys (safe to embed; the same list as every NanoFlags SDK).
        /// A bundle signed with a key id that is not listed (a rotation after this release) makes the client load
        /// <c>GET /v1/keys</c> once, at most once a minute.
        /// </summary>
        public static IReadOnlyList<Jwk> OfficialSigningKeys { get; } = new[] { Jwk.Ed25519("wQu1EsaE-yTjqpUbibGyBrajy3IiRb7LyaiqeYRxG4U", "k1") };

        /// <summary>
        /// The root public keys embedded in this SDK (key endorsement, docs/design/key-endorsement.md). The real primary and backup
        /// roots are embedded, so the endorsement check is on for the official edge (a fetched key needs a valid endorsement). The same list as the JavaScript SDK (<c>packages/sdk/src/roots.ts</c>).
        /// </summary>
        public static IReadOnlyList<RootKey> RootPublicKeys { get; } = new[]
        {
            new RootKey("primary", "2jtTNnUyjrrS52Q5vpwuGsehWMJivIm9cG0qjKlXDCU"),
            new RootKey("backup", "3bsw7jg15wNm8tSxayC0vpqPlDkB3fc6lpKp4JUsjTo"),
        };

        /// <summary>True when at least one root is embedded, that is, when the endorsement check is on by default for the official edge.</summary>
        public static bool RootKeysEmbedded => RootPublicKeys.Count > 0;

        /// <summary>
        /// <c>https://EDGE.nanoflags.io:443/</c>, a trailing dot or trailing slashes are the official edge (<see cref="OfficialEdgeUrl"/>);
        /// anything else (another host, another scheme or port, a path, user info, a query) is left as given (trailing slashes removed).
        /// </summary>
        internal static string NormalizeBaseUrl(string? raw)
        {
            var trimmed = (raw ?? "").TrimEnd('/');
            if (trimmed.IndexOfAny(new[] { '@', '?', '#' }) >= 0) return trimmed;
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var u)) return trimmed;
            bool official = u.Scheme == Uri.UriSchemeHttps && u.Port == 443 && (u.AbsolutePath == "/" || u.AbsolutePath.Length == 0)
                && string.Equals(u.Host.TrimEnd('.'), "edge.nanoflags.io", StringComparison.OrdinalIgnoreCase);
            return official ? OfficialEdgeUrl : trimmed;
        }

        /// <summary>The edge (default <see cref="OfficialEdgeUrl"/>). Signature verification is on by default only for the official edge.</summary>
        public string BaseUrl { get; set; } = OfficialEdgeUrl;

        /// <summary>Names this service in "which revision is each service running" reports (default "unknown").</summary>
        public string Service { get; set; } = "unknown";

        /// <summary>
        /// The HTTP client for every request (default: one created by the SDK, using the system proxy settings, e.g.
        /// <c>HTTPS_PROXY</c>). Its <see cref="HttpClient.Timeout"/> is not used; see <see cref="RequestTimeout"/>.
        /// </summary>
        public HttpClient? HttpClient { get; set; }

        /// <summary>The polling interval without a live socket (default 30 s; <see cref="TimeSpan.Zero"/> disables polling).</summary>
        public TimeSpan PollInterval { get; set; } = TimeSpan.FromSeconds(30);

        /// <summary>The safety-poll interval while the live socket is healthy (default 5 min).</summary>
        public TimeSpan LivePollInterval { get; set; } = TimeSpan.FromMinutes(5);

        /// <summary>The live WebSocket (default on). Without it, updates arrive over server-sent events and polling.</summary>
        public bool Live { get; set; } = true;

        /// <summary>Push updates altogether (live WebSocket and SSE; default on). Without them the client only polls.</summary>
        public bool Streaming { get; set; } = true;

        /// <summary>Starts with a bundle obtained elsewhere; used until the edge delivers something newer.</summary>
        public Bundle? Bootstrap { get; set; }

        /// <summary><see cref="Bootstrap"/> as JSON text. Invalid text is reported through <see cref="NanoFlagsClient.Error"/> and ignored.</summary>
        public string? BootstrapJson { get; set; }

        /// <summary>Persists the last good configuration (see <see cref="FileStore"/>). Default: none.</summary>
        public IStore? Store { get; set; }

        /// <summary>Signature verification. Null: on (embedded keys, signatures required) for the official edge, off elsewhere.</summary>
        public VerifyOptions? Verify { get; set; }

        /// <summary>Turns signature verification off, also on the official edge.</summary>
        public bool DisableVerification { get; set; }

        /// <summary>Telemetry (default: 10 % of evaluations, attribute names and types only).</summary>
        public EventsOptions Events { get; set; } = new EventsOptions();

        /// <summary>Timeout of each HTTP request (default 10 s).</summary>
        public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(10);

        /// <summary>Timeout of the WebSocket handshake (default 10 s).</summary>
        public TimeSpan LiveConnectTimeout { get; set; } = TimeSpan.FromSeconds(10);

        /// <summary>Logger for background activity (debug level only). Default: none.</summary>
        public ILogger? Logger { get; set; }

        /// <summary>
        /// A handler for background errors that is attached before the client starts, so it also receives the errors of
        /// the first load and the configuration errors reported while the client is created (for example an invalid
        /// <see cref="BootstrapJson"/>). A handler added afterwards to <see cref="NanoFlagsClient.Error"/> can miss them.
        /// Combine several with <c>+=</c>; they run before the handlers added to the event later. Default: none.
        /// </summary>
        public EventHandler<NanoFlagsException>? OnError { get; set; }

        internal Func<double> Random { get; set; } = DefaultRandom;

        /// <summary>The clock of the key cache and of endorsement validity (tests set it; default UTC now).</summary>
        internal Func<DateTime>? Clock { get; set; }

        private static readonly Random Rng = new Random();

        private static double DefaultRandom()
        {
            lock (Rng) return Rng.NextDouble();
        }

        internal NanoFlagsOptions Clone() => (NanoFlagsOptions)MemberwiseClone();
    }
}
