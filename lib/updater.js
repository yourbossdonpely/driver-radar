'use strict';

/**
 * Self-update: ask GitHub for the newest release and offer the right asset.
 *
 * DriverRadar ships three kinds of asset per release:
 *   1. The native desktop installer (Tauri NSIS on Windows, DMG on macOS,
 *      AppImage on Linux) — installed by the user or by /api/update.
 *   2. The classic Windows Setup.exe wizard.
 *   3. The portable ZIP (plain files, works anywhere Node runs).
 *
 * The desktop shell runs the engine from the NSIS install; the portable ZIP
 * runs wherever it is extracted. pickAsset() chooses by platform + mode.
 */

const { compareVersions } = require('./util');

const API_URL = 'https://api.github.com/repos/yourbossdonpely/driver-radar/releases/latest';

/** "v2.0.0" -> "2.0.0". Null for anything that is not a version tag. */
function parseTag(tag) {
  if (!tag) return null;
  const m = String(tag).trim().match(/^v?(\d+(?:\.\d+)*)$/i);
  return m ? m[1] : null;
}

/** True when candidate is a strictly newer version than current. */
function isNewer(candidate, current) {
  if (!parseTag(candidate) || !parseTag(current)) return false;
  return compareVersions(parseTag(candidate), parseTag(current)) > 0;
}

/**
 * Pick the asset to download for this machine.
 * desktop=true prefers the native desktop installer; false prefers the ZIP.
 */
function pickAsset(assets, platform = process.platform, arch = process.arch, desktop = false) {
  const list = Array.isArray(assets) ? assets : [];
  const name = (a) => String(a?.name || '');
  const byExt = (ext) => list.find((a) => name(a).toLowerCase().endsWith(ext)) || null;

  const on = (substrs) => (a) => substrs.every((s) => name(a).toLowerCase().includes(s));

  if (desktop && platform === 'win32') {
    return (
      list.find((a) => /setup\.exe$/i.test(name(a)) && on(['x64'])(a)) ||
      list.find((a) => /setup\.exe$/i.test(name(a))) ||
      null
    );
  }
  if (desktop && platform === 'darwin') {
    return list.find((a) => /\.dmg$/i.test(name(a))) || null;
  }
  if (desktop && platform === 'linux') {
    return (
      list.find((a) => /\.appimage$/i.test(name(a))) ||
      list.find((a) => /\.deb$/i.test(name(a))) ||
      null
    );
  }
  // Portable (or no native installer matched): the portable ZIP.
  return byExt('.zip');
}

/** Desktop mode: the engine runs inside the Tauri bundle (DRIVERRADAR_DESKTOP). */
function isDesktop() {
  return process.env.DRIVERRADAR_DESKTOP === '1';
}

/**
 * Fetch the newest GitHub Release and shape the answer for the UI.
 * Returns { current, latest, available, releaseUrl, asset } never throws.
 */
async function checkForUpdate(currentVersion) {
  const current = parseTag(currentVersion);
  try {
    const res = await fetch(API_URL, {
      headers: { 'User-Agent': 'DriverRadar', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { current, latest: null, available: false, releaseUrl: null, asset: null };
    const release = await res.json();
    const latest = parseTag(release.tag_name);
    const asset = pickAsset(release.assets || [], process.platform, process.arch, isDesktop());
    const available = Boolean(latest && isNewer(latest, current));
    return {
      current,
      latest,
      available,
      releaseUrl: release.html_url || null,
      asset: asset ? { name: asset.name, url: asset.browser_download_url || null } : null,
    };
  } catch {
    return { current, latest: null, available: false, releaseUrl: null, asset: null };
  }
}

/**
 * Download the update asset into dir. Returns { file, name, bytes }.
 */
async function downloadUpdate(asset, dir) {
  const fs = require('node:fs');
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  if (!asset?.url) throw new Error('No update asset was published for this platform.');
  const name = path.basename(new URL(asset.url).pathname) || 'update.bin';
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  const res = await fetch(asset.url, {
    headers: { 'User-Agent': 'DriverRadar' },
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`Update download failed (HTTP ${res.status}).`);
  const fh = await fsp.open(file, 'w');
  try {
    for await (const chunk of res.body) await fh.write(chunk);
  } finally {
    await fh.close();
  }
  const bytes = fs.statSync(file).size;
  if (!bytes) throw new Error('Update download was empty.');
  return { file, name, bytes };
}

module.exports = { parseTag, isNewer, pickAsset, isDesktop, checkForUpdate, downloadUpdate, API_URL };
