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

// The classic Setup.exe wizard must never be picked for a silent desktop
// update: it ignores /S (only --silent works) and installs to its own folder.
// With only the classic asset present the answer is null, not the wizard.
assert.equal(
  updater.pickAsset([{ name: 'DriverRadar-2.1.0-Setup.exe' }], 'win32', 'x64', true),
  null,
  'classic Setup.exe is not a silent-update asset',
);

// Silent-install flags differ per installer kind (2.1.0): NSIS takes /S plus
// an explicit /D= folder; the classic Setup.exe only understands --silent.
assert.deepEqual(updater.installerArgs('DriverRadar_2.1.0_x64-setup.exe', 'C:\\App\\DriverRadar'), [
  '/S',
  '/D=C:\\App\\DriverRadar',
]);
assert.deepEqual(updater.installerArgs('DriverRadar_2.1.0_x64-setup.exe', null), ['/S']);
assert.deepEqual(updater.installerArgs('DriverRadar-2.1.0-Setup.exe', 'C:\\App'), ['--silent']);
assert.deepEqual(updater.installerArgs('DriverRadar-2.1.0.msi', null), ['/qn', '/norestart']);
assert.equal(updater.isNsisAsset('DriverRadar_2.1.0_x64-setup.exe'), true);
assert.equal(updater.isNsisAsset('DriverRadar-2.1.0-Setup.exe'), false);

// Release-notes excerpt: plain, short, markdown-free.
const excerpt = updater.notesExcerpt('# 2.1.0\n\n- **Faster** scans\n- Bug fixes');
assert.ok(excerpt.length <= 280 && !excerpt.includes('#') && excerpt.includes('Faster'));
assert.equal(updater.notesExcerpt(''), '');

// GitHub token: env-only, never hardcoded.
assert.equal(updater.githubToken(), process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '');

console.log('updater: all checks passed');
