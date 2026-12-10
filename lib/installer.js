'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { runPowerShell } = require('./ps');

const SEVEN_ZIP = [
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  '7z.exe',
];

function run(cmd, args, { timeout = 600000, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, cwd });
    let out = '';
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output: out });
    };
    const timer = setTimeout(() => {
      child.kill();
      done(-1);
    }, timeout);
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.stderr.on('data', (d) => {
      out += d.toString();
    });
    child.on('error', (e) => {
      out += e.message;
      done(-2);
    });
    child.on('close', (code) => done(code ?? -3));
  });
}

async function extractCab(cabPath, outDir) {
  await fsp.mkdir(outDir, { recursive: true });

  for (const exe of SEVEN_ZIP) {
    if (exe.includes('\\') && !fs.existsSync(exe)) continue;
    const res = await run(exe, ['x', '-y', '-o' + outDir, cabPath], { timeout: 600000 });
    if (res.code === 0) return { ok: true, tool: '7z', output: res.output };
  }

  // Built-in fallback.
  const res = await run('expand.exe', ['-F:*', cabPath, outDir], { timeout: 600000 });
  return { ok: res.code === 0, tool: 'expand', output: res.output };
}

async function findInf(root) {
  const found = [];
  const walk = async (dir) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.inf$/i.test(entry.name)) found.push(full);
    }
  };
  await walk(root);
  return found;
}

function readInfText(file) {
  const buf = fs.readFileSync(file);
  if (buf.length > 1 && buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le');
  const latin = buf.toString('latin1');
  // Most INFs shipped by OEMs are UTF-16LE without a BOM.
  return latin.includes('\u0000') ? buf.toString('utf16le') : latin;
}

/**
 * Normalise a hardware ID for comparison: upper case, no spaces, no revision.
 * `intelaudio\func_01&ven_10ec&dev_0274&subsys_14621474&rev_1000`
 * -> `INTELAUDIO\FUNC_01&VEN_10EC&DEV_0274&SUBSYS_14621474`
 */
function normHwid(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/&REV_[0-9A-F]*/g, '')
    .replace(/&+$/, '')
    .trim();
}

/**
 * Classify one INF against a device hardware ID.
 *   'full'    — the INF lists this exact ID (subsystem and all)
 *   'subsys'  — same chip, same subsystem (other decoration differs)
 *   'chip'    — same VEN/DEV pair only: another PC maker's board
 *   'none'    — no relation
 */
function infMatchLevel(text, hardwareId) {
  const hay = normHwid(text);
  const needle = normHwid(hardwareId);
  if (!needle) return 'none';
  if (hay.includes(needle)) return 'full';

  const pair = /(?:VEN|VID)_[0-9A-F]+&(?:DEV|PID)_[0-9A-F]+/.exec(needle)?.[0] || null;
  if (!pair || !hay.includes(pair)) return 'none';

  const subsys = /SUBSYS_[0-9A-F]+/.exec(needle)?.[0] || null;
  // No subsystem on the device ID: the chip pair is as precise as we can be.
  if (!subsys) return 'chip';
  return hay.includes(subsys) ? 'subsys' : 'chip';
}

/**
 * Confirm the extracted package actually declares this device, and return only
 * the INFs that do. Guards against installing a package published for another
 * PC maker: a Dell Realtek package lists the same chip (VEN_10EC&DEV_0274) but
 * a different SUBSYS than an MSI machine, so it stages into the driver store
 * and never binds.
 *
 * When the device ID carries a SUBSYS, only an INF that lists that SUBSYS
 * counts. A chip-only INF is never enough, even if nothing better is found —
 * that is the "installed nothing" bug from the 2.0.0 test run.
 */
async function infsMatching(root, hardwareId) {
  if (!hardwareId) return [];
  const files = await findInf(root);
  const needle = normHwid(hardwareId);
  const hasSubsys = /SUBSYS_[0-9A-F]+/.test(needle);

  const found = [];
  for (const file of files) {
    let text = '';
    try {
      text = readInfText(file);
    } catch {
      continue;
    }
    const level = infMatchLevel(text, hardwareId);
    const wanted = hasSubsys ? level === 'full' || level === 'subsys' : level !== 'none';
    if (wanted) found.push({ file, level });
  }

  // Exact ID first, then same-subsystem, then file name order for stability.
  const rank = { full: 0, subsys: 1, chip: 2, none: 3 };
  return found.sort((a, b) => rank[a.level] - rank[b.level] || a.file.localeCompare(b.file)).map((m) => m.file);
}

/**
 * Install an extracted driver package with pnputil.
 * `include` limits the install to the named INF files, so a package that also
 * carries INFs for other boards never stages those on this PC.
 */
async function installInfRoot(root, { include = null } = {}) {
  const args = ['-Root', root];
  if (Array.isArray(include) && include.length) args.push('-Include', ...include);
  const result = await runPowerShell('install-inf.ps1', args, { timeout: 900000 });
  return {
    ok: Boolean(result.ok),
    reboot: Boolean(result.reboot),
    count: result.count || 0,
    results: result.results || [],
    log: result.log || result.error || '',
  };
}

/**
 * Silent vendor installer. Only NVIDIA is opted in — everything else is
 * left to the user, because vendor setup wizards mutate a lot of state.
 */
async function runVendorInstaller(exePath, { onLog = () => {} } = {}) {
  const name = path.basename(exePath).toLowerCase();
  const args = [];
  if (name.includes('nvidia')) {
    args.push('-s', '-noreboot');
  } else if (name.includes('wifi') || name.includes('bt-') || name.includes('gfx_win') || name.includes('intel')) {
    // Intel's silent switch is -s; /qn (an MSI flag) made the installer fail.
    args.push('-s');
  } else if (name.includes('amd') || name.includes('radeon')) {
    args.push('-install');
  } else {
    return { ok: false, skipped: true, log: 'No silent install recipe for this vendor package. Run it manually.' };
  }

  onLog(`Running ${path.basename(exePath)} ${args.join(' ')}`);
  const res = await run(exePath, args, { timeout: 30 * 60 * 1000 });
  const reboot = /reboot/i.test(res.output);
  // Vendor installers write little to stdout, so an empty log with no exit
  // code is useless in the job panel. Always carry the exit code, and say
  // where the vendor's own log usually lands.
  const tail = res.output.slice(-8000);
  const log = tail
    ? `${tail}\n[vendor installer exit code: ${res.code}]`
    : `[vendor installer exit code: ${res.code}; no output captured. Check the vendor log in %TEMP% for ${path.basename(exePath)}.]`;
  return { ok: res.code === 0, reboot, code: res.code, log };
}

/**
 * Export every third-party driver package currently on the machine with
 * `pnputil /export-driver *`, so a bad update can be rolled back without
 * relying on a restore point.
 */
async function exportDrivers(outDir) {
  const result = await runPowerShell('export-drivers.ps1', ['-OutDir', outDir], { timeout: 600000 });
  return {
    ok: Boolean(result.ok),
    path: result.path || outDir,
    count: result.count || 0,
    error: result.error || null,
  };
}

async function createRestorePoint() {
  return runPowerShell('restore-point.ps1', ['-Description', `DriverRadar ${new Date().toISOString()}`], {
    timeout: 300000,
  });
}

module.exports = {
  extractCab,
  findInf,
  infsMatching,
  infMatchLevel,
  normHwid,
  installInfRoot,
  runVendorInstaller,
  createRestorePoint,
  exportDrivers,
};
