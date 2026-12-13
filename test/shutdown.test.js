import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../src/config.js';
import { testEnv } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the longest in-flight operation and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = Config.fromEnv(testEnv(mkdtempSync(join(tmpdir(), 'backup-shutdown-'))));
  assert.equal(c.forceExitMs, 25_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(c.forceExitMs, Config.COPY_STEP_MS + c.publisherCloseMs + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS, 'media off');
  const withMedia = Config.fromEnv(testEnv(mkdtempSync(join(tmpdir(), 'backup-shutdown-')), { MEDIA_URL: 'https://media.test', MEDIA_API_KEY: 'm'.repeat(40) }));
  assert.equal(withMedia.forceExitMs, 145_000, 'media on with the default MEDIA_TIMEOUT_MS');
  assert.ok(ecosystem.kill_timeout > withMedia.forceExitMs, 'kill_timeout covers media on');
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});

test('shutdown: a backup in progress stops at its next copy step; nothing new starts; encryption and hashing stop on the signal', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { writeFileSync, rmSync, readdirSync } = await import('node:fs');
  const { Cipher } = await import('../src/crypto/cipher.js');
  const { BackupService } = await import('../src/domain/backup-service.js');
  const { testService } = await import('./helpers.js');
  const dir = mkdtempSync(join(tmpdir(), 'backup-interrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const big = new DatabaseSync(join(dir, 'app.db'));
  big.exec('CREATE TABLE t (b BLOB)');
  const ins = big.prepare('INSERT INTO t VALUES (randomblob(4000))');
  big.exec('BEGIN');
  for (let i = 0; i < 3_000; i++) ins.run();
  big.exec('COMMIT');
  big.close();
  const { service, store } = testService(dir, { PAGES_PER_STEP: '5' });
  const running = service.run('app', { trigger: 'manual', by: 'x' });
  setImmediate(() => service.stopping.abort());
  const started = Date.now();
  const row = await running;
  await service.idle();
  assert.ok(Date.now() - started < Config.COPY_STEP_MS, 'within one copy step');
  assert.deepEqual([row.status, row.error], ['failed', 'interrupted: the service is shutting down']);
  assert.equal(readdirSync(join(dir, 'backups', 'app')).length, 0, 'no partial file is left');
  assert.equal(service.busy.size, 0);
  assert.throws(() => service.run('app', { trigger: 'manual', by: 'x' }), (/** @type {any} */ e) => e.code === 'SHUTTING_DOWN' && e.statusCode === 503);
  assert.equal(store.running().length, 0);

  const src = join(dir, 'plain.bin');
  writeFileSync(src, Buffer.alloc(4 * 1024 * 1024, 7));
  const stopped = AbortSignal.abort();
  await assert.rejects(Cipher.fromHex('ab'.repeat(32)).encrypt(src, join(dir, 'enc'), stopped), { name: 'AbortError' });
  await assert.rejects(BackupService.sha256(src, stopped), { name: 'AbortError' });
  const { Archive } = await import('../src/archive.js');
  await assert.rejects(Archive.create(src, join(dir, 'x.tar.gz'), stopped), /tar stopped/);
  await assert.rejects(Archive.entries(src, stopped), /tar stopped/);
});
