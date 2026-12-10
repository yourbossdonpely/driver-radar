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
const { infsMatching } = require('../lib/installer');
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
  fs.rmSync(root, { recursive: true, force: true });

  // --- findRollbacks: extension INFs never win ---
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
  } finally {
    if (savedDest === null) {
      try { fs.unlinkSync(destFile); } catch { /* already gone */ }
    } else {
      fs.writeFileSync(destFile, savedDest);
    }
    backup.setBackupDir(savedDir);
    fs.rmSync(snapRoot, { recursive: true, force: true });
  }

  console.log('matching: inf + rollback checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
