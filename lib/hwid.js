'use strict';

/**
 * Hardware-ID matching, shared by the catalog lookup, the install gate and
 * rollback. One rule everywhere: when the device ID pins a SUBSYS, a package
 * must either list that SUBSYS or list the full ID without any SUBSYS
 * segment (a generic driver, which Windows binds via compatible IDs). A
 * package that pins a DIFFERENT subsystem is another PC maker's board: the
 * chip pair alone (VEN/DEV) is not enough there, because it will never bind.
 *
 * Real failure: a Dell Realtek audio package (SUBSYS_1028…) was offered to an
 * MSI laptop (SUBSYS_1462…), staged 7 packages and changed nothing.
 */

/** Upper case, no spaces, no revision: `…&SUBSYS_14621474&REV_1000` -> `…&SUBSYS_14621474`. */
function normHwid(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/&REV_[0-9A-F]*/g, '')
    .replace(/&+$/, '')
    .trim();
}

function chipPair(value) {
  return /(?:VEN|VID)_[0-9A-F]+&(?:DEV|PID)_[0-9A-F]+/.exec(normHwid(value))?.[0] || null;
}

function subsystem(value) {
  return /SUBSYS_[0-9A-F]+/.exec(normHwid(value))?.[0] || null;
}

function hasSubsystem(value) {
  return Boolean(subsystem(value));
}

/**
 * Classify a package's text (an INF, or a list of IDs) against a device ID.
 *   'full'    — the exact ID is listed
 *   'subsys'  — same chip and same SUBSYS, other decoration differs
 *   'generic' — the full ID with its SUBSYS segment removed, listed as a
 *               complete ID. Windows binds this through the device's
 *               compatible IDs (Intel's generic SST/Realtek INFs do this),
 *               so it works on any board with this chip.
 *   'chip'    — same VEN/DEV pair only, and the INF pins a different SUBSYS:
 *               another PC maker's board. Windows cannot bind it here.
 *   'none'    — no relation
 */
function infMatchLevel(text, hardwareId) {
  const hay = normHwid(text);
  const needle = normHwid(hardwareId);
  if (!needle) return 'none';
  if (hay.includes(needle)) return 'full';

  const pair = chipPair(needle);
  if (!pair || !hay.includes(pair)) return 'none';

  const subsys = subsystem(needle);
  if (!subsys) return 'chip';
  if (hay.includes(subsys)) return 'subsys';

  const bare = needle.replace(`&${subsys}`, '');
  let idx = hay.indexOf(bare);
  while (idx !== -1) {
    // Complete ID, not a prefix of another board's ID: what follows must
    // not continue this ID with '&SUBSYS_…'.
    if (hay[idx + bare.length] !== '&') return 'generic';
    idx = hay.indexOf(bare, idx + 1);
  }
  return 'chip';
}

/**
 * Can this package bind to the device? True for 'full'/'subsys'/'generic'
 * (a generic INF binds through compatible IDs), and for any relation when
 * the device ID has no SUBSYS to pin.
 */
function matchesDevice(text, hardwareId) {
  const level = infMatchLevel(text, hardwareId);
  if (level === 'none') return false;
  if (!hasSubsystem(hardwareId)) return true;
  return level === 'full' || level === 'subsys' || level === 'generic';
}

module.exports = { normHwid, chipPair, subsystem, hasSubsystem, infMatchLevel, matchesDevice };
