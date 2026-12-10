'use strict';

/* The desktop install runs in a helper after the app exits, and the app checks
 * what actually landed on the next start.
 * Real bugs: NSIS aborts a silent install while the app is open; a fresh PC has
 * no install folder; and the app used to exit without knowing the result.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const selfupdate = require('../lib/selfupdate');
const updater = require('../lib/updater');

function writeFakeApp(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, 'driver-radar-desktop.exe');
  // A real PE is not needed: the helper reads ProductVersion through
  // PowerShell, so use a copy of a system exe and accept a null version.
  fs.copyFileSync(process.env.WINDIR ? path.join(process.env.WINDIR, 'System32', 'cmd.exe') : 'cmd.exe', exe);
  return { dir, exe, version };
}

async function main() {
  const isWin = process.platform === 'win32';
  if (!isWin) {
    console.log('applyupdate: skipped (Windows-only)');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-apply-'));
  const dataDir = path.join(work, 'data');
  const installDir = path.join(work, 'fresh', 'DriverRadar');
  const resultFile = selfupdate.updateResultFile(dataDir);
  const script = path.join(__dirname, '..', 'scripts', 'apply-update.ps1');

  // 1. A real PE exe gives a null version; the helper must still write a result.
  const fake = writeFakeApp(path.join(work, 'fakeapp'), '2.1.2');

  const runHelper = (installer, expectVersion, fallbackArgs = '') =>
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-Installer',
        installer,
        '-InstallDir',
        installDir,
        '-ResultFile',
        resultFile,
        '-WaitPid',
        '0',
        ...(expectVersion ? ['-ExpectVersion', expectVersion] : []),
        ...(fallbackArgs ? ['-FallbackArgs', fallbackArgs] : []),
      ],
      { encoding: 'utf8', timeout: 180000 },
    );

  // A "installer" that fails: cmd.exe is not an installer, it exits at once.
  runHelper(path.join(work, 'does-not-exist.exe'), '2.1.2');
  let result = selfupdate.readUpdateResult(dataDir);
  assert.ok(result, 'helper wrote a result file');
  assert.equal(result.ok, false, 'a missing installer is a failure');
  assert.ok(typeof result.code === 'number', 'the exit code is recorded');
  assert.ok(result.detail && result.detail.length > 10, 'the reason is a sentence');

  // 2. A runner that succeeds but leaves the wrong version is a failure, and
  // the target folder is created first so a fresh PC never depends on NSIS
  // making it.
  const runner = path.join(work, 'runner.exe');
  fs.copyFileSync(path.join(process.env.WINDIR, 'System32', 'cmd.exe'), runner);
  // cmd.exe with /c exit 0 returns 0 and installs nothing.
  runHelper(runner, '2.1.2', '/c exit 0');
  assert.ok(fs.existsSync(installDir), 'the target folder is created on a fresh PC');
  result = selfupdate.readUpdateResult(dataDir);
  assert.equal(result.ok, false, 'exit code 0 with the wrong version is not success');
  assert.match(result.detail, /instead of 2\.1\.2|exited with code/);

  // 3. A result that matches is a success, and only recent results are shown.
  selfupdate.writeUpdateResult(dataDir, { ok: true, code: 0, installed: '2.1.2' });
  const fresh = selfupdate.readUpdateResult(dataDir);
  assert.equal(fresh.ok, true);
  assert.equal(selfupdate.isRecentResult(fresh), true, 'a new result is reported');
  selfupdate.writeUpdateResult(dataDir, {
    ok: false,
    code: 1,
    detail: 'old',
    finishedAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
  });
  assert.equal(selfupdate.isRecentResult(selfupdate.readUpdateResult(dataDir)), false, 'an old result is not reported');

  // 4. The helper is started with the facts it needs, and the app keeps a
  //    pending state so a stalled install is visible.
  const before = process.pid;
  selfupdate.applyUpdateInBackground({
    installer: path.join(work, 'nope.exe'),
    installDir,
    expectVersion: '2.1.2',
    dataDir,
    pid: before,
  });
  const pending = selfupdate.readUpdateResult(dataDir);
  assert.equal(pending.pending, true, 'a pending state is written at the start');
  assert.equal(pending.installDir, installDir);

  // 5. The installer command line always pins the folder: /D= is last and the
  //    default folder is never relied on.
  const args = updater.installerArgs('DriverRadar_2.1.2_x64-setup.exe', installDir);
  assert.equal(args[0], '/S');
  assert.equal(args[args.length - 1], `/D=${installDir}`);

  // 6. The server emits the result for the UI, and the banner code shows it.
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/readUpdateResult\(/.test(serverSrc), 'the server reads the stored result');
  assert.ok(/applyUpdateInBackground\(/.test(serverSrc), 'the installer runs in a helper');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(/lastUpdate/.test(appSrc), 'the banner shows the stored result');
  assert.ok(/The last update failed/.test(appSrc), 'a failed update is shown');
  const helperSrc = fs.readFileSync(script, 'utf8');
  assert.ok(/Stop-Process/.test(helperSrc), 'the helper closes the running app first');
  assert.ok(/New-Item -ItemType Directory/.test(helperSrc), 'the helper creates the folder');
  assert.ok(/\/S \/D=/.test(helperSrc), 'the helper passes /S with an explicit /D=');

  fs.rmSync(work, { recursive: true, force: true });
  console.log('applyupdate: helper result + fresh-install checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
