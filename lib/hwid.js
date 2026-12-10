'use strict';

/**
 * Hardware-ID matching, shared by the catalog lookup, the install gate and
 * rollback. One rule everywhere: when the device ID pins a SUBSYS, a package
 * must list that SUBSYS. The chip pair alone (VEN/DEV) is not enough, because
 * another PC maker's board uses the same chip and will never bind here.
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
 *   'full'   — the exact ID is listed
 *   'subsys' — same chip and same SUBSYS, other decoration differs
 *   'chip'   — same VEN/DEV pair only: another PC maker's board
 *   'none'   — no relation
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
  return hay.includes(subsys) ? 'subsys' : 'chip';
}

/**
 * Can this package bind to the device? True only for 'full'/'subsys' when the
 * device ID has a SUBSYS, and for any relation when it does not.
 */
function matchesDevice(text, hardwareId) {
  const level = infMatchLevel(text, hardwareId);
  if (level === 'none') return false;
  if (!hasSubsystem(hardwareId)) return true;
  return level === 'full' || level === 'subsys';
}

module.exports = { normHwid, chipPair, subsystem, hasSubsystem, infMatchLevel, matchesDevice };
