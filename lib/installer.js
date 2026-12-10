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

const hwid = require('./hwid');
const { normHwid, infMatchLevel } = hwid;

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

  const found = [];
  for (const file of files) {
    let text = '';
    try {
      text = readInfText(file);
    } catch {
      continue;
    }
    if (hwid.matchesDevice(text, hardwareId)) {
      found.push({ file, level: infMatchLevel(text, hardwareId) });
    }
  }

  // Exact ID first, then same-subsystem, then generic (no SUBSYS segment),
  // then file name order for stability.
  const rank = { full: 0, subsys: 1, generic: 2, chip: 3, none: 4 };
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
 * Open a vendor package (EXE/SFX, CAB, ZIP) into a temp folder and report
 * whether any INF inside can bind to this device.
 *
 * A vendor setup program that carries no matching INF cannot do anything for
 * this PC, so it is refused before it runs and changes settings. When the
 * package cannot be opened at all (unknown format, no 7-Zip), the answer is
 * 'unknown' and the caller lets it run, then checks the result on the device.
 */
async function packageMatchesDevice(packagePath, hardwareId) {
  if (!hardwareId) return { status: 'unknown', reason: 'No hardware ID to check.' };
  const outDir = path.join(
    path.dirname(packagePath),
    `.inspect-${path.basename(packagePath).replace(/[^a-z0-9]+/gi, '_').slice(0, 40)}-${Date.now()}`,
  );
  try {
    const extracted = await extractCab(packagePath, outDir);
    if (!extracted.ok) return { status: 'unknown', reason: 'The package could not be opened.' };
    const infs = await findInf(outDir);
    if (!infs.length) return { status: 'unknown', reason: 'The package carries no INF files.' };
    const matches = await infsMatching(outDir, hardwareId);
    if (!matches.length) {
      return {
        status: 'rejected',
        reason: `The package carries ${infs.length} INF file${infs.length === 1 ? '' : 's'}, but none lists this PC's hardware ID`,
        infs: infs.length,
      };
    }
    return { status: 'match', matches: matches.length, infs: infs.length };
  } finally {
    await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Driver version Windows reports for a device instance, or null.
 * Used to confirm a package actually bound to the device it was meant for.
 */
async function deviceDriverVersion(instanceId) {
  if (!instanceId) return null;
  const res = await runPowerShellInline(
    `$v = (Get-PnpDeviceProperty -InstanceId '${String(instanceId).replace(/'/g, "''")}' ` +
      `-KeyName 'DEVPKEY_Device_DriverVersion' -ErrorAction SilentlyContinue).Data; if ($v) { $v }`,
  );
  const m = /\d+(?:\.\d+)+/.exec(res);
  return m ? m[0] : null;
}

/** Run a short PowerShell snippet and return its stdout. Never throws. */
function runPowerShellInline(script, timeout = 60000) {
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
    });
    let out = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve(out);
    }, timeout);
    child.stdout.on('data', (d) => {
      out += d.toString();
    });
    child.on('error', () => resolve(''));
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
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
  packageMatchesDevice,
  deviceDriverVersion,
  runPowerShellInline,
  installInfRoot,
  runVendorInstaller,
  createRestorePoint,
  exportDrivers,
};
