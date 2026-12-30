import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { BackupManifest } from '../src/domain/backup-manifest.js';
import { ADMIN_KEY, READ_KEY, SCOPED_KEY, bearer, buildApp, fakeMedia, manualClock, testService, workspace } from './helpers.js';

const KEY = 'ab'.repeat(32);

test('import: after the database is lost, the backups on disk are registered again from their manifests and can be restored', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const clock = manualClock();
  mkdirSync(join(w.dir, 'keys'));
  writeFileSync(join(w.dir, 'keys', 'k.pem'), 'key');
  const env = { BACKUP_KEYS: `k1:${KEY}`, BACKUP_TREES: `keys=${join(w.dir, 'keys')}` };
  const before = testService(w.dir, env, { media, now: clock.now });
  const a = await before.service.run('app', { trigger: 'schedule', by: 'scheduler' });
  clock.advance(60_000);
  const b = await before.service.run('keys', { trigger: 'manual', by: 'console' });
  const s = await before.service.run('app', { trigger: 'pre-restore', by: 'console' });
  const manifest = join(w.dir, 'backups', 'app', `${a.file}.json`);
  assert.equal(statSync(manifest).mode & 0o777, 0o600);
  assert.equal(readFileSync(manifest, 'utf8').includes(KEY), false, 'no key material');

  const after = testService(w.dir, env, { media, now: clock.now }); // an empty database, the same BACKUP_DIR
  await after.service.recover();
  assert.equal(after.store.okAll().length, 0);
  const r = await after.service.importFiles();
  assert.deepEqual([r.files, r.registered, r.imported, r.skipped, r.interrupted], [3, 0, 3, 0, false]);
  assert.deepEqual([...r.importedIds].sort(), [a.id, b.id, s.id].sort());
  for (const row of [a, b, s]) {
    const got = after.store.get(row.id);
    for (const k of /** @type {const} */ (['source', 'status', 'trigger', 'file', 'size', 'sha256', 'pages', 'format', 'encrypted', 'key_id', 'created_by', 'started_at', 'finished_at'])) assert.equal(got?.[k], row[k], k);
    assert.deepEqual([got?.verified_at, got?.verify_ok], [null, null], 'nobody has opened it yet');
  }
  assert.equal((await after.service.restore(a.id, { target: 'back.db', by: 'x' })).target, 'back.db');
  assert.equal((await after.service.verify(b.id)).integrity, 'ok');
  // The copies in atc-media are found again by name and checksum instead of being uploaded twice.
  const rec = await after.service.reconcile();
  assert.deepEqual([rec.adopted, rec.requeued, rec.orphans], [3, 0, 0]);
  assert.equal(after.store.get(a.id)?.media_id, a.media_id);

  const row = after.store.get(a.id);
  const again = await after.service.importFiles();
  assert.deepEqual([again.registered, again.imported, again.skipped], [3, 0, 0]);
  assert.deepEqual(after.store.get(a.id), row, 'existing records are never touched');
});

test('import: nothing read from disk is trusted: names, folders, links, sizes, checksums, times and ids are checked', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const clock = manualClock();
  const { service, config } = testService(w.dir, {}, { now: clock.now });
  const good = await service.run('app', { trigger: 'manual', by: 'x' });
  const dir = join(config.backupDir, 'app');
  const file = String(good.file);
  const path = join(dir, `${file}.json`);
  const m = JSON.parse(readFileSync(path, 'utf8'));
  const attempt = async () => {
    const fresh = testService(w.dir, {}, { now: clock.now });
    const r = await fresh.service.importFiles();
    return { ...r, reason: r.skippedFiles[0]?.reason, rows: fresh.store.okAll().length };
  };
  /** @param {object} change @param {RegExp} re */
  const refused = async (change, re) => {
    writeFileSync(path, JSON.stringify({ ...m, ...change }));
    const r = await attempt();
    assert.deepEqual([r.imported, r.skipped, r.rows], [0, 1, 0], JSON.stringify(change));
    assert.match(String(r.reason), re);
  };
  await refused({ version: 2 }, /version/);
  await refused({ source: 'logs' }, /source/);
  await refused({ file: '../../etc/passwd' }, /invalid file/);
  await refused({ id: 'bk_x' }, /invalid id/);
  await refused({ id: `bk_${'0'.repeat(24)}` }, /invalid id/);
  await refused({ trigger: 'other' }, /trigger/);
  await refused({ createdBy: 'a\nb' }, /createdBy/);
  await refused({ startedAt: '2999-01-01T00:00:00.000Z' }, /startedAt/);
  await refused({ startedAt: new Date(Number(good.started_at) - 5_000).toISOString() }, /startedAt/);
  await refused({ finishedAt: 'soon' }, /finishedAt/);
  await refused({ size: Number(m.size) + 1 }, /bytes, its manifest says/);
  await refused({ size: -1 }, /size/);
  await refused({ sha256: '0'.repeat(64) }, /does not match the checksum/);
  await refused({ format: 'tar.gz' }, /format/);
  await refused({ encrypted: true }, /encrypted/);
  await refused({ keyId: 'k1' }, /keyId/);
  await refused({ pages: null }, /pages/);
  for (const [text, re] of /** @type {[string, RegExp][]} */ ([['{', /valid JSON/], ['[]', /not an object/], [' '.repeat(BackupManifest.MAX_BYTES + 1), /sane size/]])) {
    writeFileSync(path, text);
    assert.match(String((await attempt()).reason), re);
  }
  rmSync(path);
  assert.match(String((await attempt()).reason), /no manifest/);
  writeFileSync(join(w.dir, 'outside.json'), JSON.stringify(m));
  symlinkSync(join(w.dir, 'outside.json'), path);
  assert.match(String((await attempt()).reason), /not a regular file/, 'a linked manifest');
  rmSync(path);
  writeFileSync(path, JSON.stringify(m));
  renameSync(join(dir, file), join(w.dir, 'outside.db'));
  symlinkSync(join(w.dir, 'outside.db'), join(dir, file));
  assert.match(String((await attempt()).reason), /not a regular file/, 'a linked backup file');
  rmSync(join(dir, file));
  renameSync(join(w.dir, 'outside.db'), join(dir, file));
  assert.deepEqual([(await attempt()).imported, (await attempt()).rows], [1, 1], 'the untouched pair is fine');
  appendFileSync(join(dir, file), 'x');
  assert.equal((await attempt()).imported, 0);
});

test('manifests: they follow their file through delete, retention and re-encryption; recover() writes missing ones and drops stray ones', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const one = testService(w.dir, { BACKUP_KEYS: `k1:${KEY}` });
  const a = await one.service.run('app', { trigger: 'manual', by: 'x' });
  const dir = join(one.config.backupDir, 'app');
  const two = testService(w.dir, { BACKUP_KEYS: `k1:${KEY},k2:${'cd'.repeat(32)}`, BACKUP_ACTIVE_KEY: 'k2' });
  await two.service.importFiles();
  assert.equal((await two.service.rekey()).reencrypted, 1);
  const moved = String(two.store.get(a.id)?.file);
  assert.deepEqual(readdirSync(dir).sort(), [moved, `${moved}.json`]);
  const fresh = testService(w.dir, { BACKUP_KEYS: `k2:${'cd'.repeat(32)}` });
  assert.equal((await fresh.service.importFiles()).imported, 1);
  assert.equal(fresh.store.get(a.id)?.key_id, 'k2', 'the manifest names the new key');

  rmSync(join(dir, `${moved}.json`));
  writeFileSync(join(dir, 'app-20260101T000000Z-0123abcd.db.json'), '{}');
  await fresh.service.recover();
  assert.deepEqual(readdirSync(dir).sort(), [moved, `${moved}.json`]);
  await fresh.service.delete(a.id);
  assert.deepEqual(readdirSync(dir), []);

  // Killed between moving the file into place and recording it: failed, and its file goes.
  const id = `bk_abcdef${'0'.repeat(8)}12345678`;
  fresh.store.insert(id, 'app', 'manual', 'x', Date.parse('2026-10-01T00:00:00Z'));
  writeFileSync(join(dir, 'app-20261001T000000Z-12345678.db'), 'x');
  writeFileSync(join(dir, 'app-20261001T000000Z-12345678.db.json'), '{}');
  await fresh.service.recover();
  assert.deepEqual([fresh.store.get(id)?.status, readdirSync(dir)], ['failed', []]);
});

test('API: POST /v1/import is for unscoped admin keys and is audited with counts', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  await testService(w.dir).service.run('app', { trigger: 'manual', by: 'x' });
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}') });
  const { app } = await buildApp(w.dir, {}, { audit });
  t.after(() => app.close());
  for (const key of [READ_KEY, SCOPED_KEY]) assert.equal((await app.inject({ method: 'POST', url: '/v1/import', headers: bearer(key) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/import' })).statusCode, 401);
  const res = await app.inject({ method: 'POST', url: '/v1/import', headers: bearer(ADMIN_KEY) });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([JSON.parse(res.body).imported, JSON.parse(res.body).files], [1, 1]);
  const e = audit.buffer.at(-1);
  assert.deepEqual([e?.action, e?.target, e?.meta], ['atc-backup.backups.import', { type: 'backups', id: 'backup-dir' }, { files: 1, imported: 1, unauthenticated: 1, skipped: 0, interrupted: false }]);
});

test('reconcile: named orphans are deleted, everything else is kept with a reason', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const { service, store } = testService(w.dir, {}, { media });
  const a = await service.run('app', { trigger: 'manual', by: 'x' });
  const left = await service.run('logs', { trigger: 'manual', by: 'x' });
  assert.match(String(media.files.get(String(left.media_id))?.name), /^logs-.*\.sqlite$/, 'atc-media names a file after its content');
  media.delete = async () => { throw new Error('atc-media responded 503'); };
  await service.delete(left.id);
  media.delete = async (/** @type {string} */ id) => { media.files.delete(id); };
  media.files.set('foreign', { id: 'foreign', name: 'holiday.jpg', size: 3, buf: Buffer.from('abc') });
  assert.equal(existsSync(service.pathOf(left)), false);
  const names = [String(left.media_id), String(a.media_id), 'foreign', 'nowhere'];
  assert.deepEqual((await service.reconcile()).orphanFiles.map((f) => f.id), [left.media_id, 'foreign']);
  assert.equal(media.files.size, 3, 'reporting deletes nothing');
  const r = await service.reconcile({ deleteOrphans: names });
  assert.deepEqual(r.orphansDeleted, [left.media_id], 'the copy whose deletion failed with its backup');
  assert.deepEqual(r.orphansKept, [
    { id: a.media_id, reason: 'a backup record names this file' },
    { id: 'foreign', reason: 'not a backup file of this service' },
    { id: 'nowhere', reason: 'atc-media does not list this file' },
  ]);
  assert.deepEqual([r.orphans, [...media.files.keys()].sort()], [1, [String(a.media_id), 'foreign'].sort()]);

  // With the database lost, every copy looks like an orphan: none goes while its backup waits for an import.
  const lost = testService(w.dir, {}, { media });
  const kept = await lost.service.reconcile({ deleteOrphans: [String(a.media_id)] });
  assert.match(kept.orphansKept[0].reason, /POST \/v1\/import first/);
  assert.equal(media.files.has(String(a.media_id)), true);
  assert.equal(store.get(a.id)?.copy_status, 'stored');
});
