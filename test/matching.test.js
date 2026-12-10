'use strict';

/* Regression tests: install-time INF matching and rollback candidate choice.
 * Real failures seen in testing:
 *  - a Dell Realtek package (SUBSYS_1028…) was offered to an MSI device
 *    (SUBSYS_1462…) because the chip pair matched, then "installed" nothing;
 *  - rollback picked a Nahimic extension INF that mentions the codec ID
 *    instead of the old Realtek driver.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { infsMatching, infMatchLevel, normHwid } = require('../lib/installer');
const hwid = require('../lib/hwid');
const backup = require('../lib/backup');

async function main() {
  // --- infsMatching: subsystem-aware ---
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-inf-'));
  const dellInf =
    '[Manufacturer]\r\n%Realtek% = Realtek, NTamd64.10.0, VEN_10EC&DEV_0274&SUBSYS_10280738\r\n' +
    '[Realtek]\r\n%Codec% = Install, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_10280738\r\n' +
    '[Install]\r\nDriverVer = 06/01/2025,6.0.10016.1\r\nProvider = Realtek\r\n';
  const msiInf =
    '[Manufacturer]\r\n%Realtek% = Realtek, NTamd64.10.0, VEN_10EC&DEV_0274&SUBSYS_14621474\r\n' +
    '[Realtek]\r\n%Codec% = Install, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474\r\n' +
    '[Install]\r\nDriverVer = 01/01/2024,6.0.10001.1\r\nProvider = Realtek\r\n';
  fs.writeFileSync(path.join(root, 'dell.inf'), dellInf);
  const deviceHwid = 'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474&REV_1000';
  const dellOnly = await infsMatching(root, deviceHwid);
  assert.equal(dellOnly.length, 0, 'Dell-only package does not match an MSI device');
  fs.writeFileSync(path.join(root, 'msi.inf'), msiInf);
  const both = await infsMatching(root, deviceHwid);
  assert.equal(both.length, 1, 'Dell package still rejected when MSI package present');
  assert.ok(both[0].endsWith('msi.inf'), 'matched file is the MSI one');

  // A generic INF (full ID with no SUBSYS segment at all) binds through
  // Windows compatible IDs on any board with this chip — Intel ships these.
  // It must be accepted, but ranked below the exact-SUBSYS INF.
  fs.writeFileSync(
    path.join(root, 'chipteardown.inf'),
    '[Manufacturer]\r\n%X% = X, NTamd64, VEN_10EC&DEV_0274\r\n' +
      '[X]\r\n%Codec% = Install, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274\r\n' +
      '[Install]\r\nDriverVer = 01/01/2024,6.0.10000.0\r\nProvider = Realtek\r\n',
  );
  const withChipOnly = await infsMatching(root, deviceHwid);
  assert.equal(withChipOnly.length, 2, 'generic INF matches alongside the exact one');
  assert.ok(withChipOnly[0].endsWith('msi.inf'), 'exact SUBSYS INF ranks first');
  assert.ok(withChipOnly[1].endsWith('chipteardown.inf'), 'generic INF is the fallback');
  assert.equal(
    infMatchLevel(
      'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274\r\n',
      deviceHwid,
    ),
    'generic',
    'a complete ID without SUBSYS is a generic (compatible-ID) match',
  );
  assert.equal(
    hwid.matchesDevice('INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274\r\n', deviceHwid),
    true,
    'generic INF can bind to a subsystem-pinned device',
  );

  // Matching levels, including revision noise and case differences.
  assert.equal(infMatchLevel(dellInf, deviceHwid), 'chip', 'Dell INF is chip-level only');
  assert.equal(infMatchLevel(msiInf, deviceHwid), 'full', 'MSI INF matches fully');
  assert.equal(
    infMatchLevel('INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474', 'intelaudio\\func_01&ven_10ec&dev_0274&subsys_14621474&rev_1000'),
    'full',
    'REV noise and case differences do not stop an exact match',
  );
  // Same chip and SUBSYS, extra decoration around it: still a real match.
  assert.equal(
    infMatchLevel('PCI\\VEN_10EC&DEV_0274&SUBSYS_14621474&MI_00', 'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474'),
    'subsys',
  );
  assert.equal(normHwid('USB\\VID_8087&PID_0036&REV_0000'), 'USB\\VID_8087&PID_0036');

  // Device IDs without a SUBSYS: the chip pair is as precise as we can get.
  const usbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-usb-'));
  fs.writeFileSync(
    path.join(usbRoot, 'bt.inf'),
    '[Manufacturer]\r\n%X% = X, NTamd64, USB\\VID_8087&PID_0036\r\n' +
      '[X]\r\n%Bt% = Install, USB\\VID_8087&PID_0036&REV_0000\r\n' +
      '[Install]\r\nDriverVer = 01/01/2024,24.90.0.0\r\nProvider = Intel\r\n',
  );
  const usbMatches = await infsMatching(usbRoot, 'USB\\VID_8087&PID_0036&REV_0000');
  assert.equal(usbMatches.length, 1, 'USB device without SUBSYS still matches its package');
  // A device with a SUBSYS never matches that USB package.
  assert.equal((await infsMatching(usbRoot, deviceHwid)).length, 0, 'unrelated package rejected');
  fs.rmSync(usbRoot, { recursive: true, force: true });

  fs.rmSync(root, { recursive: true, force: true });

  // --- shared rule: the same answer from every code path ---
  assert.equal(hwid.matchesDevice(dellInf, deviceHwid), false, 'hwid: Dell INF cannot bind to MSI');
  assert.equal(hwid.matchesDevice(msiInf, deviceHwid), true, 'hwid: MSI INF binds');
  assert.equal(hwid.matchesDevice('VEN_8086&DEV_1234', 'PCI\\VEN_8086&DEV_1234&SUBSYS_10280A0B'), false, 'hwid: chip only is refused');
  assert.equal(hwid.matchesDevice('PCI\\VEN_8086&DEV_1234', 'PCI\\VEN_8086&DEV_1234'), true, 'hwid: no SUBSYS means chip pair is enough');

  // --- findRollbacks: only packages that can bind to the device ---
  const destFile = path.join(__dirname, '..', 'data', 'backup-destination.json');
  const savedDest = fs.existsSync(destFile) ? fs.readFileSync(destFile, 'utf8') : null;
  const savedDir = backup.getBackupDir();
  const snapRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-backup-'));
  try {
    backup.setBackupDir(snapRoot);
    const snap = path.join(snapRoot, '2026-12-10T00-00-00-000Z');
    const realtekDir = path.join(snap, 'realtek.inf_amd64_aaa');
    const extDir = path.join(snap, 'avolutenh3ext.inf_amd64_bbb');
    fs.mkdirSync(realtekDir, { recursive: true });
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(realtekDir, 'realtek.inf'),
      '[Manufacturer]\r\n%X% = X, NTamd64, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474\r\n' +
        '[X]\r\n%Codec% = Install, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474\r\n' +
        '[Install]\r\nDriverVer = 01/01/2024,6.0.10001.1\r\nProvider = Realtek\r\n',
    );
    fs.writeFileSync(
      path.join(extDir, 'avolutenh3ext.inf'),
      '[Manufacturer]\r\n%X% = X, NTamd64, VEN_10EC&DEV_0274\r\n' +
        '[Extension]\r\n%Ext% = Install, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274\r\n' +
        '[Install]\r\nDriverVer = 01/01/2024,1.5.51.0\r\nProvider = A-Volute\r\n',
    );
    const rollbacks = await backup.findRollbacks([
      { id: 'dev1', name: 'Realtek(R) Audio', hardwareId: deviceHwid, version: '6.0.10016.1' },
    ]);
    const candidate = rollbacks.dev1;
    assert.ok(candidate, 'a rollback candidate exists');
    assert.equal(candidate.version, '6.0.10001.1', 'old Realtek driver wins over the extension INF');
    assert.ok(candidate.infPath.endsWith('realtek.inf'), 'candidate is the Realtek INF');

    // A backup from another PC maker's board must never be offered.
    const dellDir = path.join(snap, 'rtkvhd64dell.inf_amd64_ccc');
    fs.mkdirSync(dellDir, { recursive: true });
    fs.writeFileSync(
      path.join(dellDir, 'rtkvhd64dell.inf'),
      '[Manufacturer]\r\n%X% = X, NTamd64, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_10280738\r\n' +
        '[X]\r\n%Codec% = Install, INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_10280738\r\n' +
        '[Install]\r\nDriverVer = 01/01/2024,6.0.9000.1\r\nProvider = Realtek\r\n',
    );
    const msiOnly = await backup.findRollbacks([
      { id: 'dev2', name: 'Realtek(R) Audio', hardwareId: 'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474', version: '6.0.10016.1' },
    ]);
    assert.equal(msiOnly.dev2.version, '6.0.10001.1', 'Dell backup is not chosen for an MSI device');

    const dellOnly = await backup.findRollbacks([
      { id: 'dev3', name: 'Realtek(R) Audio', hardwareId: 'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_10280738', version: '9.9.9.9' },
    ]);
    assert.ok(dellOnly.dev3, 'the same backup is offered to the Dell device');
    assert.equal(dellOnly.dev3.version, '6.0.9000.1');
    fs.rmSync(dellDir, { recursive: true, force: true });

    // One snapshot exports every stored version of a driver (Intel Bluetooth
    // 24.70.0.4 and 24.50.1.3 side by side in the 2.1.3 E2E backup). The
    // rollback target is the newest version below what is installed, not
    // whichever folder readdir returns first.
    for (const [folder, ver] of [['ibt_a', '24.50.1.3'], ['ibt_b', '24.70.0.4']]) {
      const btDir = path.join(snap, folder);
      fs.mkdirSync(btDir, { recursive: true });
      fs.writeFileSync(
        path.join(btDir, 'ibtusb.inf'),
        '[Manufacturer]\r\n%X% = X, NTamd64, USB\\VID_8087&PID_0036\r\n' +
          `[Install]\r\nDriverVer = 01/01/2025,${ver}\r\nProvider = Intel\r\n`,
      );
    }
    const btRollback = await backup.findRollbacks([
      { id: 'bt', name: 'Intel Wireless Bluetooth', hardwareId: 'USB\\VID_8087&PID_0036&REV_0000', version: '24.90.0.3' },
    ]);
    assert.equal(btRollback.bt.version, '24.70.0.4', 'rollback picks the newest version below installed');
  } finally {
    if (savedDest === null) {
      try { fs.unlinkSync(destFile); } catch { /* already gone */ }
    } else {
      fs.writeFileSync(destFile, savedDest);
    }
    backup.setBackupDir(savedDir);
    fs.rmSync(snapRoot, { recursive: true, force: true });
  }

  // --- one shared rule, used by every path ---
  const backupSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'backup.js'), 'utf8');
  assert.ok(/require\('\.\/hwid'\)/.test(backupSrc), 'rollback uses the shared hardware-ID rule');
  assert.ok(/matchesDevice\(/.test(backupSrc), 'rollback asks whether the package can bind');
  const jobsSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'jobs.js'), 'utf8');
  assert.ok(/packageMatchesDevice\(/.test(jobsSrc), 'vendor packages are checked before they run');
  assert.ok(/deviceDriverVersion\(/.test(jobsSrc), 'the device is checked after install');
  assert.ok(/cannot bind to this device/.test(jobsSrc), 'a package that does not bind is reported');

  console.log('matching: inf + rollback checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
