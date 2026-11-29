# Changelog

## 0.1.3 (2026-11-29)

- Allows `nanoflags` 0.4.x: the dependency is now `">=0.1.0 <0.5.0"` (was `<0.4.0`, which excluded 0.4.0), so an app that uses
  this package can take the `nanoflags` release that embeds the NanoFlags root public keys (key endorsement). No code changes.
## 0.1.2

- Allows `nanoflags` 0.3.x: the dependency is now `">=0.1.0 <0.4.0"` (was `<0.3.0`, which excluded 0.3.0), for
  the version and date operators (`semver_*`, `before` / `after`); no code changes.

## 0.1.1

- Allows `nanoflags` 0.2.x (shadow evaluation of drafts). The provider's lifecycle handling already sends pending
  shadow counters when the app goes to the background (`pause()`). Pass `serviceVersion` (for example from
  `package_info_plus`) in `NanoFlagsOptions` to label reports with your app's version. Not published yet.

## 0.1.0

First release: `NanoFlagsProvider` (InheritedWidget, rebuilds on configuration / status / context
changes), `FlagBuilder` and `FlagDetailBuilder`, app lifecycle handling (pause in the background,
resume and revalidate in the foreground), `SharedPreferencesStore` persistence, example app with a
device integration test against the public live demo.
