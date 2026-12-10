'use strict';

/* Silent desktop self-update: the installer must be waited for, and a failure
 * must be reported instead of looking like a successful update.
 * Real bug: the 2.0.0 code spawned the installer detached and exited 1.5 s
 * later, so an NSIS silent abort on a fresh PC reported success.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const selfupdate = require('../lib/selfupdate');
const updater = require('../lib/updater');

async function main() {
  const isWin = process.platform === 'win32';
  if (!isWin) {
    console.log('selfupdate: skipped (Windows-only installer path)');
    return;
  }

  // A real process that exits with a known code is waited for, not orphaned.
  const okExit = await selfupdate.runInstaller('cmd.exe', ['/c', 'exit', '0'], 30000);
  assert.equal(okExit.code, 0, 'exit 0 is reported');
  assert.equal(okExit.timedOut, false);

  const badExit = await selfupdate.runInstaller('cmd.exe', ['/c', 'exit', '3'], 30000);
  assert.equal(badExit.code, 3, 'a non-zero installer exit code is reported');

  // A missing installer must not hang.
  const missing = await selfupdate.runInstaller('C:\\definitely-not-here\\setup.exe', ['/S'], 10000);
  assert.ok(missing.code !== 0, 'a missing installer is a failure');

  // Timeout is reported, not silently ignored.
  const slow = await selfupdate.runInstaller('cmd.exe', ['/c', 'ping', '-n', '15', '127.0.0.1'], 800);
  assert.equal(slow.timedOut, true, 'a hung installer times out');
  assert.notEqual(slow.code, 0);

  // Version read from the installed folder: null when the exe is missing.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-selfupd-'));
  assert.equal(selfupdate.installedVersion(dir), null, 'no exe means no version');
  fs.writeFileSync(path.join(dir, 'driver-radar-desktop.exe'), 'not really an exe');
  assert.equal(selfupdate.installedVersion(dir), null, 'a bogus exe reports no version');

  // Failure result carries a full, user-facing reason.
  const failed = await selfupdate.installDesktopUpdate({
    file: path.join(dir, 'DriverRadar_9.9.9_x64-setup.exe'),
    args: ['/S'],
    dir,
    latest: '9.9.9',
  });
  assert.equal(failed.ok, false);
  assert.ok(failed.reason && failed.reason.length > 30, 'reason is a sentence');
  assert.ok(/Nothing was changed|did not finish|could not be started/.test(failed.reason));
  fs.rmSync(dir, { recursive: true, force: true });

  // The installer is always given an explicit folder when one is known: the
  // default folder silently aborted on a fresh PC.
  const args = updater.installerArgs('DriverRadar_2.1.2_x64-setup.exe', 'C:\\Users\\me\\AppData\\Local\\DriverRadar');
  assert.deepEqual(args, ['/S', '/D=C:\\Users\\me\\AppData\\Local\\DriverRadar']);
  assert.equal(args[args.length - 1].startsWith('/D='), true, '/D= is last');

  console.log('selfupdate: installer wait + failure reporting passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
