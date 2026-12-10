'use strict';

/**
 * Silent desktop (NSIS) self-update, with the result actually checked.
 *
 * The 2.0.0 code started the installer detached and exited 1.5 s later, so a
 * silent abort on a fresh PC looked like a successful update. This module runs
 * the installer to completion, then reads the version out of the installed
 * exe, and reports failure with a reason instead of pretending.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const SETUP_EXE = 'driver-radar-desktop.exe';

function isDesktop() {
  return process.env.DRIVERRADAR_DESKTOP === '1';
}

function hasAppExe(dir) {
  try {
    return Boolean(dir) && fs.existsSync(path.join(dir, SETUP_EXE));
  } catch {
    return false;
  }
}

/**
 * The folder this app is installed in. In desktop mode the engine runs from
 * <install>\resources\app, so two levels up is the install folder — exactly
 * the place the update must overwrite.
 */
function desktopInstallDir(root = path.join(__dirname, '..'), env = process.env) {
  // Explicit override, for a shell that runs the engine outside its bundle.
  if (env.DRIVERRADAR_INSTALL_DIR) return env.DRIVERRADAR_INSTALL_DIR;
  if (isDesktop()) {
    const fromEngine = path.dirname(path.dirname(root));
    if (hasAppExe(fromEngine)) return fromEngine;
  }
  if (env.LOCALAPPDATA) {
    const fallback = path.join(env.LOCALAPPDATA, 'DriverRadar');
    if (hasAppExe(fallback)) return fallback;
  }
  try {
    const reg = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DriverRadar', '/v', 'InstallLocation'],
      { encoding: 'utf8', timeout: 15000 },
    );
    const m = /InstallLocation\s+REG_SZ\s+"?([^"\r\n]+)"?/.exec(reg);
    if (m && m[1].trim()) return m[1].trim();
  } catch {
    /* no previous install */
  }
  return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'DriverRadar') : null;
}

/** Run an installer to completion. Resolves { code, timedOut }; never throws. */
function runInstaller(file, args, timeout = 10 * 60 * 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (code, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut });
    };
    let child;
    try {
      child = spawn(file, args, { windowsHide: true, stdio: 'ignore' });
    } catch {
      resolve({ code: -2, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      done(-1, true);
    }, timeout);
    child.on('error', () => done(-2));
    child.on('close', (code) => done(code ?? -3));
  });
}

/** Version written into the installed exe, or null when it cannot be read. */
function installedVersion(dir) {
  if (!dir) return null;
  const exe = path.join(dir, SETUP_EXE);
  try {
    if (!fs.existsSync(exe)) return null;
  } catch {
    return null;
  }
  // Prefer the file version: no child process, works on every Windows build.
  try {
    const m = /(\d+(?:\.\d+)+)/.exec(String(execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`,
      ],
      { encoding: 'utf8', timeout: 30000 },
    )));
    if (m) return m[1];
  } catch {
    /* fall through to the registry */
  }
  // Registry fallback only when it describes THIS folder. Reading it blindly
  // reports another install's version, which would fake a successful update.
  try {
    const reg = execFileSync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DriverRadar',
        '/v',
        'InstallLocation',
      ],
      { encoding: 'utf8', timeout: 15000 },
    );
    const loc = /InstallLocation\s+REG_SZ\s+"?([^"\r\n]+)"?/.exec(reg);
    const same = loc && path.resolve(loc[1].trim()).toLowerCase() === path.resolve(dir).toLowerCase();
    if (!same) return null;
    const ver = execFileSync(
      'reg',
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\DriverRadar',
        '/v',
        'DisplayVersion',
      ],
      { encoding: 'utf8', timeout: 15000 },
    );
    const m = /DisplayVersion\s+REG_SZ\s+"?([^"\r\n]+)"?/.exec(ver);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * Install an update and confirm it landed.
 * Returns { ok, code, installed, timedOut, reason } — reason is a full
 * sentence the UI can show as-is.
 */
async function installDesktopUpdate({
  file,
  args,
  dir,
  latest,
  expectVersion = true,
  timeout = 10 * 60 * 1000,
}) {
  const run = await runInstaller(file, args, timeout);
  const installed = installedVersion(dir);
  const versionOk = !expectVersion || !latest || installed === latest;
  const ok = run.code === 0 && versionOk;
  let reason = null;
  if (!ok) {
    if (run.timedOut) reason = 'The installer did not finish in 10 minutes.';
    else if (run.code === -2) reason = 'The installer could not be started.';
    else {
      reason =
        `The installer exited with code ${run.code}` +
        (installed ? ` and the app folder still reports version ${installed}` : ' and installed nothing') +
        '.';
    }
    reason += ` Nothing was changed. Close DriverRadar, then run ${path.basename(file)} from ${path.dirname(file)} by hand.`;
  }
  return { ok, code: run.code, installed, timedOut: Boolean(run.timedOut), reason };
}

/**
 * Where the background helper writes what happened. The app is closed while
 * the installer runs, so the result is reported on the next start.
 */
function updateResultFile(dataDir) {
  return path.join(dataDir || path.join(__dirname, '..', 'data'), 'updates', 'last-update.json');
}

function readUpdateResult(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(updateResultFile(dataDir), 'utf8'));
    if (raw && typeof raw === 'object') return raw;
  } catch {
    /* no result yet */
  }
  return null;
}

function writeUpdateResult(dataDir, result) {
  try {
    const file = updateResultFile(dataDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...result, finishedAt: result.finishedAt || new Date().toISOString() }));
  } catch {
    /* best effort */
  }
}

/** True when the result is recent enough to tell the user about it. */
function isRecentResult(result, maxHours = 24) {
  if (!result?.finishedAt) return false;
  const at = new Date(result.finishedAt).getTime();
  if (!Number.isFinite(at)) return false;
  return Date.now() - at < maxHours * 60 * 60 * 1000;
}

/**
 * Start the update in a helper process and return at once.
 *
 * The helper waits for this engine to exit, closes the desktop shell, runs the
 * installer with /S and an explicit /D= folder (a fresh PC has no folder yet),
 * then checks the version that actually landed and writes the result file.
 * This is why a silent install now works on a machine with no previous
 * install, and why the app can report a failure instead of exiting blind.
 */
function applyUpdateInBackground({ installer, installDir, installerArgs, expectVersion, launchExe, dataDir, pid }) {
  // A Node helper, run by the same node binary as this engine (the desktop app
  // ships one in resources\node). A detached PowerShell was tested here and is
  // not reliable: it can die with its parent, and the update then never ran.
  const script = path.join(__dirname, '..', 'scripts', 'apply-update.js');
  const resultFile = updateResultFile(dataDir);
  const args = [
    script,
    '--installer',
    installer,
    '--install-dir',
    installDir,
    '--result-file',
    resultFile,
    '--wait-pid',
    String(pid || process.pid),
  ];
  if (expectVersion) args.push('--expect-version', expectVersion);
  if (launchExe) args.push('--launch-exe', launchExe);
  // Exact silent flags for this installer kind (NSIS: /S /D=<folder>). Without
  // this the helper would guess /S for every asset — including the classic
  // Setup.exe, which ignores /S and shows its wizard instead.
  if (Array.isArray(installerArgs) && installerArgs.length) {
    args.push('--fallback-args', installerArgs.join(' '));
  }

  // A starting state, so a stalled helper is visible and not a blank screen.
  writeUpdateResult(dataDir, { ok: false, pending: true, detail: 'The update started.', installDir });
  let child;
  try {
    child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true });
  } catch {
    return { started: false, resultFile };
  }
  child.on('error', () => {});
  child.unref();
  return { started: true, resultFile };
}

module.exports = {
  desktopInstallDir,
  runInstaller,
  installedVersion,
  installDesktopUpdate,
  hasAppExe,
  updateResultFile,
  readUpdateResult,
  writeUpdateResult,
  isRecentResult,
  applyUpdateInBackground,
};
