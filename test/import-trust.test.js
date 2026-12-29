import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { StandbyPull } from '../src/standby.js';
import { ADMIN_KEY, bearer, buildApp, fakeMedia, manualClock, testService, workspace } from './helpers.js';

const K1 = `k1:${'ab'.repeat(32)}`;
const K2 = `k2:${'cd'.repeat(32)}`;
const json = (/** @type {string} */ path) => JSON.parse(readFileSync(path, 'utf8'));

/** A forged pair: the content of `from` under a new id and a later time, with a manifest that agrees with it. @param {string} dir @param {string} from @param {number} at */
function forge(dir, from, at) {
  const m = json(join(dir, `${from}.json`));
  const content = Buffer.from('forged content');
  const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = `app-${stamp}-deadbeef.db`;
  const id = `bk_zzzzzzz${'0'.repeat(8)}deadbeef`;
  writeFileSync(join(dir, file), content);
  writeFileSync(join(dir, `${file}.json`), JSON.stringify({ ...m, id, file, startedAt: new Date(at).toISOString(), finishedAt: new Date(at).toISOString(), size: content.length, sha256: createHash('sha256').update(content).digest('hex'), format: 'sqlite', pages: 1, encrypted: false, keyId: null }));
  return { id, file };
}

test('import with BACKUP_KEYS: only manifests signed with a key of the ring are taken; a forged pair is refused, signature copied or left out', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const clock = manualClock();
  const one = testService(w.dir, { BACKUP_KEYS: K1 }, { now: clock.now });
  const good = await one.service.run('app', { trigger: 'manual', by: 'x' });
  const dir = join(one.config.backupDir, 'app');
  clock.advance(60_000);
  const bad = forge(dir, String(good.file), clock.now());
  const lost = () => testService(w.dir, { BACKUP_KEYS: K1 }, { now: clock.now });

  let fresh = lost();
  let r = await fresh.service.importFiles();
  assert.deepEqual([r.importedIds, r.skipped, r.unauthenticated], [[good.id], 1, 0]);
  assert.match(r.skippedFiles[0].reason, /signature/);
  assert.equal(fresh.store.get(good.id)?.authenticated, 1);

  // A signature that is wrong is proof of tampering: the flag does not help.
  fresh = lost();
  r = await fresh.service.importFiles({ allowUnauthenticated: true });
  assert.equal(fresh.store.get(bad.id), undefined);
  assert.match(r.skippedFiles[0].reason, /signature/);

  // One that is missing can be let in explicitly, and stays marked.
  const { mac, macKeyId, ...unsigned } = json(join(dir, `${bad.file}.json`));
  assert.equal(typeof mac, 'string');
  assert.equal(macKeyId, 'k1');
  writeFileSync(join(dir, `${bad.file}.json`), JSON.stringify(unsigned));
  fresh = lost();
  assert.match((await fresh.service.importFiles()).skippedFiles[0].reason, /not signed/);
  r = await fresh.service.importFiles({ allowUnauthenticated: true });
  assert.deepEqual([r.imported, r.unauthenticated, fresh.store.get(bad.id)?.authenticated], [1, 1, 0]);
  await fresh.service.recover();
  assert.equal(json(join(dir, `${bad.file}.json`)).mac, undefined, 'a restart does not sign what nobody vouched for');

  // Every signed field is covered, and unknown ones are refused.
  const path = join(dir, `${good.file}.json`);
  const m = json(path);
  for (const change of [{ trigger: 'schedule' }, { createdBy: 'y' }, { pages: 7 }, { finishedAt: new Date(clock.now()).toISOString() }]) {
    writeFileSync(path, JSON.stringify({ ...m, ...change }));
    const s = lost();
    await s.service.importFiles();
    assert.equal(s.store.get(good.id), undefined, JSON.stringify(change));
  }
  writeFileSync(path, JSON.stringify({ ...m, note: 'x' }));
  assert.match((await lost().service.importFiles()).skippedFiles.map((x) => x.reason).join(), /unknown field/);
  writeFileSync(path, JSON.stringify(m));

  // Keys that are not configured: nothing can be checked, so nothing is taken without the flag.
  const none = testService(w.dir, {}, { now: clock.now });
  assert.match((await none.service.importFiles()).skippedFiles.map((x) => x.reason).join(), /key "k1", which is not in BACKUP_KEYS/);
  assert.equal(none.store.get(good.id), undefined);
});

test('import with BACKUP_KEYS: the encrypted content is opened before it is registered', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const one = testService(w.dir, { BACKUP_KEYS: K1 });
  const good = await one.service.run('app', { trigger: 'manual', by: 'x' });
  const dir = join(one.config.backupDir, 'app');
  const path = join(dir, String(good.file));
  const bytes = readFileSync(path);
  bytes[40] ^= 1;
  writeFileSync(path, bytes);
  const { mac, macKeyId, ...m } = json(`${path}.json`);
  assert.ok(mac && macKeyId);
  writeFileSync(`${path}.json`, JSON.stringify({ ...m, sha256: createHash('sha256').update(bytes).digest('hex') }));
  const fresh = testService(w.dir, { BACKUP_KEYS: K1 });
  const r = await fresh.service.importFiles({ allowUnauthenticated: true });
  assert.deepEqual([r.imported, r.skipped], [0, 1]);
  assert.match(r.skippedFiles[0].reason, /decryption failed/);
});

test('import without BACKUP_KEYS: records are marked unauthenticated and a standby does not pull them', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const clock = manualClock();
  const old = testService(w.dir, {}, { now: clock.now });
  await old.service.run('app', { trigger: 'manual', by: 'x' });
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}') });
  const { app, service } = await buildApp(w.dir, {}, { audit }, { now: clock.now });
  t.after(() => app.close());
  const headers = bearer(ADMIN_KEY);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/import', headers, payload: { force: true } })).statusCode, 400);
  const res = JSON.parse((await app.inject({ method: 'POST', url: '/v1/import', headers })).body);
  assert.deepEqual([res.imported, res.unauthenticated], [1, 1]);
  assert.deepEqual(audit.buffer.at(-1)?.meta, { files: 1, imported: 1, unauthenticated: 1, skipped: 0, interrupted: false });
  const list = async (/** @type {string} */ q) => JSON.parse((await app.inject({ url: `/v1/backups?${q}`, headers })).body).items;
  assert.deepEqual((await list('source=app')).map((/** @type {any} */ b) => b.authenticated), [false]);
  const pull = () => new StandbyPull({ url: 'http://primary.test', apiKey: ADMIN_KEY, fetchImpl: /** @type {typeof fetch} */ (async (url, init) => {
    const r = await app.inject({ url: String(url).replace('http://primary.test', ''), headers: /** @type {any} */ (init?.headers) });
    return new Response(/** @type {any} */ (r.rawPayload), { status: r.statusCode });
  }) }).pull('app', join(w.dir, 'standby.db'));
  await assert.rejects(pull(), /no successful backup of app on the primary/);
  clock.advance(60_000);
  const own = await service.run('app', { trigger: 'manual', by: 'x' });
  assert.equal((await pull()).backupId, own.id);
  assert.deepEqual([(await list('authenticated=true')).length, (await list('authenticated=false')).length], [1, 1]);
});

test('manifests: signed once a key is active, also those written before; re-encryption signs with the new key', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const plain = testService(w.dir);
  const a = await plain.service.run('app', { trigger: 'manual', by: 'x' });
  const path = `${plain.service.pathOf(a)}.json`;
  assert.equal(json(path).mac, undefined);
  const keyed = testService(w.dir, { BACKUP_KEYS: K1 }, { store: plain.store });
  await keyed.service.recover();
  assert.equal(json(path).macKeyId, 'k1');
  const rotated = testService(w.dir, { BACKUP_KEYS: K2 }, { store: plain.store });
  await rotated.service.recover();
  assert.equal(json(path).macKeyId, 'k2', 'the old key is gone: signed again from the record');
  const fresh = testService(w.dir, { BACKUP_KEYS: K2 });
  assert.deepEqual([(await fresh.service.importFiles()).imported, fresh.store.get(a.id)?.authenticated], [1, 1], 'a plain backup is as good as its signature');
});

test('media copies: a source that is no longer configured is not copied, whatever it was set to before', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  mkdirSync(join(w.dir, 'tree'));
  writeFileSync(join(w.dir, 'tree', 'a'), 'a');
  const media = fakeMedia();
  const before = testService(w.dir, { BACKUP_TREES: `tree=${join(w.dir, 'tree')}` }, { media: null });
  const row = await before.service.run('tree', { trigger: 'manual', by: 'x' });
  const { service, store } = testService(w.dir, {}, { media, store: before.store });
  assert.equal((await service.reconcile()).requeued, 0);
  store.copyQueue(row.id, 0);
  await service.retryCopies();
  assert.equal(media.files.size, 0);
  assert.throws(() => service.copy(row.id), (/** @type {any} */ e) => e.code === 'INVALID_STATE' && /no longer configured/.test(e.message));
});

test('rekey: the atc-media copy written with the old key goes, for sources that are not copied any more too; one that stays is reported', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const one = testService(w.dir, { BACKUP_KEYS: K1 }, { media });
  const a = await one.service.run('app', { trigger: 'manual', by: 'x' });
  const b = await one.service.run('app', { trigger: 'manual', by: 'x' });
  const c = await one.service.run('logs', { trigger: 'manual', by: 'x' });
  const env = { BACKUP_KEYS: `${K1},${K2}`, BACKUP_ACTIVE_KEY: 'k2', MEDIA_URL: 'http://media.test', MEDIA_API_KEY: 'k', MEDIA_COPY_EXCLUDE: 'app' };
  const two = testService(w.dir, env, { media, store: one.store });
  const del = media.delete;
  media.delete = async (/** @type {string} */ id) => { if (id === b.media_id) throw new Error('atc-media responded 503'); return del(id); };
  const r = await two.service.rekey();
  assert.deepEqual([r.reencrypted, r.failed.map((f) => f.id)], [2, [b.id]]);
  assert.match(r.failed[0].error, /503.*deleteOrphans/);
  assert.deepEqual([...media.files.keys()].sort(), [String(b.media_id), String(two.store.get(c.id)?.media_id)].sort());
  for (const id of [a.id, b.id]) assert.deepEqual([two.store.get(id)?.key_id, two.store.get(id)?.media_id, two.store.get(id)?.copy_status], ['k2', null, null]);
  media.delete = del;
  const rec = await two.service.reconcile({ deleteOrphans: [String(b.media_id)] });
  assert.deepEqual([rec.orphansDeleted, rec.orphans], [[b.media_id], 0]);

  // The new copy could not be stored: the old one is still there and named.
  const three = testService(w.dir, { ...env, BACKUP_ACTIVE_KEY: 'k1', MEDIA_COPY_EXCLUDE: '' }, { media, store: one.store });
  media.upload = async () => { throw new Error('atc-media responded 507'); };
  const again = await three.service.rekey();
  assert.deepEqual(again.failed.map((f) => f.id), [c.id]);
  assert.equal(three.store.get(c.id)?.copy_status, 'pending');
});

test('reconcile: a stored copy whose checksum differs from the record is not counted as stored', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const { service, store } = testService(w.dir, {}, { media });
  const a = await service.run('app', { trigger: 'manual', by: 'x' });
  const f = /** @type {any} */ (media.files.get(String(a.media_id)));
  f.buf = Buffer.alloc(f.buf.length, 1); // same name, same size, other bytes: a copy made with an old key
  const r = await service.reconcile();
  assert.deepEqual([r.stored, r.requeued, r.orphans], [0, 1, 1]);
  assert.equal(store.get(a.id)?.copy_status, 'pending');
  assert.equal(readdirSync(join(w.dir, 'backups', 'app')).length, 2);
  rmSync(service.pathOf(a));
});
