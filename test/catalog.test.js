'use strict';

/* Regression tests for lib/catalog.js — hardware ID verification, no network. */

const assert = require('node:assert');
const { hardwareIdMatches } = require('../lib/catalog');

let checks = 0;
function ok(actual, expected, msg) {
  assert.strictEqual(actual, expected, msg);
  checks += 1;
}

// Exact match, REV suffix ignored.
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488'], ['PCI\\VEN_10DE&DEV_2488&REV_A1']), true, 'REV stripped matches');
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488&REV_A1'], ['PCI\\VEN_10DE&DEV_2488']), true, 'REV stripped matches (reverse)');
// VEN/DEV pair equivalence.
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488'], ['PCI\\VEN_10DE&DEV_2489&SUBSYS_0000']), false, 'different DEV no match');
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488&SUBSYS_1111'], ['PCI\\VEN_10DE&DEV_2488&SUBSYS_1111']), true, 'SUBSYS equal matches');
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488'], ['PCI\\VEN_10DE&DEV_2488&SUBSYS_1111']), true, 'bare pair matches subsys device');
// Case and whitespace.
ok(hardwareIdMatches(['pci\\ven_10de&dev_2488'], ['PCI\\VEN_10DE&DEV_2488']), true, 'case insensitive');
// Empty edges.
ok(hardwareIdMatches([], ['PCI\\VEN_10DE&DEV_2488']), false, 'no supported ids');
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488'], []), false, 'no device ids');
ok(hardwareIdMatches(['PCI\\VEN_10DE&DEV_2488'], ['ROOT\\SWITCH']), false, 'unrelated id no match');
// Exact match also covers compound ACPI/USB ids (segments use &, not \).
ok(hardwareIdMatches(['ACPI\\INT3305&COL04'], ['ACPI\\INT3305&COL04']), true, 'exact compound id');
ok(hardwareIdMatches(['USB\\VID_045E&PID_07FD'], ['USB\\VID_045E&PID_07FD&MI_00']), true, 'MI suffix device matches base');
// Real failure: a Dell Realtek package (SUBSYS_1028…) was offered to an MSI
// device (SUBSYS_1462…) because the device's compatible chip-only ID matched
// the VEN/DEV pair. The pinned SUBSYS must win over the compatible IDs.
const msiRealtek = [
  'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474&REV_1000',
  'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474',
  'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&REV_1000',
  'INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274',
];
ok(
  hardwareIdMatches(['INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_10280738'], msiRealtek),
  false,
  'Dell SUBSYS package does not match an MSI device, compatible IDs included',
);
ok(
  hardwareIdMatches(['INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474'], msiRealtek),
  true,
  'same-SUBSYS package still matches',
);
ok(
  hardwareIdMatches(['INTELAUDIO\\FUNC_01&VEN_10EC&DEV_0274'], msiRealtek),
  true,
  'a bare chip-level package still matches a subsystem-pinned device',
);
// Discriminating segments: same VEN/DEV pair, different controller chip.
// An SST package built for CTLR_DEV_E328 cannot bind to a CTLR_DEV_7F50
// endpoint (verified against the real INF in the 2.1.3 E2E run).
const sstDevice = [
  'INTELAUDIO\\CTLR_DEV_7F50&LINKTYPE_03&DEVTYPE_03&VEN_8086&DEV_AE33&SUBSYS_145C1462',
];
ok(
  hardwareIdMatches(
    ['INTELAUDIO\\CTLR_DEV_E328&LINKTYPE_03&DEVTYPE_03&VEN_8086&DEV_AE33'],
    sstDevice,
  ),
  false,
  'different CTLR_DEV segment does not match despite the same VEN/DEV pair',
);
ok(
  hardwareIdMatches(
    ['INTELAUDIO\\CTLR_DEV_7F50&LINKTYPE_03&DEVTYPE_03&VEN_8086&DEV_AE33'],
    sstDevice,
  ),
  true,
  'same controller segment matches',
);

console.log(`catalog: ${checks} checks passed`);
