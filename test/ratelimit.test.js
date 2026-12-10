'use strict';

/* The update check must keep working when GitHub's API rate limit is hit.
 * Real problem: without a token the REST API answers 403 on a shared IP, and
 * the old code reported "no update", so the banner never appeared and the app
 * looked up to date. It also must never fail silently: checkFailed + reason.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const updater = require('../lib/updater');

async function main() {
  // Tag from the release page redirect.
  assert.equal(
    updater.parseLatestTagFromLocation('https://github.com/yourbossdonpely/driver-radar/releases/tag/v2.1.1'),
    '2.1.1',
  );
  assert.equal(updater.parseLatestTagFromLocation('/yourbossdonpely/driver-radar/releases/tag/2.1.1'), '2.1.1');
  assert.equal(updater.parseLatestTagFromLocation('https://github.com/x/y/releases/tag/not-a-version'), null);
  assert.equal(updater.parseLatestTagFromLocation(''), null);

  // Asset names tried without the API, best first.
  assert.deepEqual(updater.assetCandidates('2.1.1', 'win32', 'x64', true), [
    'DriverRadar_2.1.1_x64-setup.exe',
    'DriverRadar-2.1.1-windows-x64-setup.exe',
  ]);
  assert.deepEqual(updater.assetCandidates('2.1.1', 'win32', 'x64', false), ['DriverRadar-2.1.1.zip']);
  assert.deepEqual(updater.assetCandidates('2.1.1', 'darwin', 'arm64', true), [
    'DriverRadar_2.1.1_aarch64.dmg',
    'DriverRadar_2.1.1_x64.dmg',
  ]);
  assert.equal(updater.assetCandidates('2.1.1', 'linux', 'x64', true)[0], 'DriverRadar_2.1.1_amd64.AppImage');
  assert.equal(
    updater.downloadUrlFor('v2.1.1', 'DriverRadar-2.1.1.zip'),
    'https://github.com/yourbossdonpely/driver-radar/releases/download/v2.1.1/DriverRadar-2.1.1.zip',
  );

  // --- fallback and failure behaviour, with fetch stubbed ---
  const realFetch = global.fetch;
  const cacheFile = path.join(__dirname, '..', 'data', 'update-cache.json');
  const savedCache = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf8') : null;
  const cleanup = () => {
    if (savedCache === null) {
      try {
        fs.unlinkSync(cacheFile);
      } catch {
        /* already gone */
      }
    } else {
      fs.writeFileSync(cacheFile, savedCache);
    }
    global.fetch = realFetch;
  };

  try {
    try {
      fs.unlinkSync(cacheFile);
    } catch {
      /* no cache */
    }

    // 1. API rate limited -> release page + asset probe still finds the update.
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('api.github.com')) {
        return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/releases/latest')) {
        return new Response('', { status: 302, headers: { location: 'https://github.com/o/r/releases/tag/v2.1.1' } });
      }
      if (u.includes('/download/')) {
        // Only the LATEST version's asset exists in the new release. Probing
        // with the current version's file names (the old bug) must 404.
        const exists = u.includes('/download/v2.1.1/DriverRadar-2.1.1');
        return new Response('', { status: exists ? 200 : 404 });
      }
      return new Response('', { status: 404 });
    };
    const web = await updater.checkForUpdate('2.1.0');
    assert.equal(web.checkFailed, false, 'web fallback is not a failed check');
    assert.equal(web.available, true, 'update found without the API');
    assert.equal(web.latest, '2.1.1');
    assert.equal(web.source, 'web');
    assert.ok(web.asset && web.asset.url.includes('/download/v2.1.1/'), 'asset url built from the release page');
    assert.ok(web.asset.name.includes('2.1.1'), 'probed asset is the new release file, not the current version file');
    assert.ok(fs.existsSync(cacheFile), 'a good answer is cached');

    // 2. Everything blocked, but a saved answer exists -> use it, say it is old.
    global.fetch = async () => {
      throw new Error('network down');
    };
    const cached = await updater.checkForUpdate('2.1.0');
    assert.equal(cached.available, true, 'cached answer still offers the update');
    assert.equal(cached.stale, true, 'cached answer is marked stale');
    assert.equal(cached.checkFailed, false);

    // 3. Everything blocked, no cache -> checkFailed with a reason, not silent.
    try {
      fs.unlinkSync(cacheFile);
    } catch {
      /* no cache */
    }
    const failed = await updater.checkForUpdate('2.1.0');
    assert.equal(failed.checkFailed, true, 'a check that could not run is reported');
    assert.equal(failed.available, false);
    assert.ok(failed.reason && failed.reason.length > 20, 'reason explains the failure');

    // 4. Nothing to do when the build is current.
    global.fetch = async (url) => {
      const u = String(url);
      if (u.includes('api.github.com')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v2.1.1',
            html_url: 'https://github.com/o/r/releases/tag/v2.1.1',
            body: 'notes',
            assets: [{ name: 'DriverRadar-2.1.1.zip', browser_download_url: 'https://x/y.zip' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 404 });
    };
    const current = await updater.checkForUpdate('2.1.1');
    assert.equal(current.available, false);
    assert.equal(current.checkFailed, false, 'an up-to-date build is not a failure');
  } finally {
    cleanup();
  }

  console.log('ratelimit: fallback + honest failure passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
