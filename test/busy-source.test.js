import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Config } from '../src/config.js';
import { BackupService } from '../src/domain/backup-service.js';
import { manualClock, testService, workspace } from './helpers.js';

/** Fill a database and commit to it between any two copy steps until stopped. @param {DatabaseSync} db */
function busy(db) {
  db.exec('CREATE TABLE big (b BLOB); BEGIN');
  const ins = db.prepare('INSERT INTO big VALUES (randomblob(4000))');
  for (let i = 0; i < 400; i++) ins.run();
  db.exec('COMMIT');
  let on = true;
  let writes = 0;
  const loop = () => { if (!on) return; try { ins.run(); writes += 1; } catch { /* locked for a moment */ } setImmediate(loop); };
  loop();
  return { stop: () => { on = false; return writes; } };
}

test('backup: a source written to all the time is copied from one snapshot instead of starting over with every commit', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const { service } = testService(w.dir, { PAGES_PER_STEP: '5', BACKUP_TIMEOUT_MS: '8000' });
  const writer = busy(w.live.app);
  const row = await service.run('app', { trigger: 'manual', by: 'x' });
  assert.ok(writer.stop() > 5, 'the owner kept writing during the copy');
  assert.equal(row.status, 'ok', row.error ?? '');
  const copy = new DatabaseSync(service.pathOf(row), { readOnly: true });
  assert.ok(Number(copy.prepare('SELECT COUNT(*) AS n FROM big').get()?.n) >= 400);
  copy.close();
  w.live.app.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  w.live.app.exec("INSERT INTO items (name) VALUES ('the snapshot was released')");
});

test('backup: one that cannot finish is ended by BACKUP_TIMEOUT_MS, says so, leaves nothing behind and lets the queue go on', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const { service } = testService(w.dir, { PAGES_PER_STEP: '1' });
  service.config = new Config({ ...service.config, sources: [...service.config.sources], schedule: { ...service.config.schedule, timeoutMs: 20 } }); // below the configurable minimum
  const writer = busy(w.live.app);
  t.after(() => writer.stop());
  const [stuck, next] = await Promise.all([service.run('app', { trigger: 'manual', by: 'x' }), service.run('logs', { trigger: 'manual', by: 'x' })]);
  assert.deepEqual([stuck.status, stuck.error], ['failed', 'the backup took longer than 20 ms (BACKUP_TIMEOUT_MS)']);
  assert.notEqual(next.status, 'running', 'the next source had its turn');
  assert.deepEqual(readdirSync(join(w.dir, 'backups', 'app')), []);
});

test('scheduler: a failed backup is tried again after minutes, not after a whole interval; the wait doubles up to the interval', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const clock = manualClock();
  const { service, store } = testService(w.dir, { BACKUP_INTERVAL_MIN: '15' }, { now: clock.now });
  const attempts = () => store.list({ sources: null, source: 'gone', limit: 50 }).length;
  const min = 60_000;
  await service.tick();
  assert.equal(attempts(), 1);
  assert.equal(service.nextDueAt('gone'), clock.now() + BackupService.RETRY_BASE_MS);
  clock.advance(5 * min);
  await service.tick();
  assert.equal(attempts(), 2, 'first retry after 5 minutes');
  clock.advance(5 * min);
  await service.tick();
  assert.equal(attempts(), 2, 'the second waits 10');
  clock.advance(5 * min);
  await service.tick();
  assert.equal(attempts(), 3);
  assert.equal(service.nextDueAt('gone'), clock.now() + 15 * min, 'never longer than the interval');
  assert.equal(service.nextDueAt('app'), clock.now() + 15 * min, 'a success keeps the plain interval');
  // A success ends the row of failures.
  store.importRow({ id: `bk_${'a'.repeat(24)}`, source: 'gone', trigger: 'manual', created_by: 'x', started_at: clock.now() + 1, finished_at: clock.now() + 1, file: 'f', size: 1, sha256: 'x', pages: 1, format: 'sqlite', key_id: null, unauthenticated: null });
  clock.advance(min);
  store.insert('bk_later', 'gone', 'schedule', 'scheduler', clock.now());
  store.finishFailed('bk_later', 'x', clock.now());
  assert.equal(service.nextDueAt('gone'), clock.now() + BackupService.RETRY_BASE_MS);
});
