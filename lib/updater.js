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
 * GitHub token for API calls, when the user provides one. Without it, GitHub
 * limits unauthenticated requests to a low hourly quota per IP address, and
 * the update check silently reports "no update" once that quota is spent
 * (seen in testing: a shared office/NAT IP hit the limit).
 */
function githubToken() {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

function apiHeaders() {
  const headers = { 'User-Agent': 'DriverRadar', Accept: 'application/vnd.github+json' };
  const token = githubToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

/** Release notes as plain short text, for the update banner. */
function notesExcerpt(body, max = 280) {
  const text = String(body || '')
    .replace(/[#>*`_\[\]()!-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
}

/**
 * Args to run an installer silently, by asset kind. The Tauri NSIS installer
 * takes /S; the classic C# Setup.exe only understands --silent (its /S was
 * ignored, so a classic-Setup update would have shown a wizard and hung).
 * NSIS also needs an explicit /D= install folder: with the default folder it
 * silently aborts on a fresh PC (seen in testing), while /D=<folder> works.
 */
function installerArgs(assetName, installDir) {
  const name = String(assetName || '').toLowerCase();
  if (name.endsWith('.msi')) return ['/qn', '/norestart'];
  if (/windows-x64-setup\.exe$/.test(name) || /_x64-setup\.exe$/.test(name)) {
    const args = ['/S'];
    if (installDir) args.push(`/D=${installDir}`);
    return args;
  }
  if (name.endsWith('setup.exe')) return ['--silent'];
  return ['/S'];
}

/** True for the Tauri NSIS asset (the one that takes /S /D=). */
function isNsisAsset(assetName) {
  return /windows-x64-setup\.exe$|_x64-setup\.exe$/i.test(String(assetName || ''));
}

/**
 * Fetch the newest GitHub Release and shape the answer for the UI.
 * Returns { current, latest, available, releaseUrl, asset } never throws.
 */
async function checkForUpdate(currentVersion) {
  const current = parseTag(currentVersion);
  try {
    const res = await fetch(API_URL, {
      headers: apiHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { current, latest: null, available: false, releaseUrl: null, asset: null, notes: '' };
    const release = await res.json();
    const latest = parseTag(release.tag_name);
    const asset = pickAsset(release.assets || [], process.platform, process.arch, isDesktop());
    const available = Boolean(latest && isNewer(latest, current));
    return {
      current,
      latest,
      available,
      releaseUrl: release.html_url || null,
      notes: notesExcerpt(release.body),
      asset: asset
        ? { name: asset.name, url: asset.browser_download_url || null, digest: asset.digest || null }
        : null,
    };
  } catch {
    return { current, latest: null, available: false, releaseUrl: null, asset: null, notes: '' };
  }
}

/**
 * Download the update asset into dir. Returns { file, name, bytes }.
 * When the release carries a SHA-256 digest for the asset, the file is
 * verified before it is returned — a truncated or swapped download never
 * reaches the installer. onProgress({downloaded, total, percent}) is called
 * as bytes arrive, so the UI can show real progress.
 */
async function downloadUpdate(asset, dir, onProgress) {
  const fs = require('node:fs');
  const fsp = require('node:fs/promises');
  const path = require('node:path');
  const crypto = require('node:crypto');
  if (!asset?.url) throw new Error('No update asset was published for this platform.');
  const name = decodeURIComponent(path.basename(new URL(asset.url).pathname)) || 'update.bin';
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  const res = await fetch(asset.url, {
    headers: { 'User-Agent': 'DriverRadar' },
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`Update download failed (HTTP ${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  const hash = crypto.createHash('sha256');
  let downloaded = 0;
  const fh = await fsp.open(file, 'w');
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      downloaded += chunk.length;
      await fh.write(chunk);
      if (typeof onProgress === 'function') {
        onProgress({ downloaded, total, percent: total ? Math.round((downloaded / total) * 100) : 0 });
      }
    }
  } finally {
    await fh.close();
  }
  const bytes = fs.statSync(file).size;
  if (!bytes) throw new Error('Update download was empty.');
  // GitHub asset digests look like "sha256:<hex>".
  const digest = String(asset.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();
  if (digest) {
    const actual = hash.digest('hex').toLowerCase();
    if (actual !== digest) {
      await fsp.rm(file, { force: true }).catch(() => {});
      throw new Error('Update download failed its SHA-256 check. The file was removed; nothing was installed.');
    }
  }
  return { file, name, bytes, verified: Boolean(digest) };
}

module.exports = {
  parseTag,
  isNewer,
  pickAsset,
  isDesktop,
  checkForUpdate,
  downloadUpdate,
  installerArgs,
  isNsisAsset,
  notesExcerpt,
  githubToken,
  API_URL,
};
