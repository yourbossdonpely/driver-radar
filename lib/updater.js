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

const fs = require('node:fs');
const path = require('node:path');
const { compareVersions } = require('./util');
const { DATA_DIR } = require('./paths');

const REPO = 'yourbossdonpely/driver-radar';
const API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
// The HTML release page is not part of the API, so it has no rate limit. It
// redirects to /releases/tag/<version>, which is all we need to know.
const RELEASES_LATEST = `https://github.com/${REPO}/releases/latest`;
const DOWNLOAD_BASE = `https://github.com/${REPO}/releases/download`;
const CACHE_FILE = path.join(DATA_DIR, 'update-cache.json');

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
    // NSIS asset only. The classic Setup.exe wizard is a different installer
    // with a different silent flag (--silent, no /D= folder): picking it for
    // a silent self-update launched it with /S, which it ignores, so the
    // wizard sat on screen and the update timed out. Users who want the
    // classic wizard can still download it from the release page by hand.
    return list.find((a) => isNsisAsset(name(a))) || null;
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

/** "https://github.com/o/r/releases/tag/v2.1.1" -> "2.1.1". */
function parseLatestTagFromLocation(location) {
  const m = /\/releases\/tag\/([^/?#]+)/.exec(String(location || ''));
  return m ? parseTag(decodeURIComponent(m[1])) : null;
}

/**
 * Possible asset file names for a version, best first. This is the fallback
 * when the API cannot be used: GitHub's download URLs are regular web URLs,
 * so a HEAD request can tell us which name exists.
 */
function assetCandidates(version, platform = process.platform, arch = process.arch, desktop = false) {
  const v = parseTag(version) || String(version || '');
  if (!v) return [];
  if (desktop && platform === 'win32') {
    return [`DriverRadar_${v}_x64-setup.exe`, `DriverRadar-${v}-windows-x64-setup.exe`];
  }
  if (desktop && platform === 'darwin') {
    return arch === 'arm64'
      ? [`DriverRadar_${v}_aarch64.dmg`, `DriverRadar_${v}_x64.dmg`]
      : [`DriverRadar_${v}_x64.dmg`, `DriverRadar_${v}_aarch64.dmg`];
  }
  if (desktop && platform === 'linux') {
    return [`DriverRadar_${v}_amd64.AppImage`, `DriverRadar-${v}-amd64.AppImage`, `DriverRadar_${v}_amd64.deb`];
  }
  return [`DriverRadar-${v}.zip`];
}

function downloadUrlFor(version, name) {
  return `${DOWNLOAD_BASE}/v${parseTag(version) || version}/${encodeURIComponent(name)}`;
}

/** Newest tag from the release page redirect. Null when it cannot be read. */
async function latestTagFromRedirect() {
  for (const opts of [{ redirect: 'manual' }, { redirect: 'follow' }]) {
    try {
      const res = await fetch(RELEASES_LATEST, {
        headers: { 'User-Agent': 'DriverRadar' },
        signal: AbortSignal.timeout(15000),
        ...opts,
      });
      const fromLocation = parseLatestTagFromLocation(res.headers.get('location'));
      if (fromLocation) return fromLocation;
      const fromUrl = parseLatestTagFromLocation(res.url);
      if (fromUrl) return fromUrl;
    } catch {
      /* try the next mode */
    }
  }
  return null;
}

/** First candidate asset name that exists on the release page. */
async function probeAsset(version, candidates) {
  for (const name of candidates) {
    const url = downloadUrlFor(version, name);
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        redirect: 'follow',
        headers: { 'User-Agent': 'DriverRadar' },
        signal: AbortSignal.timeout(20000),
      });
      if (res.ok) return { name, url };
    } catch {
      /* try the next name */
    }
  }
  return null;
}

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (raw && raw.latest) return raw;
  } catch {
    /* no cache yet */
  }
  return null;
}

function writeCache(entry) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ ...entry, checkedAt: new Date().toISOString() }, null, 2));
  } catch {
    /* best effort */
  }
}

function shape(current, latest, { releaseUrl, notes, asset, source, stale }) {
  const available = Boolean(latest && isNewer(latest, current));
  return {
    current,
    latest,
    available,
    releaseUrl: releaseUrl || null,
    notes: notes || '',
    asset: asset ? { name: asset.name, url: asset.url || null, digest: asset.digest || null } : null,
    checkFailed: false,
    reason: null,
    source: source || 'api',
    stale: Boolean(stale),
  };
}

/**
 * Fetch the newest release and shape the answer for the UI. Never throws.
 *
 * Three sources, in order:
 *   1. the REST API (rate limited to a low quota per IP without a token)
 *   2. the HTML release page redirect + a HEAD probe for the asset name
 *   3. the last good answer, saved on disk
 * When all three fail, checkFailed is true with a reason, so the UI can say
 * "could not check" instead of hiding the banner and looking up to date.
 */
async function checkForUpdate(currentVersion) {
  const current = parseTag(currentVersion);
  const platform = process.platform;
  const arch = process.arch;
  const desktop = isDesktop();
  // NOTE: probe candidates must be built from the LATEST version once it is
  // known (below), not from `current` — asset file names carry the release
  // version, so probing the new release with the old version's file names
  // always 404s and the web fallback reported "update available, no asset".

  // 1. REST API.
  try {
    const res = await fetch(API_URL, { headers: apiHeaders(), signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      const release = await res.json();
      const latest = parseTag(release.tag_name);
      const asset = pickAsset(release.assets || [], platform, arch, desktop);
      const result = shape(current, latest, {
        releaseUrl: release.html_url,
        notes: notesExcerpt(release.body),
        asset: asset ? { name: asset.name, url: asset.browser_download_url, digest: asset.digest } : null,
        source: 'api',
      });
      writeCache({
        latest,
        releaseUrl: result.releaseUrl,
        notes: result.notes,
        asset: result.asset,
        assetPlatform: `${platform}-${arch}-${desktop ? 'desktop' : 'portable'}`,
        source: 'api',
      });
      return result;
    }
  } catch {
    /* fall through to the web page */
  }

  // 2. Release page redirect + asset probe. No API, no rate limit.
  const cached = readCache();
  try {
    const latest = await latestTagFromRedirect();
    if (latest) {
      const cachedAsset = cached?.asset && cached.latest === latest ? cached.asset : null;
      const fresh = cachedAsset ? { name: cachedAsset.name, url: cachedAsset.url, digest: cachedAsset.digest } : null;
      const found = fresh || (await probeAsset(latest, assetCandidates(latest, platform, arch, desktop)));
      const result = shape(current, latest, {
        releaseUrl: `https://github.com/${REPO}/releases/tag/v${latest}`,
        notes: cached?.latest === latest ? cached.notes : '',
        asset: found,
        source: 'web',
      });
      if (result.available) {
        writeCache({
          latest,
          releaseUrl: result.releaseUrl,
          notes: result.notes,
          asset: result.asset,
          assetPlatform: `${platform}-${arch}-${desktop ? 'desktop' : 'portable'}`,
          source: 'web',
        });
      }
      return result;
    }
  } catch {
    /* fall through to the cache */
  }

  // 3. Last good answer.
  if (cached?.latest) {
    const asset = cached.asset || null;
    return { ...shape(current, cached.latest, {
      releaseUrl: cached.releaseUrl,
      notes: cached.notes,
      asset,
      source: cached.source || 'cache',
      stale: true,
    }), checkedAt: cached.checkedAt || null };
  }

  return {
    current,
    latest: null,
    available: false,
    releaseUrl: null,
    notes: '',
    asset: null,
    checkFailed: true,
    reason: 'GitHub could not be reached for the update check. It may be busy or limiting requests from this network.',
    source: 'none',
    stale: false,
  };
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
  parseLatestTagFromLocation,
  assetCandidates,
  downloadUrlFor,
  latestTagFromRedirect,
  probeAsset,
  readCache,
  writeCache,
  API_URL,
  RELEASES_LATEST,
  REPO,
};
