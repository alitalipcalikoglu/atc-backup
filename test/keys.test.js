import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { BackupService } from '../src/domain/backup-service.js';
import { ADMIN_KEY, READ_KEY, SCOPED_KEY, bearer, buildApp, fakeMedia, testEnv, testService, workspace } from './helpers.js';

const K1 = 'ab'.repeat(32);
const K2 = 'cd'.repeat(32);
const K3 = 'ef'.repeat(32);
const code = (/** @type {string} */ c) => (/** @type {any} */ e) => e.code === c;

test('Config: BACKUP_KEYS with BACKUP_ACTIVE_KEY; BACKUP_ENCRYPTION_KEY is the key id default', () => {
  const c = Config.fromEnv(testEnv('/w', { BACKUP_KEYS: `old:${K1},new:${K2.toUpperCase()}`, BACKUP_ACTIVE_KEY: 'new' }));
  assert.deepEqual([c.encryptionKeys, c.activeKeyId, c.encryptionKey], [{ old: K1, new: K2 }, 'new', K2]);
  const single = Config.fromEnv(testEnv('/w', { BACKUP_ENCRYPTION_KEY: K1 }));
  assert.deepEqual([single.encryptionKeys, single.activeKeyId], [{ default: K1 }, 'default']);
  const one = Config.fromEnv(testEnv('/w', { BACKUP_KEYS: `only:${K1}` }));
  assert.equal(one.activeKeyId, 'only', 'one key needs no BACKUP_ACTIVE_KEY');
  const both = Config.fromEnv(testEnv('/w', { BACKUP_ENCRYPTION_KEY: K1, BACKUP_KEYS: `k2:${K2}`, BACKUP_ACTIVE_KEY: 'k2' }));
  assert.deepEqual(Object.keys(both.encryptionKeys).sort(), ['default', 'k2']);
  assert.equal(Config.fromEnv(testEnv('/w')).activeKeyId, null);
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv('/w', o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ BACKUP_KEYS: `a:${K1},b:${K2}` }, /BACKUP_ACTIVE_KEY is required/);
  bad({ BACKUP_KEYS: `a:${K1}`, BACKUP_ACTIVE_KEY: 'b' }, /not a configured key id/);
  bad({ BACKUP_ACTIVE_KEY: 'a' }, /no keys set/);
  bad({ BACKUP_KEYS: `a:${K1},a:${K2}`, BACKUP_ACTIVE_KEY: 'a' }, /listed twice/);
  bad({ BACKUP_KEYS: `default:${K2}`, BACKUP_ENCRYPTION_KEY: K1 }, /set it in one place/);
  bad({ BACKUP_KEYS: 'a:short' }, /BACKUP_KEYS "a" must be 64 hex/);
  bad({ BACKUP_KEYS: `A:${K1}` }, /lowercase id/);
});

test('rekey: every backup on another key is re-encrypted with the active key, crash-safe, and read by its key id', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const media = fakeMedia();
  const first = testService(w.dir, { BACKUP_ENCRYPTION_KEY: K1 }, { media });
  const a = await first.service.run('app', { trigger: 'manual', by: 'x' });
  const b = await first.service.run('logs', { trigger: 'manual', by: 'x' });
  assert.deepEqual([a.key_id, b.key_id], ['default', 'default']);
  const plainSvc = testService(w.dir, {}, { store: first.store });
  const p = await plainSvc.service.run('app', { trigger: 'manual', by: 'x' });
  assert.equal(p.encrypted, 0);

  const { service, store } = testService(w.dir, { BACKUP_ENCRYPTION_KEY: K1, BACKUP_KEYS: `k2:${K2}`, BACKUP_ACTIVE_KEY: 'k2' }, { store: first.store, media });
  const c = await service.run('app', { trigger: 'manual', by: 'x' });
  assert.equal(c.key_id, 'k2');
  const oldA = service.pathOf(a);
  const oldMedia = /** @type {string} */ (a.media_id);
  const r = await service.rekey();
  assert.deepEqual([r.keyId, r.reencrypted, r.skipped, r.failed, r.interrupted], ['k2', 2, 2, [], false], 'the plain backup and the one already on k2 are skipped');
  const a2 = /** @type {any} */ (store.get(a.id));
  assert.deepEqual([a2.key_id, a2.file, a2.copy_status], ['k2', BackupService.rekeyName(String(a.file), 'k2'), 'stored']);
  assert.match(a2.file, /\.db\.k-k2\.enc$/);
  assert.notEqual(a2.sha256, a.sha256);
  assert.equal(existsSync(oldA), false, 'the old file goes once the record points at the new one');
  assert.equal(media.files.has(oldMedia), false, 'the copy written with the old key is replaced');
  assert.equal(media.files.has(a2.media_id), true);
  assert.deepEqual(await service.verify(a.id).then((v) => [v.checksumOk, v.integrity]), [true, 'ok']);
  assert.deepEqual(await service.rekey().then((x) => [x.reencrypted, x.skipped]), [0, 4], 'nothing left on another key');

  const onlyNew = testService(w.dir, { BACKUP_KEYS: `k2:${K2}` }, { store });
  await onlyNew.service.restore(a.id, { target: 'after-rekey.db', by: 'x' });
  const db = new DatabaseSync(join(w.dir, 'restores', 'after-rekey.db'), { readOnly: true });
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM items').get()?.n), 2);
  db.close();
  assert.equal(BackupService.rekeyName('app-x.db.k-k2.enc', 'k3'), 'app-x.db.k-k3.enc');

  const stranger = testService(w.dir, { BACKUP_KEYS: `k3:${K3}` }, { store });
  const files = readdirSync(join(w.dir, 'backups', 'app')).sort();
  await assert.rejects(stranger.service.rekey(), (/** @type {any} */ e) => e.code === 'KEY_UNKNOWN' && e.statusCode === 400 && e.details.keyIds.includes('k2'));
  assert.deepEqual(readdirSync(join(w.dir, 'backups', 'app')).sort(), files, 'nothing changed');
  assert.throws(() => stranger.service.restore(a.id, { target: 'x.db', by: 'x' }), code('KEY_UNKNOWN'));
  await assert.rejects(testService(w.dir, {}, { store }).service.rekey(), code('INVALID_STATE'), 'no active key');
});

test('rekey: recover() removes the duplicate a crash left during re-encryption, keeps every named file and every backup no record knows', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const { service, store, config } = testService(w.dir, { BACKUP_ENCRYPTION_KEY: K1 });
  const a = await service.run('app', { trigger: 'manual', by: 'x' });
  const dir = join(config.backupDir, 'app');
  const stray = BackupService.rekeyName(String(a.file), 'k2');
  writeFileSync(join(dir, stray), 'half done');
  writeFileSync(join(dir, `.${stray}.partial`), 'x');
  writeFileSync(join(dir, 'notes.txt'), 'not ours');
  writeFileSync(join(dir, 'logs-20260101T000000Z-0123abcd.db'), 'another source name');
  writeFileSync(join(dir, 'app-20260101T000000Z-0123abcd.db.enc'), 'a backup no record knows (a lost DB_PATH)');
  await service.recover();
  assert.deepEqual(readdirSync(dir).sort(), [String(a.file), 'app-20260101T000000Z-0123abcd.db.enc', 'logs-20260101T000000Z-0123abcd.db', 'notes.txt'].sort(), 'only the duplicate of a named backup goes');
  // A crash after the record moved to the new file but before the old one went: the old one goes.
  const a2 = BackupService.rekeyName(String(a.file), 'k2');
  writeFileSync(join(dir, a2), 'new');
  store.rekeyed(a.id, { file: a2, size: 3, sha256: 'x', keyId: 'k2' }, 1);
  await service.recover();
  assert.equal(readdirSync(dir).includes(String(a.file)), false);
  assert.equal(readdirSync(dir).includes(a2), true);
  assert.equal(store.get(a.id)?.status, 'ok');
  assert.equal(BackupService.stemOf('app', 'notes.txt'), '');
  assert.equal(BackupService.isBackupFileOf('app', 'app-20260101T000000Z-0123abcd.tar.gz.k-new_1.enc'), true);
  assert.equal(BackupService.isBackupFileOf('app', 'app-extra-20260101T000000Z-0123abcd.db'), false);
});

test('API: POST /v1/rekey is admin only and refuses source-scoped keys', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const { app } = await buildApp(w.dir, { BACKUP_ENCRYPTION_KEY: K1 });
  t.after(() => app.close());
  const run = JSON.parse((await app.inject({ method: 'POST', url: '/v1/sources/app/backups', headers: bearer(ADMIN_KEY) })).body).backup;
  assert.equal(run.keyId, 'default');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/rekey', headers: bearer(READ_KEY) })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/v1/rekey', headers: bearer(SCOPED_KEY) })).statusCode, 403);
  const r = await app.inject({ method: 'POST', url: '/v1/rekey', headers: bearer(ADMIN_KEY) });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(JSON.parse(r.body), { keyId: 'default', reencrypted: 0, skipped: 1, failed: [], interrupted: false });
});
