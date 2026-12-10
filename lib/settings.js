'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { DATA_DIR } = require('./paths');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

// Auto-scan: 0 = off, otherwise hours between scans (6, 12, 24, 168…).
const DEFAULTS = { autoScanHours: 0 };

let settings = { ...DEFAULTS };

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') settings = { ...DEFAULTS, ...raw };
  } catch {
    /* first run — defaults */
  }
  return getSettings();
}

function getSettings() {
  return { ...settings };
}

function setSettings(patch = {}) {
  const hours = Number(patch.autoScanHours);
  if (Number.isFinite(hours)) {
    settings.autoScanHours = Math.min(24 * 30, Math.max(0, Math.floor(hours)));
  }
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  } catch {
    /* best-effort persistence */
  }
  return getSettings();
}

loadSettings();

module.exports = { getSettings, setSettings, loadSettings, DEFAULTS };
