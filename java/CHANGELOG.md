# Changelog

## Unreleased

- Key endorsement (fixes "SDK bug 4": a signing key introduced through `GET /v1/keys` was trusted without proof), ported from
  the JS SDK. Offline root keys sign endorsements of bundle-signing keys and revocations; with roots embedded (or passed with
  `VerifyOptions.Builder.endorsementRoots(...)`) a key learned from `/v1/keys` is trusted only through a valid, current
  endorsement for exactly its (kid, public key) and while it is not revoked (the highest verified revocation sequence is kept
  and stored with the bundle). A rejected key takes the existing bad-signature path (last good bundle kept, client turns
  stale, rollback floor untouched). Pinned keys and the embedded production key need no endorsement. **Inactive in this
  version of the code**: `NanoFlagsOptions.ROOT_PUBLIC_KEYS` is empty until the owner generates the roots and a release
  embeds them, and then behaviour is exactly as before. Additions only: `RootKey`, `NanoFlagsOptions.ROOT_PUBLIC_KEYS`,
  `NanoFlagsOptions.ROOT_KEYS_EMBEDDED`, `VerifyOptions.Builder.endorsementRoots(List)`, `VerifyOptions.endorsementRoots()`.
  Specification: `docs/design/key-endorsement.md`; tested against the JS vectors
  (`nanoflags-java/src/test/resources/key-endorsement-v1.json`, a copy of `packages/sdk/test/vectors/key-endorsement-v1.json`).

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
- `NanoFlagsOptions.Builder.onError(Consumer<NanoFlagsException>)` attaches an error listener before the client starts
  loading, so it also receives the errors of the first load and the configuration errors reported while the client is
  created (for example an invalid bootstrap bundle), which a listener added afterwards with `NanoFlagsClient.onError`
  can miss. It can be called more than once; builder listeners run in the order added, before those added later.

## 0.2.0 — 2026-11-18

- Test sessions (`x-nanoflags-session`), as in the JS and Python SDKs: `NanoFlagsClient.session(token[, service])` /
  `sessionAsync(...)` resolve a shared test session (`GET /v1/session`, cached until it expires; unknown tokens 15 s,
  failures 3 s; concurrent callers share one request) and return a `SessionEvaluator` that evaluates the session's
  pinned bundle with `{...session.context, ...context}` while active and behaves like the client otherwise. Sampled
  events carry `sessionId`. `TestSessions` holds the current request's session per thread (`open` / `withSession`,
  `flagsFor`, `currentSession`, `sessionHeaders`, `propagate` for `java.net.http`, `wrap` for executors); the README
  shows a servlet filter. New error code `ErrorCode.SESSION` (`"session"`).

## 0.1.0 — 2026-11-18

First release of the Java server SDK, on Maven Central.

- `nanoflags-java` (Java 11+, no runtime dependencies): engine port of `@nanoflags/engine` (engine version 1) passing
  all 21,998 shared conformance cases, the murmur3 / bucket / `supportsEngine` / browser-view vectors and the Go port's
  3,491 extra cases (V8 error messages included); server and browser keys; typed variations (`boolean`, `String`,
  `double`, `int`, `long`, JSON) with details and traces, `allFlags`; `ready()` / `waitForReady`; change, error and
  status listeners; Ed25519 verification by key id with the embedded production keys and a rate-limited `/v1/keys`
  reload (JDK provider on Java 15+, built-in RFC 8032 verifier on 11–14); live WebSocket (`java.net.http`) with SSE and
  ETag polling fallbacks, jittered backoff, ping/pong, ~50 min rotation, close code 4004; persistence with
  re-verification (`FileStore`), bootstrap; telemetry with attribute names and types only by default, custom redaction,
  opt-out.
- `nanoflags-java-openfeature`: provider for `dev.openfeature:sdk` 1.22 (reasons, variants, metadata, provider events).
