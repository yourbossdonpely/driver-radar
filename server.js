'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

const bus = require('./lib/bus');
const scan = require('./lib/scan');
const jobs = require('./lib/jobs');
const backup = require('./lib/backup');
const ignored = require('./lib/ignored');
const { DATA_DIR } = require('./lib/paths');
const { checkAdmin, isAdminSync } = require('./lib/admin');
const updater = require('./lib/updater');
const selfupdate = require('./lib/selfupdate');
const appSettings = require('./lib/settings');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 7788);
const VERSION = '2.1.3';
const PLATFORM = process.platform;
const IS_WINDOWS = PLATFORM === 'win32';

// A dead local server looks like "Failed to fetch" in the browser, so log any
// stray error and keep serving instead of exiting silently.
function logCrash(kind, err) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(
      path.join(DATA_DIR, 'server.err.log'),
      `[${new Date().toISOString()}] ${kind}: ${err?.stack || err}\n`,
    );
  } catch {
    /* logging must never throw */
  }
}

process.on('uncaughtException', (err) => logCrash('uncaughtException', err));
process.on('unhandledRejection', (err) => logCrash('unhandledRejection', err));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // A malformed escape (%zz) is a bad request, not a server error.
    return json(res, 400, { error: 'bad request' });
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, 'index.html')) {
    return json(res, 403, { error: 'forbidden' });
  }
  try {
    const data = await fsp.readFile(file);
    const ext = path.extname(file).toLowerCase();
    const noStore = rel === 'index.html' || ext === '.js' || ext === '.css';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': noStore ? 'no-store' : 'public, max-age=3600',
    });
    res.end(data);
  } catch {
    json(res, 404, { error: 'not found' });
  }
}

function localOnly(req) {
  const host = String(req.headers.host || '');
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host);
}

function statePayload() {
  const rows = scan.snapshot().rows.map((row) => ({
    ...row,
    ignored: ignored.isIgnored(row.id),
  }));
  return {
    scan: {
      ...scan.snapshot(),
      rows,
    },
    admin: isAdminSync(),
    jobs: jobs.listJobs(),
    version: VERSION,
    platform: PLATFORM,
    downloads: jobs.DOWNLOAD_DIR,
  };
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === 'GET' && pathname === '/api/state') {
    return json(res, 200, statePayload());
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    bus.add(res);
    res.write(`data: ${JSON.stringify({ type: 'state', data: statePayload() })}\n\n`);
    return undefined;
  }

  if (req.method === 'POST' && pathname === '/api/scan') {
    const result = await scan.scan();
    return json(res, 200, result);
  }

  if (req.method === 'GET' && pathname === '/api/ignored') {
    return json(res, 200, { ignored: ignored.listIgnored() });
  }

  if (req.method === 'POST' && pathname === '/api/ignored') {
    const body = await readBody(req);
    const rowId = body.rowId;
    if (!rowId) return json(res, 400, { error: 'rowId is required.' });
    ignored.ignore(rowId);
    return json(res, 200, { ok: true, ignored: ignored.listIgnored() });
  }

  if (req.method === 'DELETE' && pathname === '/api/ignored') {
    const body = await readBody(req);
    const rowId = body.rowId;
    if (!rowId) return json(res, 400, { error: 'rowId is required.' });
    ignored.unignore(rowId);
    return json(res, 200, { ok: true, ignored: ignored.listIgnored() });
  }

  if (req.method === 'GET' && pathname === '/api/export') {
    const s = scan.snapshot();
    const rows = s.rows || [];
    const header =
      'Device,Class,Provider,Installed Version,Installed Date,Available Version,Available Source,State,Problem,Hardware ID,Instance ID\n';
    const csv = rows
      .map((r) => {
        const escCsv = (v) => {
          if (v == null) return '';
          const s = String(v);
          if (s.includes(',') || s.includes('"') || s.includes('\n')) return `"${s.replace(/"/g, '""')}"`;
          return s;
        };
        return [
          escCsv(r.name),
          escCsv(r.classLabel),
          escCsv(r.installed?.provider),
          escCsv(r.installed?.version),
          escCsv(r.installed?.date),
          escCsv(r.latest?.version),
          escCsv(r.latest?.sourceLabel),
          escCsv(r.state),
          escCsv(r.problem),
          escCsv(r.hardwareId),
          escCsv(r.instanceId),
        ].join(',');
      })
      .join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="driverradar-scan.csv"',
    });
    res.end(header + csv);
    return undefined;
  }

  if (req.method === 'POST' && pathname === '/api/install') {
    const body = await readBody(req);
    const byId = new Map(scan.state.rows.map((row) => [row.id, row]));
    const items = [];

    for (const selection of body.items || []) {
      const row = byId.get(selection.rowId);
      if (!row || !row.latest) continue;
      items.push({
        rowId: row.id,
        name: row.name,
        hardwareId: row.hardwareId,
        instanceId: row.instanceId,
        version: row.latest.version,
        source: row.latest.source,
        kind: row.latest.downloadKind,
        catalogId: row.latest.catalogId,
        downloadUrl: row.latest.downloadUrl,
        updateId: row.latest.updateId,
        sizeBytes: row.latest.sizeBytes,
      });
    }

    if (!items.length) return json(res, 400, { error: 'No installable updates were selected.' });
    const result = await jobs.startJob({
      items,
      install: body.install !== false,
      parts: body.parts,
      restorePoint: body.restorePoint,
      backup: body.backup,
    });
    return json(res, result.error ? 409 : 200, result);
  }

  if (req.method === 'GET' && pathname === '/api/backups') {
    return json(res, 200, { dir: backup.BACKUP_DIR, backups: await backup.listBackups() });
  }

  if (req.method === 'DELETE' && pathname === '/api/backups') {
    const body = await readBody(req);
    const ok = await backup.deleteBackup(body.id);
    return json(res, ok ? 200 : 404, { ok });
  }

  if (req.method === 'GET' && pathname === '/api/rollbacks') {
    const devices = (scan.state.rows || []).map((r) => ({
      id: r.id,
      name: r.name,
      hardwareId: r.hardwareId,
      version: r.installed?.version,
    }));
    const rollbacks = await backup.findRollbacks(devices);
    return json(res, 200, { rollbacks });
  }

  if (req.method === 'GET' && pathname === '/api/backup-destination') {
    return json(res, 200, { path: backup.getBackupDir() });
  }

  if (req.method === 'POST' && pathname === '/api/backup-destination') {
    const body = await readBody(req);
    const dir = body.path;
    if (!dir || typeof dir !== 'string') {
      return json(res, 400, { error: 'path is required.' });
    }
    backup.setBackupDir(dir);
    return json(res, 200, { ok: true, path: backup.getBackupDir() });
  }

  if (req.method === 'POST' && pathname === '/api/restore') {
    const body = await readBody(req);
    const dir = backup.resolveBackup(body.id);
    if (!dir) return json(res, 400, { error: 'Unknown backup.' });
    const result = await jobs.startRestore({ dir });
    if (result.error === 'admin') return json(res, 409, result);
    if (result.error) return json(res, 400, result);
    return json(res, 200, result);
  }

  if (req.method === 'POST' && pathname === '/api/rollback') {
    const body = await readBody(req);
    const result = await jobs.startRollback({
      dir: body.dir,
      name: body.name,
      version: body.version,
      rowId: body.rowId,
    });
    if (result.error === 'admin') return json(res, 409, result);
    if (result.error) return json(res, 400, result);
    return json(res, 200, result);
  }

  if (req.method === 'POST' && pathname === '/api/cancel') {
    const body = await readBody(req);
    const ok = jobs.cancelJob(body.jobId);
    return json(res, ok ? 200 : 404, { ok });
  }

  if (req.method === 'POST' && pathname === '/api/open') {
    const body = await readBody(req);
    let target = jobs.DOWNLOAD_DIR;
    if (body.file) {
      const resolved = path.resolve(body.file);
      // Compare on a separator boundary: a plain prefix test would also accept
      // a sibling folder such as "downloads-old".
      const inside = resolved === jobs.DOWNLOAD_DIR || resolved.startsWith(jobs.DOWNLOAD_DIR + path.sep);
      if (!inside) return json(res, 403, { error: 'forbidden' });
      target = resolved;
    }
    // Windows opens Explorer; the other branches only keep a source checkout
    // usable on another OS.
    const [opener, openerArgs] = IS_WINDOWS
      ? ['explorer.exe', [target]]
      : PLATFORM === 'darwin'
        ? ['open', [target]]
        : ['xdg-open', [target]];
    const child = spawn(opener, openerArgs, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/elevate') {
    if (!IS_WINDOWS) {
      return json(res, 400, { error: 'Elevation is a Windows feature.', platform: PLATFORM });
    }
    if (isAdminSync()) {
      return json(res, 409, { error: 'This process is already running as administrator.' });
    }
    // Desktop shell: the Tauri host re-launches itself elevated on every start
    // (2.0.0), so a non-admin desktop sidebar cannot happen. If it ever does
    // (old build), this hand-off cannot work while the shell owns the port.
    if (process.env.DRIVERRADAR_DESKTOP === '1') {
      return json(res, 409, {
        error:
          'The desktop app runs as administrator by design. Close it and reopen it; Windows will ask for approval.',
      });
    }
    // Absolute path: an elevated shell may not have the user PATH that holds node.
    // Start the supervisor (not the server directly) so the elevated instance is
    // also crash-protected and "Retry now" keeps working after the hand-off.
    // --open reopens the browser once the elevated server answers.
    const nodeExe = process.execPath.replace(/'/g, "''");
    const script =
      `Start-Process -FilePath '${nodeExe}' -ArgumentList 'supervisor.js','--open' ` +
      `-WorkingDirectory '${ROOT.replace(/'/g, "''")}' -Verb RunAs -WindowStyle Hidden`;
    const child = spawn('powershell.exe', ['-NoProfile', '-Command', script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    json(res, 200, { ok: true, restarting: true });
    // Wait for the UAC prompt instead of racing it: exiting at 900 ms left the
    // UI on a dead server until the elevated instance came up.
    setTimeout(() => process.exit(0), 2500);
    return undefined;
  }

  // Self-update (2.0.0): ask GitHub for the newest release.
  if (req.method === 'GET' && pathname === '/api/update-check') {
    return json(res, 200, await updater.checkForUpdate(VERSION));
  }

  // Download progress for POST /api/update, polled by the banner while the
  // (large) installer file streams in. Reset at the start of each update.
  if (req.method === 'GET' && pathname === '/api/update-status') {
    // The result of the last install, written by the helper while the app was
    // closed. Only recent results are reported, so an old failure does not
    // nag forever.
    const last = selfupdate.readUpdateResult(DATA_DIR);
    return json(res, 200, {
      update: updateState,
      lastUpdate: last && selfupdate.isRecentResult(last) ? last : null,
    });
  }

  // App settings (auto-scan interval). Stored in data/settings.json.
  if (pathname === '/api/settings') {
    if (req.method === 'GET') return json(res, 200, { settings: appSettings.getSettings() });
    if (req.method === 'POST') {
      const body = await readBody(req);
      const next = appSettings.setSettings(body);
      armAutoScan();
      return json(res, 200, { settings: next });
    }
    return json(res, 405, { error: 'method not allowed' });
  }

  // Download the update asset and install it, then restart.
  if (req.method === 'POST' && pathname === '/api/update') {
    const info = await updater.checkForUpdate(VERSION);
    if (!info.available) return json(res, 409, { error: 'No newer release is available.' });
    if (!info.asset) return json(res, 409, { error: 'This release has no asset for your platform.' });
    const updatesDir = path.join(DATA_DIR, 'updates');
    updateState = { stage: 'downloading', name: info.asset.name, downloaded: 0, total: 0, percent: 0 };
    const downloaded = await updater.downloadUpdate(info.asset, updatesDir, (p) => {
      updateState = { ...updateState, ...p };
    });
    updateState = { ...updateState, stage: 'downloaded', verified: downloaded.verified };
    const isSetupExe = /setup\.exe$/i.test(downloaded.name);
    const isZip = /\.zip$/i.test(downloaded.name);
    // The classic Setup.exe wizard only understands --silent and installs to
    // its own default folder; the silent helper drives NSIS flags (/S /D=).
    // Never run the classic wizard through the silent path (its /S was
    // ignored and the wizard would hang the update) — hand it to the user.
    const isClassicSetup = isSetupExe && !updater.isNsisAsset(downloaded.name);
    if ((!isSetupExe && !isZip) || isClassicSetup) {
      // DMG / AppImage / DEB / MSI: downloaded to the updates folder for the
      // user to open. Nothing on macOS/Linux can be silently installed.
      return json(res, 200, { ok: true, needsOpen: true, file: downloaded.file, name: downloaded.name });
    }
    if (isSetupExe) {
      // Hand the install to a helper process and exit, so the installer never
      // runs with the app still open (NSIS aborts a silent install then, which
      // is what made /S look like it did nothing). The helper waits for this
      // process, closes the shell, creates the folder when there is no
      // previous install, runs /S with an explicit /D=, then checks the
      // version that landed and writes data/updates/last-update.json. The next
      // start reads it, so a failure is reported instead of hidden.
      const installDir = selfupdate.desktopInstallDir(ROOT);
      const args = updater.installerArgs(downloaded.name, installDir);
      const launchExe = path.join(installDir, 'driver-radar-desktop.exe');
      selfupdate.applyUpdateInBackground({
        installer: downloaded.file,
        installDir,
        // The flag the chosen installer actually understands. Only the NSIS
        // asset reaches this helper (see isClassicSetup above), so this is
        // /S with an explicit /D= folder for a fresh PC with no prior install.
        installerArgs: args,
        expectVersion: info.latest,
        launchExe,
        dataDir: DATA_DIR,
        pid: process.pid,
      });
      updateState = { ...updateState, stage: 'installing', installDir, args };
      json(res, 200, {
        ok: true,
        installing: true,
        name: downloaded.name,
        latest: info.latest,
        installDir,
        pending: true,
      });
      // Let the answer leave, then exit so the helper can run the installer.
      setTimeout(() => process.exit(0), 2500);
      return undefined;
    }
    // Portable ZIP: unpack over the running copy (data/ untouched), then exit
    // so the supervisor restarts with the new engine.
    const stage = path.join(updatesDir, `engine-${Date.now()}`);
    await fsp.mkdir(stage, { recursive: true });
    const psScript =
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${downloaded.file.replace(/'/g, "''")}', '${stage.replace(/'/g, "''")}')`;
    await new Promise((resolve, reject) => {
      const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        windowsHide: true,
      });
      c.on('error', reject);
      c.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Unpack failed (exit ${code}).`))));
    });
    const [top] = await fsp.readdir(stage).catch(() => []);
    const srcRoot = top ? path.join(stage, top) : stage;
    const SKIP = new Set(['data', 'desktop', 'dist', '.git']);
    async function copyTree(src, dst) {
      for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const from = path.join(src, entry.name);
        const to = path.join(dst, entry.name);
        if (entry.isDirectory()) {
          await fsp.mkdir(to, { recursive: true });
          await copyTree(from, to);
        } else if (entry.isFile()) {
          await fsp.mkdir(path.dirname(to), { recursive: true });
          await fsp.copyFile(from, to);
        }
      }
    }
    await copyTree(srcRoot, ROOT);
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
    json(res, 200, { ok: true, restarting: true, name: downloaded.name, latest: info.latest });
    setTimeout(() => process.exit(0), 1500);
    return undefined;
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, version: VERSION, admin: isAdminSync(), platform: PLATFORM });
  }

  return json(res, 404, { error: 'unknown endpoint' });
}

const server = http.createServer(async (req, res) => {
  if (!localOnly(req)) return json(res, 403, { error: 'local access only' });

  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
    return await serveStatic(res, url.pathname);
  } catch (err) {
    logCrash('request', err);
    if (!res.headersSent) json(res, 500, { error: err.message || String(err) });
    return undefined;
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  else socket.destroy();
});

// Progress of the last /api/update download (see /api/update-status).
let updateState = { stage: 'idle', downloaded: 0, total: 0, percent: 0 };


// Scheduled scans: when the user sets an auto-scan interval, scan quietly in
// the background on that schedule. Never overlaps a running scan or job.
let autoScanTimer = null;
function armAutoScan() {
  if (autoScanTimer) {
    clearTimeout(autoScanTimer);
    autoScanTimer = null;
  }
  const hours = Number(appSettings.getSettings().autoScanHours) || 0;
  if (!hours) return;
  const ms = hours * 60 * 60 * 1000;
  autoScanTimer = setTimeout(function tick() {
    const s = scan.snapshot();
    const busy = s.phase === 'scanning' || s.phase === 'matching' || jobs.listJobs().some((j) => j.status === 'running');
    if (!busy) scan.scan().catch(() => {});
    autoScanTimer = setTimeout(tick, ms);
    autoScanTimer.unref?.();
  }, ms);
  autoScanTimer.unref?.();
}

function listen(attempt = 0) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && attempt < 24) {
      setTimeout(() => listen(attempt + 1), 500);
    } else {
      console.error('Server error:', err.message);
      process.exit(1);
    }
  });

  server.listen(PORT, '127.0.0.1', async () => {
    await checkAdmin();
    armAutoScan();
    const url = `http://127.0.0.1:${PORT}`;
    console.log(`\n  DriverRadar running at ${url}`);
    console.log(`  Administrator: ${isAdminSync() ? 'yes' : 'no (installations disabled)'}`);
    console.log(`  Downloads: ${jobs.DOWNLOAD_DIR}\n`);

    if (process.argv.includes('--open')) {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
  });
}

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});

listen();
