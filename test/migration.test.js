import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database } from '../src/db.js';

class V1 extends Database {
  static MIGRATIONS = [Database.MIGRATIONS[0]];
}

test('migration 2: copy state from the old media columns, key id default for encrypted rows', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'backup-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'backup.db');
  const old = new V1(path);
  const ins = old.raw.prepare("INSERT INTO backups (id, source, status, trigger, created_by, started_at, encrypted, media_id, media_error) VALUES (?, 'app', ?, 'manual', 'x', 1, ?, ?, ?)");
  ins.run('bk_stored', 'ok', 1, 'm1', null);
  ins.run('bk_failed', 'ok', 0, null, 'atc-media responded 503');
  ins.run('bk_none', 'ok', 0, null, null);
  ins.run('bk_broken', 'failed', 0, null, 'x');
  old.close();
  const db = new Database(path);
  t.after(() => db.close());
  assert.equal(db.schemaVersion, 3);
  assert.deepEqual(db.raw.prepare('SELECT DISTINCT authenticated FROM backups').all().map((r) => r.authenticated), [1], 'records this service made itself are vouched for');
  const rows = Object.fromEntries(db.raw.prepare('SELECT id, copy_status, copy_attempts, copy_next_at, key_id FROM backups').all().map((r) => [r.id, [r.copy_status, r.copy_attempts, r.copy_next_at, r.key_id]]));
  assert.deepEqual(rows, {
    bk_stored: ['stored', 1, null, 'default'],
    bk_failed: ['pending', 1, 0, null],
    bk_none: [null, 0, null, null],
    bk_broken: [null, 0, null, null],
  });
});
