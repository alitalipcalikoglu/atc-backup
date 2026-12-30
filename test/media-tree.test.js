import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADMIN_KEY, bearer, buildApp, fakeMedia, testService, workspace } from './helpers.js';

/** An atc-media that keeps its files on this host, content-addressed as LocalStorage does. @param {string} dataDir */
function localMedia(dataDir) {
  for (const d of ['objects', 'variants', 'uploads', 'trash']) mkdirSync(join(dataDir, d), { recursive: true });
  const media = fakeMedia();
  const pathOf = (/** @type {Buffer} */ buf) => { const sha = createHash('sha256').update(buf).digest('hex'); return join(dataDir, 'objects', sha.slice(0, 2), sha.slice(2, 4), sha); };
  const { upload } = media;
  media.upload = async (/** @type {string} */ path, /** @type {string} */ name) => {
    const f = await upload(path, name);
    const dest = pathOf(readFileSync(path));
    mkdirSync(join(dest, '..'), { recursive: true });
    writeFileSync(dest, readFileSync(path));
    return f;
  };
  media.delete = async (/** @type {string} */ id) => { const f = media.files.get(id); if (f) rmSync(pathOf(f.buf), { force: true }); media.files.delete(id); };
  return media;
}

test('media tree: a tree holding the receiving atc-media is never copied into it, from the very first backup on', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = localMedia(join(w.dir, 'media', 'data', 'files'));
  /** @type {any[]} */ const events = [];
  const publisher = { publish: (/** @type {string} */ type, /** @type {any} */ data) => events.push([type, data.stage]), metricLines: () => [], close: async () => {} };
  const env = { BACKUP_TREES: `blobs=${join(w.dir, 'media')}` };
  /** @type {string[]} */ const log = [];
  const logger = /** @type {any} */ ({ info() {}, warn: (/** @type {any} */ _o, /** @type {string} */ m) => log.push(m), error: (/** @type {any} */ _o, /** @type {string} */ m) => log.push(m) });
  const { service, store } = testService(w.dir, env, { media, publisher });
  service.logger = logger;
  await service.probeTrees();
  assert.match(log.join(), /MEDIA_COPY_EXCLUDE/, 'named at start-up before any copy exists');
  /** @type {number[]} */ const sizes = [];
  for (let i = 0; i < 3; i++) {
    const row = await service.run('blobs', { trigger: 'manual', by: 'x' });
    assert.deepEqual([row.status, row.copy_status, row.media_id], ['ok', null, null]);
    assert.match(String(row.media_error), /MEDIA_COPY_EXCLUDE/);
    sizes.push(Number(row.size));
  }
  assert.equal(media.files.size, 0, 'the first copy, which proved it, was deleted again');
  // The deleted first copy leaves its empty shard directories behind; a kept copy would add a whole archive to every run.
  assert.ok(sizes[2] - sizes[1] < 100 && sizes[1] - sizes[0] < sizes[0] / 2, `the archive does not grow: ${sizes}`);
  assert.equal(service.mediaCopy('blobs'), 'self-containing');
  assert.deepEqual(events.at(-1), ['ops.backup.failed', 'upload'], 'loud until it is configured');
  assert.throws(() => service.copy(store.okOf('blobs')[0].id), (/** @type {any} */ e) => e.code === 'INVALID_STATE' && /MEDIA_COPY_EXCLUDE/.test(e.message));
  assert.equal((await service.reconcile()).requeued, 0, 'reconcile does not bring it back');

  const db = await service.run('app', { trigger: 'manual', by: 'x' });
  assert.equal(db.copy_status, 'stored', 'databases are still copied');
  // A new process finds the proof at start-up, before it uploads anything.
  const next = testService(w.dir, env, { media, store });
  next.service.logger = logger;
  await next.service.probeTrees();
  assert.equal(next.service.mediaCopy('blobs'), 'self-containing');
});

test('media tree: MEDIA_COPY_EXCLUDE keeps the copies of a source local and quiet; another instance\'s storage is copied', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = localMedia(join(w.dir, 'media', 'files'));
  mkdirSync(join(w.dir, 'keys'));
  writeFileSync(join(w.dir, 'keys', 'k.pem'), 'key');
  const env = { BACKUP_TREES: `blobs=${join(w.dir, 'media', 'files')},keys=${join(w.dir, 'keys')}`, MEDIA_URL: 'http://media.test', MEDIA_API_KEY: 'k', MEDIA_COPY_EXCLUDE: 'blobs' };
  const { app, service, store } = await buildApp(w.dir, env, {}, { media });
  t.after(() => app.close());
  const row = await service.run('blobs', { trigger: 'manual', by: 'x' });
  assert.deepEqual([row.status, row.copy_status, row.media_error], ['ok', null, null]);
  assert.equal((await service.run('keys', { trigger: 'manual', by: 'x' })).copy_status, 'stored');
  store.copyQueue(row.id, 0); // queued before the source was excluded
  await service.retryCopies();
  assert.equal(store.get(row.id)?.copy_status, null);
  assert.equal((await service.reconcile()).requeued, 0);
  assert.throws(() => service.copy(row.id), (/** @type {any} */ e) => e.code === 'INVALID_STATE');
  const items = JSON.parse((await app.inject({ url: '/v1/sources', headers: bearer(ADMIN_KEY) })).body).items;
  assert.deepEqual(items.map((/** @type {any} */ s) => [s.id, s.mediaCopy]), [['app', 'on'], ['logs', 'on'], ['gone', 'on'], ['blobs', 'excluded'], ['keys', 'on']]);
  assert.match((await app.inject({ url: '/metrics', headers: bearer(ADMIN_KEY) })).body, /backup_media_copy_refused\{source="blobs"\} 0/);

  // The same tree, copies going to an atc-media elsewhere: nothing nests, so it is copied.
  const elsewhere = testService(w.dir, { BACKUP_TREES: `blobs=${join(w.dir, 'media', 'files')}` }, { media: fakeMedia() });
  await elsewhere.service.probeTrees();
  const far = await elsewhere.service.run('blobs', { trigger: 'manual', by: 'x' });
  assert.deepEqual([far.copy_status, elsewhere.service.mediaCopy('blobs')], ['stored', 'on']);
  assert.equal(existsSync(elsewhere.service.pathOf(far)), true);
});
