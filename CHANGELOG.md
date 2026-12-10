# Changelog

## 2.1.4 — 2026-12-10

Patch release on top of 2.1.3.

- **Update check under GitHub rate limiting finds the asset.** The web
  fallback in `checkForUpdate()` built probe candidates from the currently
  installed version, so probing a newer release always 404ed and the banner
  offered an update with no downloadable asset whenever the REST API quota
  was spent. Candidates are now built from the latest version.
- Everything else is identical to 2.1.3.

## 2.1.3 — 2026-12-10

Self-update and driver-matching fixes from the 2.1.x test runs. (2.1.1 and
2.1.2 were published before these fixes; 2.1.3 is the first release that
contains them.)

- **Silent self-update flags match the installer.** The classic `Setup.exe`
  wizard only understands `--silent`; it was being launched through the
  silent helper with NSIS's `/S`, which it ignores. Desktop self-update now
  only ever selects the NSIS asset, the computed silent flags
  (`/S` + explicit `/D=<folder>`) are passed to the update helper verbatim,
  and the classic wizard is handed to the user to run instead of being
  driven silently. Passing an explicit `/D=` and creating the folder first
  means a silent install also works on a fresh PC with no previous install.
- **Update result is checked and reported.** The background helper waits
  for the app to exit, runs the installer to completion, reads the version
  that actually landed, and records the outcome in
  `data/updates/last-update.json`. The next start shows success or the
  failure reason in the banner — the app no longer exits blind.
- **Update check survives GitHub API rate limits and says so when it
  cannot.** With no token, GitHub's unauthenticated quota is small per IP;
  the checker falls back to the release page + asset probe, then to the
  last good cached answer, and otherwise reports `checkFailed` with a
  reason instead of silently looking "up to date". Set `GITHUB_TOKEN` or
  `GH_TOKEN` in the environment to raise the quota.
- **Catalog matching is subsystem- and segment-aware.** A package pinning
  a different `SUBSYS` is refused even when a compatible chip-only ID
  matches (a Dell Realtek package, SUBSYS_1028…, is no longer offered to
  an MSI machine, SUBSYS_1462…), and differing discriminating segments
  (`CTLR_DEV`, `LINKTYPE`, `DEVTYPE`, …) no longer match on VEN/DEV alone.
  Generic drivers that list the full hardware ID with no SUBSYS segment
  still match, because Windows binds them via compatible IDs.
- **Rollback picks the actual old driver.** Extension INFs that merely
  mention a device are ignored, backups for another board are never
  offered, and within one snapshot the newest version below the installed
  one wins (previously directory order decided).
- **CLI installs pass the hardware ID**, so the install-time INF gate that
  refuses packages which cannot bind to this PC also applies to
  `node cli.js install`.
- Desktop cold start is unchanged and by design: the shell relaunches
  itself elevated (`runas`, `--driverradar-elevated`) before opening its
  window, so the app is administrator by default; declining UAC shows a
  warning and continues unelevated with driver updates disabled.

### Known issue

- The Intel Wireless Bluetooth 24.90.0 vendor installer exits with code 8
  when driven silently (`-s`) on the test machine. DriverRadar reports the
  failure and leaves the device unchanged; install that one manually or
  wait for a fixed Intel package.

## 2.1.2 — 2026-12-10

- Desktop update runs in a Node helper after the app exits (`scripts/apply-update.js`),
  replacing a detached PowerShell approach that could die with its parent.
- Build copies only the current version's desktop bundle into `dist`.

## 2.1.1 — 2026-12-10

- `DRIVERRADAR_INSTALL_DIR` override for engines run outside their bundle.
- Release-asset upload retries in the desktop workflow.

## 2.1.0 — 2026-12-10

- Hardware-ID install gate, verified self-update, scheduled scans, ignored
  list, rollback wiring (see earlier entries for the follow-up fixes).
