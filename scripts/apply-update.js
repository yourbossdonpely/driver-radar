'use strict';

/**
 * Applies a downloaded DriverRadar desktop update after the app has stopped.
 *
 *   node apply-update.js --installer <setup.exe> --install-dir <folder>
 *        --result-file <json> [--wait-pid <pid>] [--expect-version 2.1.2]
 *        [--launch-exe <app.exe>] [--timeout-minutes 10]
 *
 * Why a separate process: the NSIS installer refuses a silent install while
 * the app is open (its "app is running" check aborts it, which is exactly why
 * /S used to look like it did nothing). The engine starts this script, answers
 * the browser, and exits. This script then waits for the old process to go,
 * closes the desktop shell, creates the install folder (a fresh PC has none),
 * runs the installer with /S and an explicit /D=, reads the version that
 * actually landed, writes the result as JSON and starts the app again. The
 * next start reads that file, so the user is told what happened.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === '--fallback-args') out.fallbackArgs = value;
    else if (key === '--installer') out.installer = value;
    else if (key === '--install-dir') out.installDir = value;
    else if (key === '--result-file') out.resultFile = value;
    else if (key === '--wait-pid') out.waitPid = Number(value) || 0;
    else if (key === '--expect-version') out.expectVersion = value;
    else if (key === '--launch-exe') out.launchExe = value;
    else if (key === '--timeout-minutes') out.timeoutMinutes = Number(value) || 10;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const installDir = args.installDir;
const expectVersion = args.expectVersion || '';
const timeoutMs = (args.timeoutMinutes || 10) * 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function writeResult(result) {
  const payload = {
    ok: Boolean(result.ok),
    code: Number.isFinite(result.code) ? result.code : null,
    installed: result.installed || null,
    installDir,
    expectVersion,
    detail: result.detail || '',
    finishedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(path.dirname(args.resultFile), { recursive: true });
    fs.writeFileSync(args.resultFile, JSON.stringify(payload));
  } catch {
    /* nothing else we can do */
  }
  return payload;
}

/** True while a process with this pid exists. */
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Version written into the installed exe, or null when it cannot be read. */
function appVersion(dir) {
  // NSIS build: driver-radar-desktop.exe. Classic Setup.exe: DriverRadar.exe
  // (its launcher carries the same product version).
  const desktopExe = path.join(dir, 'driver-radar-desktop.exe');
  const exe = fs.existsSync(desktopExe) ? desktopExe : path.join(dir, 'DriverRadar.exe');
  if (!fs.existsSync(exe)) return null;
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Item -LiteralPath '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`,
      ],
      { encoding: 'utf8', timeout: 30000 },
    );
    const m = /(\d+(?:\.\d+)+)/.exec(out);
    if (m) return m[1];
  } catch {
    /* fall through */
  }
  return null;
}

/**
 * Run the installer silently. The command goes through cmd.exe with a
 * verbatim command line, because Node would quote a /D value that holds
 * spaces and NSIS then reads the folder wrong.
 *
 * Default (NSIS): /S with an explicit /D=<folder>, so a fresh PC with no
 * previous install works. When the caller passes --fallback-args those are
 * the exact flags for the installer kind it chose (computed by
 * updater.installerArgs) and are used verbatim — never append /D= to them:
 * the classic Setup.exe ignores /D=, installs to its own default folder and
 * only understands --silent.
 */
function runInstaller(installer, dir, fallbackArgs) {
  return new Promise((resolve) => {
    const line = fallbackArgs ? `"${installer}" ${fallbackArgs}` : `"${installer}" /S /D=${dir}`;
    let child;
    try {
      child = spawn('cmd.exe', ['/c', line], {
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } catch {
      resolve(-2);
      return;
    }
    const timer = setTimeout(
      () => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
        resolve(-1);
      },
      timeoutMs,
    );
    child.on('error', () => {
      clearTimeout(timer);
      resolve(-2);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code ?? -3);
    });
  });
}

async function main() {
  // 1. Let the engine that started us answer and exit.
  const deadline = Date.now() + 120000;
  while (args.waitPid && isAlive(args.waitPid) && Date.now() < deadline) {
    await sleep(500);
  }

  // 2. The desktop shell must not be open: NSIS aborts a silent install then.
  try {
    execFileSync('taskkill', ['/IM', 'driver-radar-desktop.exe', '/F'], {
      stdio: 'ignore',
      timeout: 20000,
    });
  } catch {
    /* not running */
  }
  await sleep(800);

  if (!args.installer || !fs.existsSync(args.installer)) {
    writeResult({ ok: false, code: -2, detail: `Installer file not found: ${args.installer}` });
    return;
  }

  // 3. A fresh PC has no install folder. Create it and always pass /D, so the
  //    update never depends on NSIS finding a previous install.
  try {
    fs.mkdirSync(installDir, { recursive: true });
  } catch (err) {
    writeResult({ ok: false, code: -4, detail: `Cannot create ${installDir}: ${err.message}` });
    return;
  }

  const code = await runInstaller(args.installer, installDir, args.fallbackArgs);
  await sleep(1500);
  const installed = appVersion(installDir);
  const versionOk = !expectVersion || installed === expectVersion;
  const ok = code === 0 && versionOk;

  let detail = '';
  if (!ok) {
    if (code === -1) detail = 'The installer did not finish in 10 minutes.';
    else if (code === -2) detail = 'The installer could not be started.';
    else if (code !== 0) detail = `The installer exited with code ${code}.`;
    else {
      detail = `The installer reported success but the app folder reports version ${
        installed || 'nothing'
      } instead of ${expectVersion}.`;
    }
    detail += ' Nothing was changed.';
  }

  writeResult({ ok, code, installed, detail });

  // 4. Bring the app back so the user sees the new version.
  if (ok && args.launchExe && fs.existsSync(args.launchExe)) {
    try {
      const child = spawn(args.launchExe, [], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    } catch {
      /* the user can start it by hand */
    }
  }
}

main().catch((err) => {
  writeResult({ ok: false, code: -4, detail: `The update helper failed: ${err.message}` });
});
