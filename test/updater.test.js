'use strict';

// TDD for the updater (version 2.0.0 feature: the app updates itself).
// Each assert throws on failure; test/run.js reports PASS/FAIL per file.
const assert = require('node:assert/strict');
const updater = require('../lib/updater');

const v = updater.parseTag;

// Tag parsing: releases are tagged vX.Y.Z.
assert.equal(v('v2.0.0'), '2.0.0');
assert.equal(v('2.0.0'), '2.0.0');
assert.equal(v('v2'), '2');
assert.equal(v('v10.20.30'), '10.20.30');
assert.equal(v('not-a-version'), null);
assert.equal(v(''), null);

// Newer-version comparison must catch major bumps (1.5.2 -> 2.0.0).
assert.equal(updater.isNewer('2.0.0', '1.5.2'), true);
assert.equal(updater.isNewer('1.5.3', '1.5.2'), true);
assert.equal(updater.isNewer('1.5.2', '1.5.2'), false);
assert.equal(updater.isNewer('1.5.1', '1.5.2'), false);
assert.equal(updater.isNewer('2.0.0', '10.0.0'), false);
assert.equal(updater.isNewer(null, '1.5.2'), false);

// Asset selection: desktop installers per OS, portable ZIP otherwise.
const assets = [
  { name: 'DriverRadar_2.0.0_x64-setup.exe' },
  { name: 'DriverRadar-2.0.0.zip' },
  { name: 'DriverRadar-2.0.0-Setup.exe' },
  { name: 'DriverRadar_2.0.0_aarch64.dmg' },
  { name: 'DriverRadar_2.0.0_amd64.AppImage' },
  { name: 'DriverRadar_2.0.0_amd64.deb' },
];
assert.equal(
  updater.pickAsset(assets, 'win32', 'x64', true).name,
  'DriverRadar_2.0.0_x64-setup.exe',
);
assert.equal(
  updater.pickAsset(assets, 'win32', 'x64', false).name,
  'DriverRadar-2.0.0.zip',
);
assert.equal(
  updater.pickAsset(assets, 'darwin', 'arm64', true).name,
  'DriverRadar_2.0.0_aarch64.dmg',
);
assert.equal(
  updater.pickAsset(assets, 'linux', 'x64', true).name,
  'DriverRadar_2.0.0_amd64.AppImage',
);
assert.equal(updater.pickAsset(assets, 'linux', 'x64', false).name, 'DriverRadar-2.0.0.zip');
assert.equal(updater.pickAsset([], 'win32', 'x64', true), null);

// A release with no usable asset must not be offered as an update.
assert.equal(updater.pickAsset([{ name: 'notes.txt' }], 'win32', 'x64', true), null);

console.log('updater: all checks passed');
