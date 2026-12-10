'use strict';

// TDD for the 1.5.2 -> 2.0.0 bug fixes.
// 1. "Backup to:" never took effect: BACKUP_DIR was frozen at module load.
// 2. Admin status was cached once at startup, so a re-elevated server still
//    reported non-admin and driver installs kept failing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const backup = require('../lib/backup');
const admin = require('../lib/admin');

// 1. BACKUP_DIR must reflect the setter.
const before = backup.BACKUP_DIR;
const tmp = path.join(require('node:os').tmpdir(), 'dr-test-backup');
backup.setBackupDir(tmp);
assert.equal(backup.BACKUP_DIR, tmp);
assert.equal(backup.getBackupDir(), tmp);
backup.setBackupDir(before); // restore for other tests/users
assert.equal(backup.BACKUP_DIR, before);

// 2. admin must expose a refresh that jobs call before deciding to install.
assert.equal(typeof admin.checkAdmin, 'function');
assert.equal(typeof admin.isAdminSync, 'function');
assert.equal(typeof admin.refreshAdmin, 'function');

// jobs.js must refresh admin before gating installs (regression guard).
const jobsSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'jobs.js'), 'utf8');
assert.ok(
  /refreshAdmin/.test(jobsSrc),
  'jobs.js must call refreshAdmin() before installing',
);

// server.js elevate must work for the supervisor-based portable launch:
// it should hand over and let the UI reconnect (longer clean-exit window).
const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert.ok(
  /supervisor\.js/.test(serverSrc),
  'server.js elevate must start the supervisor (crash-protected hand-off)',
);

// Updater endpoints must exist (self-update feature, 2.0.0).
assert.ok(/\/api\/update-check/.test(serverSrc), 'GET /api/update-check missing');
assert.ok(/\/api\/update\b/.test(serverSrc), 'POST /api/update missing');

console.log('regressions: all checks passed');
