# Verification report — 2.1.3 / 2.1.4 fixes (2026-12-10)

End-to-end verification on the development machine (Windows 11 x64, MSI
laptop, Realtek audio `SUBSYS_14621474`), run 2026-12-10 evening UTC.
Every claim below was executed, not just read from code. Failures and gaps
are recorded as failures.

## Unit / regression tests

`npm test` — all 12 test files pass (run repeatedly, stable):

- `applyupdate` — helper result file, fresh-folder creation, `/S` + `/D=`
  pinning, flags passed verbatim, classic wizard kept out of silent path.
- `catalog` — Dell `SUBSYS_1028…` package refused for the MSI Realtek
  device (compatible chip-only IDs included); different `CTLR_DEV`
  segment refused; generic/bare-pair packages still match.
- `matching` — INF gate (Dell INF rejected, MSI/generic accepted),
  rollback candidate = old Realtek driver not the Nahimic extension INF,
  newest-below-installed ordering.
- `ratelimit` — API 403 → web fallback finds update + asset; all sources
  down → `checkFailed` with reason; current build is not a failure.
- `updater`, `selfupdate`, `backup`, `catalog`, `intel`, `nvidia`,
  `ignored`, `util`, `regressions` — pass.

## Driver store cleanup (the failed Realtek test)

The Dell Realtek audio package from the failed test had staged 7 MEDIA
packages, all `SUBSYS_1028…`, none containing this machine's
`SUBSYS_14621474`, bound to no device:

`oem159.inf` (`hdxacpdellbc.inf`) … `oem165.inf` (`hdxhapdellcsmb.inf`),
all v6.0.10016.1.

Removed with `pnputil /delete-driver` (elevated): all 7 reported
"Driver package deleted successfully". Verified afterwards:
`pnputil /enum-drivers` shows 0 Dell Realtek MEDIA packages, and
Realtek(R) Audio is unchanged at 6.0.10001.1 (`oem125.inf`, status OK).

Left untouched on purpose: `oem94.inf` (`dellinstrumentation.inf`,
DellInstrumentation class) — not one of the 7, not a Realtek driver.

## End-to-end: scan → backup → install → verify → restore → verify

### Scan — pass

Fresh scan (`node cli.js scan`): 157 devices, 3 updates offered. The Dell
Realtek 6.0.10016.1 offer from the failed test is gone
("2 devices skipped a catalog package that does not list the hardware ID").
After the segment-aware catalog fix, a wrong-controller Intel SST package
(`CTLR_DEV_E328…` for this machine's `CTLR_DEV_7F50…`) is also no longer
offered; 2 genuine updates remain (Intel Bluetooth, Killer Wi-Fi).

### Backup — pass

Install job with backup + restore point: "Restore point created",
"Backed up 146 driver packages" to the configured backup folder
(`Temp\dr-test-backup\…` on this machine).

### Install attempts — two honest failures, one proven cycle

1. **Intel SST Bluetooth LE Audio catalog CAB (20.43.12943.11) — refused
   correctly.** Extraction works (14 INFs), but no INF lists this
   controller: the bundle covers `CTLR_DEV_E328/E428/4D28`, this machine
   is `CTLR_DEV_7F50`. The install-time INF gate refused it before
   `pnputil` ran; nothing was staged. (This is also why the catalog
   segment fix was added.)
2. **Intel Wireless Bluetooth vendor EXE (24.90.0) — installer fails.**
   Driven by the app with `-s`, Intel's SFX inner setup
   (`WirelessSetup.exe`) returns exit code 8 within ~10 s; the app
   reported the failure and the device stayed on 24.70.0.4. A manual
   elevated `-s` run instead hung waiting on a hidden wizard and had to
   be killed; device verified unchanged and OK afterwards. **This path
   does not work yet** — see Known issues in `CHANGELOG.md`.
3. **Proven install/restore cycle (pnputil path, AE30 SST endpoint).**
   No bindable newer catalog package exists for this hardware, so the
   cycle was proven with staged packages through the app's own installer
   (`installer.installInfRoot` with the INF gate) and backup:
   - Baseline: 20.40.12912.4 (`oem140.inf`), status OK.
   - App rollback candidate at baseline: intcbtau **20.40.12849.0** —
     the correct older driver INF, not an extension.
   - Force-removed the baseline package (`pnputil /delete-driver
     /uninstall`): device fell back to **20.40.12849.0** (`oem120.inf`),
     status OK — version changed.
   - Reinstalled the backed-up 20.40.12912.4 INF via the app path
     (published as `oem16.inf`, "installed on device"):
     device back to **20.40.12912.4, status OK** — old version restored.
   - The app rollback job (`jobs.startRollback`) was also exercised; as
     documented in code, `pnputil` stages an older package over a newer
     bound driver and the job says so plainly instead of claiming the
     device changed.

## Fresh-machine silent install — pass (live)

Downloaded the published `DriverRadar_2.1.4_x64-setup.exe` (SHA-256
matched the release digest), confirmed no previous install existed, and
ran it silently exactly as the update helper does:

```
DriverRadar_2.1.4_x64-setup.exe /S /D=%LOCALAPPDATA%\DriverRadar
→ installer exit 0
→ driver-radar-desktop.exe present, ProductVersion 2.1.4
→ HKCU Uninstall\DriverRadar: InstallLocation + DisplayVersion 2.1.4
```

## Cold start as administrator — pass (live)

Launched `driver-radar-desktop.exe` from the fresh install with no
arguments from a non-elevated shell:

- The shell relaunched itself elevated via `runas`
  (`--driverradar-elevated`) before opening its window, per
  `desktop/src-tauri/src/main.rs` (`ensure_elevated`); the original
  unelevated copy exits.
- `GET http://127.0.0.1:7788/api/health` →
  `{"ok":true,"version":"2.1.4","admin":true,"platform":"win32"}` —
  the backend runs elevated, so driver installs need no second prompt.
- If UAC is declined the code shows a warning and continues unelevated
  with updates disabled (by design; not exercised live).
- The app was left running elevated after the test (it cannot be closed
  from a non-elevated shell); close its window normally.

Note: self-elevation on cold start applies to the **desktop shell**.
Portable/ZIP mode (`node server.js` / `start.cmd`) reports admin state
and offers `/api/elevate` instead of self-elevating.

## Releases

- The pre-existing `v2.1.3` GitHub release marked "test only - do not
  use" (2.1.2 assets under a 2.1.3 tag, and marked Latest) was deleted
  together with its tag, then replaced by a real 2.1.3.
- `0c1f27e` → **2.1.3**: all fixes above. Classic `Setup.exe` rebuilt,
  signed, and smoke-tested (`--extract` payload reports VERSION 2.1.3).
- `4823a06` → **2.1.4**: web-fallback asset-probe fix (found by the
  live check below). Rebuilt and republished the same way one hour
  later; 2.1.3 had zero downloads at that point, and 2.1.4 supersedes it
  as Latest.
- Both releases carry all six assets: NSIS x64 installer, classic
  `Setup.exe`, portable ZIP, DMG, AppImage, DEB. Desktop CI workflow
  succeeded for both tags.
- Update check verified live: `checkForUpdate('2.1.2')` and
  `('2.1.3')` both return latest 2.1.4, available, with asset;
  `('2.1.4')` returns not-available.

## Gaps / not proven

- No catalog-offered driver update could be installed end-to-end on this
  machine, because none of the offers actually bind to this hardware
  (wrong controller) or its vendor installer fails silently (Intel
  Bluetooth, exit 8). The pnputil install/restore cycle above proves
  the install, verify, backup, and rollback machinery; a future machine
  with a bindable catalog update should still get one full pass.
- The NSIS self-update was verified by helper tests with stand-in
  installers plus the live fresh silent install above; a real
  in-app 2.1.2 → 2.1.4 self-update was not performed (the fresh install
  covers the same `/S /D=` mechanics the helper uses).
- macOS/Linux installers were built by CI but not run (Windows-only
  test machine).
- `oem94.inf` (Dell Instrumentation) remains in the driver store; it was
  not part of the failed test's 7 packages.
