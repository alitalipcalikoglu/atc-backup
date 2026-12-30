import assert from 'node:assert/strict';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MediaClient, MediaNotFound } from '../src/net/media-client.js';
import { ADMIN_KEY, READ_KEY, SCOPED_KEY, bearer, buildApp, fakeMedia, testService, workspace } from './helpers.js';

const KEY = 'ab'.repeat(32);
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;

test('restore from media: the copy is downloaded, checked against the record and restored; a missing copy is COPY_NOT_FOUND', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const { service, store } = testService(w.dir, { BACKUP_KEYS: `default:${KEY}` }, { media });
  const b = await service.run('app', { trigger: 'manual', by: 'x' });
  assert.deepEqual([b.copy_status, b.media_id], ['stored', 'm1']);
  rmSync(service.pathOf(b));
  await assert.rejects(service.restore(b.id, { target: 'local.db', by: 'x' }), code('CHECKSUM_MISMATCH'), 'the local file is gone');
  const r = await service.restore(b.id, { target: 'from-media.db', from: 'media', by: 'x' });
  assert.deepEqual([r.from, r.live, r.target], ['media', false, 'from-media.db']);
  const db = new DatabaseSync(join(w.dir, 'restores', 'from-media.db'), { readOnly: true });
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM items').get()?.n), 2);
  db.close();
  assert.equal(readdirSync(join(w.dir, 'backups', 'app')).some((n) => n.includes('.media-')), false, 'the download is removed');

  const f = /** @type {any} */ (media.files.get('m1'));
  f.buf = Buffer.concat([f.buf, Buffer.from('x')]);
  await assert.rejects(service.restore(b.id, { target: 'tampered.db', from: 'media', by: 'x' }), code('CHECKSUM_MISMATCH'));
  media.files.delete('m1');
  await assert.rejects(service.restore(b.id, { target: 'gone.db', from: 'media', by: 'x' }), code('COPY_NOT_FOUND'));

  const c = await service.run('app', { trigger: 'manual', by: 'x' });
  store.copyFailed(c.id, 'down', 'failed', null);
  assert.throws(() => service.restore(c.id, { target: 'none.db', from: 'media', by: 'x' }), code('COPY_NOT_FOUND'), 'no stored copy');
  const off = testService(w.dir);
  const d = await off.service.run('app', { trigger: 'manual', by: 'x' });
  assert.throws(() => off.service.restore(d.id, { target: 'off.db', from: 'media', by: 'x' }), code('COPY_NOT_FOUND'), 'media off');
});

test('reconcile: missing copies are queued again, a copy no record names any more is adopted, orphans are reported, nothing is deleted', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const { service, store } = testService(w.dir, {}, { media });
  const a = await service.run('app', { trigger: 'manual', by: 'x' });
  const b = await service.run('logs', { trigger: 'manual', by: 'x' });
  const c = await service.run('app', { trigger: 'manual', by: 'x' });
  media.files.delete(/** @type {string} */ (b.media_id));
  store.copyFailed(c.id, 'down', 'failed', null);
  media.files.set('stray', { id: 'stray', name: 'something-else.bin', size: 3, buf: Buffer.from('abc') });
  const r = await service.reconcile();
  assert.deepEqual([r.checked, r.stored, r.adopted, r.requeued, r.orphans], [3, 2, 1, 1, 1]);
  assert.deepEqual(r.requeuedIds, [b.id]);
  assert.equal(store.get(c.id)?.media_id, c.media_id, 'same name, size and checksum: the record points at its copy again instead of uploading it twice');
  assert.deepEqual(r.orphanFiles, [{ id: 'stray', name: 'something-else.bin', size: 3 }]);
  assert.equal(media.files.has('stray'), true, 'orphans are never deleted');
  assert.deepEqual([store.get(b.id)?.copy_status, store.get(b.id)?.media_id, store.get(b.id)?.copy_attempts], ['pending', null, 0]);
  assert.equal(store.get(a.id)?.copy_status, 'stored');
  await service.retryCopies();
  assert.deepEqual([store.get(b.id)?.copy_status, store.get(c.id)?.copy_status], ['stored', 'stored'], 'the worker copies the queued ones');
  const again = await service.reconcile();
  assert.deepEqual([again.requeued, again.orphans], [0, 1]);
  await assert.rejects(testService(w.dir).service.reconcile(), code('INVALID_STATE'), 'media off');
  const broken = testService(w.dir, {}, { media: { ...media, list: async function* () { throw new Error('atc-media responded 503'); } } });
  await assert.rejects(broken.service.reconcile(), code('MEDIA_ERROR'));
});

test('API: copy state on a backup, POST copy and POST reconcile are admin only, restore from media', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const { app } = await buildApp(w.dir, {}, {}, { media });
  t.after(() => app.close());
  const a = bearer(ADMIN_KEY);
  const b = JSON.parse((await app.inject({ method: 'POST', url: '/v1/sources/app/backups', headers: a })).body).backup;
  const got = JSON.parse((await app.inject({ method: 'GET', url: `/v1/backups/${b.id}`, headers: bearer(READ_KEY) })).body).backup;
  assert.deepEqual(got.copy, { status: 'stored', attempts: 1, lastError: null, mediaId: 'm1', nextAttemptAt: null });
  assert.equal(got.keyId, null, 'not encrypted');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/backups/${b.id}/copy`, headers: bearer(READ_KEY) })).statusCode, 403);
  const conflict = await app.inject({ method: 'POST', url: `/v1/backups/${b.id}/copy`, headers: a });
  assert.deepEqual([conflict.statusCode, JSON.parse(conflict.body).error.code], [409, 'INVALID_STATE']);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/reconcile', headers: bearer(READ_KEY) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/reconcile', headers: bearer(SCOPED_KEY) })).statusCode, 403, 'a source-scoped admin key covers only some sources');
  media.files.clear();
  const rec = await app.inject({ method: 'POST', url: '/v1/reconcile', headers: a });
  assert.equal(rec.statusCode, 200, rec.body);
  assert.deepEqual(JSON.parse(rec.body).requeuedIds, [b.id]);
  for (const payload of [{ deleteOrphans: [] }, { deleteOrphans: ['../x'] }, { deleteOrphans: true }, { all: true }]) assert.equal((await app.inject({ method: 'POST', url: '/v1/reconcile', headers: a, payload })).statusCode, 400, JSON.stringify(payload));
  const copied = await app.inject({ method: 'POST', url: `/v1/backups/${b.id}/copy`, headers: a });
  assert.equal(copied.statusCode, 200, copied.body);
  assert.equal(JSON.parse(copied.body).backup.copy.status, 'stored');
  const restored = await app.inject({ method: 'POST', url: `/v1/backups/${b.id}/restore`, headers: a, payload: { target: 'm.db', from: 'media' } });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(JSON.parse(restored.body).from, 'media');
  media.files.clear();
  const missing = await app.inject({ method: 'POST', url: `/v1/backups/${b.id}/restore`, headers: a, payload: { target: 'n.db', from: 'media' } });
  assert.deepEqual([missing.statusCode, JSON.parse(missing.body).error.code], [404, 'COPY_NOT_FOUND']);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/backups/${b.id}/restore`, headers: a, payload: { target: 'n.db', from: 'tape' } })).statusCode, 400);
});

test('MediaClient: downloads through MEDIA_URL with the signed path, caps the size, lists every page', async () => {
  /** @type {string[]} */ const urls = [];
  const body = Buffer.from('backup-bytes');
  /** @type {typeof fetch} */
  const fetchImpl = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url === 'https://media.test/v1/files/m1') return Response.json({ file: { id: 'm1', urls: { original: { url: 'https://cdn.example/files/m1/original?exp=9&sig=abc', expiresAt: null } } } });
    if (url === 'https://media.test/files/m1/original?exp=9&sig=abc') return new Response(body);
    if (url === 'https://media.test/v1/files/gone') return Response.json({ error: { code: 'NOT_FOUND', message: 'no' } }, { status: 404 });
    if (url === 'https://media.test/v1/files?limit=100') return Response.json({ items: [{ id: 'a', name: 'a', size: 1, sha256: 'x' }], nextCursor: 'c2' });
    if (url === 'https://media.test/v1/files?limit=100&cursor=c2') return Response.json({ items: [{ id: 'b', name: 'b', size: 2, sha256: 'y' }], nextCursor: null });
    return new Response('nope', { status: 500 });
  };
  const m = new MediaClient({ url: 'https://media.test', apiKey: 'k', timeoutMs: 5_000, exclude: [] }, fetchImpl);
  const w = workspace();
  try {
    const dest = join(w.dir, 'dl');
    const got = await m.download('m1', dest, { maxBytes: body.length });
    assert.equal(got.size, body.length);
    assert.equal(urls.every((u) => u.startsWith('https://media.test/')), true, 'the PUBLIC_BASE_URL host is never contacted');
    await assert.rejects(m.download('m1', join(w.dir, 'small'), { maxBytes: 4 }), /larger than the recorded 4 bytes/);
    await assert.rejects(m.download('gone', join(w.dir, 'x'), { maxBytes: 10 }), (e) => e instanceof MediaNotFound);
    /** @type {string[]} */ const ids = [];
    for await (const f of m.list()) ids.push(f.id);
    assert.deepEqual(ids, ['a', 'b']);
  } finally {
    w.cleanup();
  }
});

test('MediaClient: an answer that breaks off is reported as what it is, not as broken JSON', async () => {
  const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"file":')); }, pull(c) { c.error(new TypeError('terminated')); } }));
  const m = new MediaClient({ url: 'https://media.test', apiKey: 'k', timeoutMs: 5_000, exclude: [] }, async (_u, init) => { if (init?.body) for await (const _ of /** @type {any} */ (init.body)); return cut(); });
  const w = workspace();
  try {
    const file = join(w.dir, 'up');
    writeFileSync(file, 'x');
    await assert.rejects(m.upload(file, 'up', 'application/octet-stream', new AbortController().signal), /^TypeError: terminated$/);
    await assert.rejects(m.download('m1', join(w.dir, 'dl'), { maxBytes: 10 }), /^TypeError: terminated$/);
    await assert.rejects(m.list().next(), /^TypeError: terminated$/);
  } finally {
    w.cleanup();
  }
});
