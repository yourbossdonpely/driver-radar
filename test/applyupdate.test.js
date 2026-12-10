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

async function main() {
  if (process.platform !== 'win32') {
    console.log('applyupdate: skipped (Windows-only)');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-apply-'));
  const dataDir = path.join(work, 'data');
  const installDir = path.join(work, 'fresh', 'DriverRadar');
  const resultFile = selfupdate.updateResultFile(dataDir);
  const helper = path.join(__dirname, '..', 'scripts', 'apply-update.js');

  const runHelper = (installer, expectVersion, ...extra) =>
    execFileSync(
      process.execPath,
      [helper, '--installer', installer, '--install-dir', installDir, '--result-file', resultFile, '--wait-pid', '0', ...(expectVersion ? ['--expect-version', expectVersion] : []), ...extra],
      { encoding: 'utf8', timeout: 180000 },
    );

  // 1. A missing installer is a failure with a reason, not a silent exit.
  runHelper(path.join(work, 'does-not-exist.exe'), '2.1.2');
  let result = selfupdate.readUpdateResult(dataDir);
  assert.ok(result, 'the helper wrote a result file');
  assert.equal(result.ok, false, 'a missing installer is a failure');
  assert.match(result.detail, /not found/);

  // 2. Installer exits non-zero: failure, and the exit code is kept.
  const failing = path.join(work, 'failing.cmd');
  fs.writeFileSync(failing, '@echo off\r\nexit /b 3\r\n');
  runHelper(failing, '2.1.2');
  result = selfupdate.readUpdateResult(dataDir);
  assert.equal(result.ok, false, 'a non-zero installer exit is a failure');
  assert.ok(result.code !== 0, `exit code recorded (${result.code})`);
  assert.match(result.detail, /exited with code|Nothing was changed/);

  // 3. Installer exits 0 but the folder has no app: failure, not success.
  const noop = path.join(work, 'noop.cmd');
  fs.writeFileSync(noop, '@echo off\r\nexit /b 0\r\n');
  runHelper(noop, '2.1.2');
  // The target folder is created first, so a fresh PC never depends on NSIS.
  assert.ok(fs.existsSync(installDir), 'the target folder is created on a fresh PC');
  result = selfupdate.readUpdateResult(dataDir);
  assert.equal(result.ok, false, 'exit 0 with the wrong version is not success');
  assert.match(result.detail, /instead of 2\.1\.2/);

  // 4. A recorded success is reported, an old result is not.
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

  // 5. Starting the helper leaves a visible pending state, and it is a real
  //    child process that outlives this one.
  const started = selfupdate.applyUpdateInBackground({
    installer: path.join(work, 'nope.exe'),
    installDir,
    expectVersion: '2.1.2',
    dataDir,
    pid: process.pid,
  });
  assert.equal(started.started, true);
  const pending = selfupdate.readUpdateResult(dataDir);
  assert.equal(pending.pending, true, 'a pending state is written at the start');
  assert.equal(pending.installDir, installDir);

  // 6. The installer command line always pins the folder: /S and /D= last.
  const args = updater.installerArgs('DriverRadar_2.1.2_x64-setup.exe', installDir);
  assert.equal(args[0], '/S');
  assert.equal(args[args.length - 1], `/D=${installDir}`);

  // 7. The server reads the stored result, and the banner shows it.
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(/readUpdateResult\(/.test(serverSrc), 'the server reads the stored result');
  assert.ok(/applyUpdateInBackground\(/.test(serverSrc), 'the installer runs in a helper');
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(/lastUpdate/.test(appSrc), 'the banner shows the stored result');
  assert.ok(/The last update failed/.test(appSrc), 'a failed update is shown');
  const helperSrc = fs.readFileSync(helper, 'utf8');
  assert.ok(/taskkill/.test(helperSrc), 'the helper closes the running app first');
  assert.ok(/mkdirSync\(installDir/.test(helperSrc), 'the helper creates the folder');
  assert.ok(/\/S \/D=\$\{dir\}/.test(helperSrc), 'the helper passes /S with an explicit /D=');

  // 8. The flag matches the installer kind: the server computes installerArgs
  //    and hands them to the helper; the classic wizard never reaches the
  //    silent path; and the helper uses fallback args verbatim (no /D= glued
  //    onto --silent, which the classic Setup.exe would ignore anyway).
  assert.ok(/installerArgs:\s*args/.test(serverSrc), 'the server passes the computed installer flags to the helper');
  assert.ok(/isClassicSetup/.test(serverSrc), 'the server keeps the classic Setup.exe out of the silent path');
  assert.ok(/isNsisAsset\(downloaded\.name\)/.test(serverSrc), 'the silent path is gated on the NSIS asset');
  assert.ok(!/\$\{fallbackArgs\} \/D=/.test(helperSrc), 'the helper never appends /D= to explicit installer flags');

  fs.rmSync(work, { recursive: true, force: true });
  console.log('applyupdate: helper result + fresh-install checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
