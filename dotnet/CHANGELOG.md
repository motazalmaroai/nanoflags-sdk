# Changelog

## 0.4.0 (2026-11-29)

- Key endorsement: this release embeds the NanoFlags root public keys, so signing keys fetched from `/v1/keys` are trusted only
  with a valid endorsement. The signing key in use today is built in and is unaffected.
  `NanoFlagsOptions.RootPublicKeys` lists the primary and backup roots and `NanoFlagsOptions.RootKeysEmbedded` is `true`;
  `VerifyOptions.EndorsementRoots` lets a self-hosted edge use its own roots (an empty, non-null list turns the check off).
  Keys in `VerifyOptions.PublicKeys` need no endorsement. Applies to `NanoFlags` and `NanoFlags.OpenFeature`, which share this version.

## 0.3.1 (2026-11-27)

- Verification hardening, no API change (refuses older signed revisions, reports rejected updates as stale)

## 0.3.0 — 2026-11-21

Additive, no breaking changes: the version and date operators and an error listener attached before the first
load ship together.

- New condition operators: `semver_eq`, `semver_neq`, `semver_gt`, `semver_gte`, `semver_lt`, `semver_lte` compare
  semantic versions (SemVer 2.0 precedence: `4.10.0` > `4.9.0`, `1.0.0-alpha` < `1.0.0-alpha.1` < `1.0.0-beta` <
  `1.0.0-rc.1` < `1.0.0`, build metadata ignored; leniently, a leading `v` is allowed, missing minor / patch are 0 so
  `4.10` = `4.10.0`, and leading zeros are ignored); `before` / `after` compare points in time (`YYYY-MM-DD` as
  00:00 UTC, RFC 3339 timestamps with `Z` or an offset, or Unix time: seconds below 1e12, milliseconds from 1e12).
  A value that cannot be read on either side makes the condition false; evaluation never throws.
- `gt` / `gte` / `lt` / `lte` are unchanged (numeric), so existing rules evaluate exactly as before.
- Verified against the shared conformance vectors (`packages/engine/fixtures/operators.json`, embedded in
  `parity.json`) that every NanoFlags SDK passes. No bundle-format change (`engine` stays 1).
- Earlier releases evaluate conditions with these operators as not matching (they never fail on them): upgrade before
  publishing rules that use them.
- `NanoFlagsOptions.OnError` (`EventHandler<NanoFlagsException>`) is attached before the client starts loading, so it
  also receives the errors of the first load and the configuration errors reported while the client is created (for
  example an invalid `BootstrapJson`), which a handler added afterwards to `NanoFlagsClient.Error` can miss. Combine
  several with `+=`; they run before handlers added to the event later.

## 0.2.0 — 2026-11-18

- Test sessions (`x-nanoflags-session`), as in the JS and Python SDKs: `NanoFlagsClient.SessionAsync(token, service?)` /
  `Session(...)` resolve a shared test session (`GET /v1/session`, cached until it expires; unknown tokens 15 s,
  failures 3 s; concurrent callers share one request) and return a `SessionEvaluator` that evaluates the session's
  pinned bundle with `{...session.context, ...context}` while active and behaves like the client otherwise. Sampled
  events carry `sessionId`. `NanoFlagsSession` holds the current request's session in an `AsyncLocal` (`Begin`, `Run`,
  `RunAsync`, `FlagsForAsync`, `FlagsFor`, `CurrentSession`, `Headers`); `NanoFlagsSessionHandler` propagates it on
  outgoing `HttpClient` requests. The README shows the ASP.NET Core middleware (no new dependency). New error code
  `ErrorCode.Session` (`"session"`).

## 0.1.0 — 2026-11-18

First release of the .NET server SDK, on NuGet.

- `NanoFlags` (`netstandard2.0`, `net8.0`): engine port of `@nanoflags/engine` (engine version 1) passing all 21,998
  shared conformance cases, the murmur3 / bucket / `supportsEngine` / browser-view vectors and the Go port's 3,491 extra
  cases (V8 error messages included); exact, runtime-independent number parsing and formatting; server and browser keys;
  typed variations (`bool`, `string`, `double`, `int`, `long`, JSON) with details and traces, `AllFlags`;
  `Ready` / `WaitForReadyAsync`; `Changed`, `Error` and `StatusChanged` events; Ed25519 verification by key id with the
  embedded production keys and a rate-limited `/v1/keys` reload (self-contained RFC 8032 verifier); live WebSocket with
  SSE and ETag polling fallbacks, jittered backoff, ping/pong, ~50 min rotation, close code 4004; persistence with
  re-verification (`FileStore`), bootstrap; telemetry with attribute names and types only by default, custom redaction,
  opt-out.
- `NanoFlags.OpenFeature`: provider for `OpenFeature` 2.x (reasons, variants, metadata, provider events).
