import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { WalShipper } from '../src/domain/wal-shipper.js';
import { ADMIN_KEY, READ_KEY, SCOPED_KEY, bearer, buildApp, manualClock, testEnv, testService, workspace } from './helpers.js';

test('Config: WAL_SHIP_DIR turns WAL shipping on for every database source or the listed ones', () => {
  const c = Config.fromEnv(testEnv('/w', { WAL_SHIP_DIR: '/ship', BACKUP_TREES: 'blobs=/t' }));
  assert.deepEqual(c.walShip, { dir: '/ship', sources: ['app', 'logs', 'gone'], intervalSec: 300, keep: 288 });
  const some = Config.fromEnv(testEnv('/w', { WAL_SHIP_DIR: '/ship', WAL_SHIP_SOURCES: 'app', WAL_SHIP_INTERVAL_SEC: '60', WAL_SHIP_KEEP: '10' }));
  assert.deepEqual([some.walShip?.sources, some.walShip?.intervalSec, some.walShip?.keep], [['app'], 60, 10]);
  assert.equal(Config.fromEnv(testEnv('/w')).walShip, null);
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv('/w', o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ WAL_SHIP_SOURCES: 'app' }, /needs WAL_SHIP_DIR/);
  bad({ WAL_SHIP_DIR: '/ship', WAL_SHIP_SOURCES: 'nope' }, /not a BACKUP_SOURCES id/);
  bad({ WAL_SHIP_DIR: '/ship', BACKUP_TREES: 'blobs=/t', WAL_SHIP_SOURCES: 'blobs' }, /not a BACKUP_SOURCES id/);
  bad({ WAL_SHIP_DIR: '/w/backups/wal' }, /outside BACKUP_DIR/);
  bad({ WAL_SHIP_DIR: '/w' }, /outside BACKUP_DIR/);
  bad({ WAL_SHIP_DIR: '/ship', WAL_SHIP_INTERVAL_SEC: '1' }, /WAL_SHIP_INTERVAL_SEC/);
  bad({ WAL_SHIP_DIR: '/ship', WAL_SHIP_KEEP: '0' }, /WAL_SHIP_KEEP/);
});

test('WAL shipping: checkpoint, whole-frame copies into numbered segments with a manifest, unchanged WAL ships nothing, retention', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const clock = manualClock();
  const ship = join(w.dir, 'ship');
  const { service, config } = testService(w.dir, { WAL_SHIP_DIR: ship, WAL_SHIP_SOURCES: 'app,gone', WAL_SHIP_KEEP: '2' }, { now: clock.now });
  const shipper = new WalShipper({ walShip: /** @type {any} */ (config.walShip), sources: config.sources, service, now: clock.now });
  const s1 = await shipper.ship('app');
  assert.ok(s1);
  assert.deepEqual([s1.seq, s1.file, s1.pageSize > 0, s1.frames > 0, s1.size], [1, '000000000001.wal', true, true, 32 + s1.frames * (24 + s1.pageSize)]);
  const seg = readFileSync(join(ship, 'app', s1.file));
  assert.equal(seg.length, s1.size);
  assert.ok(WalShipper.MAGIC.has(seg.readUInt32BE(0)));
  assert.equal((statSync(join(ship, 'app')).mode & 0o777), 0o700);
  assert.equal((statSync(join(ship, 'app', s1.file)).mode & 0o777), 0o600);
  assert.equal(await shipper.ship('app'), null, 'the same WAL ships nothing');

  const write = (/** @type {number} */ n) => { for (let i = 0; i < n; i++) w.live.app.prepare('INSERT INTO items (name) VALUES (?)').run(`row-${i}-${'x'.repeat(500)}`); };
  write(20);
  clock.advance(1000);
  const s2 = await shipper.ship('app');
  write(20);
  const s3 = await shipper.ship('app');
  assert.deepEqual([s2?.seq, s3?.seq], [2, 3]);
  assert.deepEqual(readdirSync(join(ship, 'app')).sort(), ['000000000002.wal', '000000000003.wal', 'manifest.json'], 'WAL_SHIP_KEEP=2');
  const manifest = JSON.parse(readFileSync(join(ship, 'app', 'manifest.json'), 'utf8'));
  assert.deepEqual([manifest.source, manifest.segments.map((/** @type {any} */ x) => x.seq), manifest.lastError], ['app', [2, 3], null]);

  await shipper.shipAll();
  const gone = await shipper.manifest('gone');
  assert.match(String(gone.lastError), /does not exist/, 'a failure is kept on the source, the round goes on');
  await assert.rejects(shipper.ship('logs'), /not enabled/);

  // A lost manifest never reuses a segment number.
  writeFileSync(join(ship, 'app', 'manifest.json'), 'not json');
  write(5);
  const s4 = await shipper.ship('app');
  assert.equal(s4?.seq, 4);
  assert.equal(existsSync(join(ship, 'app', '000000000004.wal')), true);
});

test('WAL segments over a snapshot: every generation in order rolls forward; the newest segment alone corrupts the copy (as documented)', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const ship = join(w.dir, 'ship');
  const { service, config } = testService(w.dir, { WAL_SHIP_DIR: ship, WAL_SHIP_SOURCES: 'app' });
  const shipper = new WalShipper({ walShip: /** @type {any} */ (config.walShip), sources: config.sources, service });
  const app = w.live.app;
  app.exec('PRAGMA wal_autocheckpoint = 0; CREATE INDEX items_name ON items (name)');
  const write = (/** @type {string} */ tag, /** @type {number} */ n) => {
    const s = app.prepare('INSERT INTO items (name) VALUES (?)');
    app.exec('BEGIN');
    for (let i = 0; i < n; i++) s.run(`${tag}-${i % 40}-${'x'.repeat(300)}`);
    app.exec('COMMIT');
  };
  write('base', 1000);
  const snap = await service.run('app', { trigger: 'manual', by: 'x' });
  assert.equal(snap.status, 'ok');
  write('a', 800);
  const g1 = await shipper.ship('app');
  write('b', 200); // the first write after a complete checkpoint starts a new WAL generation
  const g2 = await shipper.ship('app');
  assert.ok(g1 && g2);
  assert.equal(g2.checkpointSeq, g1.checkpointSeq + 1, 'generations are numbered consecutively by checkpointSeq');
  assert.notEqual(g2.salt1, g1.salt1);

  /** Snapshot copy with the given segments applied one after the other, as the README tells an operator to. @param {string} name @param {import('../src/domain/wal-shipper.js').WalSegment[]} segs */
  const restore = (name, segs) => {
    const file = join(w.dir, `${name}.db`);
    copyFileSync(service.pathOf(service.get(snap.id)), file);
    for (const s of segs) {
      copyFileSync(join(ship, 'app', s.file), `${file}-wal`);
      const db = new DatabaseSync(file);
      try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } catch (err) { return { check: err instanceof Error ? err.message : String(err), rows: [] }; } finally { db.close(); }
    }
    const db = new DatabaseSync(file);
    try {
      const check = String(db.prepare('PRAGMA integrity_check').get()?.integrity_check);
      const rows = db.prepare("SELECT substr(name, 1, instr(name, '-') - 1) AS tag, count(*) AS n FROM items GROUP BY tag ORDER BY tag").all().map((r) => `${r.tag}:${r.n}`);
      return { check, rows };
    } catch (err) {
      return { check: err instanceof Error ? err.message : String(err), rows: [] };
    } finally {
      db.close();
    }
  };
  assert.deepEqual(restore('chain', [g1, g2]), { check: 'ok', rows: ['a:800', 'app:2', 'b:200', 'base:1000'] });
  const skipped = restore('newest-only', [g2]);
  assert.notEqual(skipped.check, 'ok', 'a skipped generation is not harmless: SQLite applies the frames and the copy is damaged');
});

test('API: GET /v1/sources/:id/wal pages segments newest first; INVALID_CURSOR; sources without shipping are a conflict', async (t) => {
  const w = workspace();
  t.after(w.cleanup);
  const ship = join(w.dir, 'ship');
  const t0 = testService(w.dir, { WAL_SHIP_DIR: ship, WAL_SHIP_SOURCES: 'app,logs' });
  const shipper = new WalShipper({ walShip: /** @type {any} */ (t0.config.walShip), sources: t0.config.sources, service: t0.service });
  await shipper.ship('app');
  w.live.app.exec("INSERT INTO items (name) VALUES ('more')");
  await shipper.ship('app');
  const { app } = await buildApp(w.dir, { WAL_SHIP_DIR: ship, WAL_SHIP_SOURCES: 'app,logs' }, { walShipper: shipper });
  t.after(() => app.close());
  const r = bearer(READ_KEY);
  const p1 = JSON.parse((await app.inject({ method: 'GET', url: '/v1/sources/app/wal?limit=1', headers: r })).body);
  assert.deepEqual([p1.items.length, p1.items[0].seq, typeof p1.nextCursor, p1.lastError], [1, 2, 'string', null]);
  const p2 = JSON.parse((await app.inject({ method: 'GET', url: `/v1/sources/app/wal?limit=1&cursor=${p1.nextCursor}`, headers: r })).body);
  assert.deepEqual([p2.items[0].seq, p2.nextCursor], [1, null]);
  const bad = await app.inject({ method: 'GET', url: '/v1/sources/app/wal?cursor=bm9wZQ', headers: r });
  assert.deepEqual([bad.statusCode, JSON.parse(bad.body).error.code], [400, 'INVALID_CURSOR']);
  const off = await app.inject({ method: 'GET', url: '/v1/sources/gone/wal', headers: r });
  assert.deepEqual([off.statusCode, JSON.parse(off.body).error.code], [409, 'INVALID_STATE']);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/sources/logs/wal', headers: bearer(SCOPED_KEY) })).statusCode, 403, 'source scope');
  assert.equal((await app.inject({ method: 'GET', url: '/v1/sources/nope/wal', headers: bearer(ADMIN_KEY) })).statusCode, 404);
  const empty = JSON.parse((await app.inject({ method: 'GET', url: '/v1/sources/logs/wal', headers: r })).body);
  assert.deepEqual([empty.items, empty.nextCursor], [[], null]);
});
