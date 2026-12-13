import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { BackupService } from '../src/domain/backup-service.js';
import { ByteRange } from '../src/http/byte-range.js';
import { ADMIN_KEY, bearer, buildApp, testEnv, testService, workspace } from './helpers.js';

const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;

test('ByteRange: single ranges, suffixes, open ends; other forms are ignored; past the end is unsatisfiable', () => {
  assert.deepEqual(ByteRange.parse('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(ByteRange.parse('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(ByteRange.parse('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(ByteRange.parse('bytes=-500', 100), { start: 0, end: 99 });
  assert.deepEqual(ByteRange.parse('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(ByteRange.parse('bytes=100-', 100), 'unsatisfiable');
  assert.equal(ByteRange.parse('bytes=-0', 100), 'unsatisfiable');
  for (const h of [undefined, '', 'bytes=0-1,5-6', 'items=0-1', 'bytes=9-3', 'bytes=-', 'bytes=abc']) assert.equal(ByteRange.parse(h, 100), null, String(h));
});

test('API: download honours one Range (206, Content-Range, Accept-Ranges) and answers 416 past the end', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const { app } = await buildApp(w.dir);
  t.after(() => app.close());
  const a = bearer(ADMIN_KEY);
  const b = JSON.parse((await app.inject({ method: 'POST', url: '/v1/sources/app/backups', headers: a })).body).backup;
  const full = await app.inject({ method: 'GET', url: `/v1/backups/${b.id}/download`, headers: a });
  assert.deepEqual([full.statusCode, full.headers['accept-ranges']], [200, 'bytes']);
  const part = await app.inject({ method: 'GET', url: `/v1/backups/${b.id}/download`, headers: { ...a, range: 'bytes=0-15' } });
  assert.deepEqual([part.statusCode, part.headers['content-range'], part.headers['content-length'], part.headers['x-checksum-sha256']], [206, `bytes 0-15/${b.size}`, '16', b.sha256]);
  assert.equal(part.rawPayload.toString('latin1'), 'SQLite format 3\u0000');
  const rest = await app.inject({ method: 'GET', url: `/v1/backups/${b.id}/download`, headers: { ...a, range: 'bytes=16-' } });
  assert.equal(rest.statusCode, 206);
  assert.deepEqual(Buffer.concat([part.rawPayload, rest.rawPayload]), full.rawPayload, 'a resumed download joins up');
  const past = await app.inject({ method: 'GET', url: `/v1/backups/${b.id}/download`, headers: { ...a, range: `bytes=${b.size}-` } });
  assert.deepEqual([past.statusCode, past.headers['content-range'], JSON.parse(past.body).error.code], [416, `bytes */${b.size}`, 'RANGE_NOT_SATISFIABLE']);
  const multi = await app.inject({ method: 'GET', url: `/v1/backups/${b.id}/download`, headers: { ...a, range: 'bytes=0-1,4-5' } });
  assert.equal(multi.statusCode, 200, 'several ranges: the whole file');
});

test('Config: BACKUP_OWNER_URLS names database sources with https URLs', () => {
  const c = Config.fromEnv(testEnv('/w', { BACKUP_OWNER_URLS: 'app=http://127.0.0.1:3001/' }));
  assert.deepEqual(c.sources.map((s) => [s.id, s.ownerUrl]), [['app', 'http://127.0.0.1:3001'], ['logs', null], ['gone', null]]);
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv('/w', o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ BACKUP_OWNER_URLS: 'nope=https://x' }, /BACKUP_SOURCES id/);
  bad({ BACKUP_OWNER_URLS: 'app=http://x', ALLOW_INSECURE_URLS: '' }, /must use https/);
  bad({ BACKUP_OWNER_URLS: 'app=https://x,app=https://y' }, /listed twice/);
  bad({ BACKUP_OWNER_URLS: 'app=https://u:p@x' }, /credentials/);
  bad({ BACKUP_TREES: 'blobs=/w/t', BACKUP_OWNER_URLS: 'blobs=https://x' }, /tree source/);
});

test('live restore guard: a held write lock or an answering /health is OWNER_RUNNING unless force; the probe never keeps the lock', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  let healthy = false;
  /** @type {string[]} */ const probes = [];
  const fetchImpl = async (/** @type {string} */ url) => { probes.push(String(url)); if (!healthy) throw new TypeError('fetch failed'); return new Response('{"status":"ok"}'); };
  const { service } = testService(w.dir, { ALLOW_LIVE_RESTORE: 'true', BACKUP_OWNER_URLS: 'app=http://owner.test' }, { fetchImpl });
  const b = await service.run('app', { trigger: 'manual', by: 'x' });
  const live = { live: true, confirm: 'app', by: 'x' };

  w.live.app.exec('BEGIN IMMEDIATE');
  await assert.rejects(service.restore(b.id, live), (/** @type {any} */ e) => e.code === 'OWNER_RUNNING' && e.statusCode === 409 && /write lock/.test(e.details.detectedBy));
  w.live.app.exec('ROLLBACK');
  assert.equal(BackupService.writerLocked(join(w.dir, 'app.db')), false);
  w.live.app.exec("INSERT INTO items (name) VALUES ('after-probe')"); // would throw SQLITE_BUSY if the probe had kept the lock

  healthy = true;
  await assert.rejects(service.restore(b.id, live), (/** @type {any} */ e) => e.code === 'OWNER_RUNNING' && /\/health answered 200/.test(e.details.detectedBy));
  assert.equal(probes.at(-1), 'http://owner.test/health');
  const forced = await service.restore(b.id, { ...live, force: true });
  assert.equal(forced.live, true);
  assert.ok(forced.safetyBackupId);
  healthy = false;
  const plain = await service.restore(b.id, live);
  assert.equal(plain.live, true, 'no answer and no lock: the restore runs');
  assert.throws(() => service.restore(b.id, { target: 'x.db', force: true, by: 'x' }), code('INVALID_ARGUMENT'), 'force is for live restores');
});
