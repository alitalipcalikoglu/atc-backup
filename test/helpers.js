import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Config } from '../src/config.js';
import { Database } from '../src/db.js';
import { BackupService } from '../src/domain/backup-service.js';
import { BackupApi } from '../src/http/backup-api.js';
import { MediaNotFound } from '../src/net/media-client.js';
import { BackupStore } from '../src/store/backup-store.js';

export const ADMIN_KEY = 'a'.repeat(40);
export const READ_KEY = 'r'.repeat(40);
export const SCOPED_KEY = 's'.repeat(40);

/** A clock tests move by hand. */
export function manualClock(start = 1_800_000_000_000) {
  const c = { t: start, now: () => c.t, advance: (/** @type {number} */ ms) => { c.t += ms; } };
  return c;
}

/**
 * A temp workspace with two live WAL databases (`app`, `logs`) kept open for writing, as a running service would.
 * @returns {{ dir: string, live: Record<string, DatabaseSync>, cleanup: () => void }}
 */
export function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'atc-backup-test-'));
  /** @type {Record<string, DatabaseSync>} */
  const live = {};
  for (const id of ['app', 'logs']) {
    const db = new DatabaseSync(join(dir, `${id}.db`));
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO items (name) VALUES (?), (?)').run(`${id}-1`, `${id}-2`);
    live[id] = db;
  }
  return { dir, live, cleanup: () => { for (const db of Object.values(live)) { try { db.close(); } catch { /* closed by the test */ } } rmSync(dir, { recursive: true, force: true }); } };
}

/** @param {string} dir @param {Record<string, string>} [overrides] */
export function testEnv(dir, overrides = {}) {
  return {
    PORT: '0', ALLOW_EPHEMERAL_PORT: 'true', ALLOW_INSECURE_URLS: 'true', LOG_LEVEL: 'silent', DB_PATH: ':memory:',
    BACKUP_DIR: join(dir, 'backups'), RESTORE_DIR: join(dir, 'restores'),
    BACKUP_SOURCES: `app=${join(dir, 'app.db')},logs=${join(dir, 'logs.db')},gone=${join(dir, 'missing.db')}`,
    BACKUP_API_KEYS: `console:${ADMIN_KEY}:admin,dash:${READ_KEY}:read,ops:${SCOPED_KEY}:admin:app`,
    ...overrides,
  };
}

/** @param {string} dir @param {Record<string, string>} [overrides] @param {{ now?: () => number, media?: any, publisher?: any, fetchImpl?: any, store?: BackupStore }} [o] */
export function testService(dir, overrides, o = {}) {
  const config = Config.fromEnv(testEnv(dir, overrides));
  const db = new Database(':memory:');
  const store = o.store ?? new BackupStore(db);
  const service = new BackupService({ config, store, media: o.media ?? null, publisher: o.publisher, now: o.now, fetchImpl: o.fetchImpl });
  return { config, db, store, service };
}

/** @param {string} dir @param {Record<string, string>} [overrides] @param {object} [deps] @param {{ now?: () => number, media?: any, fetchImpl?: any }} [o] */
export async function buildApp(dir, overrides, deps = {}, o = {}) {
  const t = testService(dir, overrides, o);
  const app = await new BackupApi({ ...t, version: readServiceVersion(import.meta.url), ...deps }).build();
  await app.ready();
  return { app, ...t };
}

/**
 * The name atc-media gives an upload: the last extension is replaced by the one of the type it finds in the bytes.
 * @param {string} name @param {Buffer} buf
 */
export function storedName(name, buf) {
  const head = buf.subarray(0, 16).toString('latin1');
  const ext = head === 'SQLite format 3\0' ? 'sqlite' : head.startsWith('\x1f\x8b') ? 'gz' : 'atcbk';
  return `${name.replace(/\.[A-Za-z0-9]{1,8}$/, '')}.${ext}`;
}

/**
 * An in-memory atc-media with the MediaClient surface the service uses.
 * @returns {{ files: Map<string, { id: string, name: string, size: number, buf: Buffer }>, upload: any, download: any, list: any, delete: any }}
 */
export function fakeMedia() {
  /** @type {Map<string, { id: string, name: string, size: number, buf: Buffer }>} */
  const files = new Map();
  let n = 0;
  return {
    files,
    upload: async (/** @type {string} */ path, /** @type {string} */ name) => { const buf = readFileSync(path); const id = `m${++n}`; files.set(id, { id, name: storedName(name, buf), size: buf.length, buf }); return { id, size: buf.length }; },
    download: async (/** @type {string} */ id, /** @type {string} */ dest) => {
      const f = files.get(id);
      if (!f) throw new MediaNotFound(id);
      writeFileSync(dest, f.buf, { mode: 0o600 });
      return { size: f.buf.length, sha256: createHash('sha256').update(f.buf).digest('hex') };
    },
    list: async function* () { for (const f of files.values()) yield { id: f.id, name: f.name, size: f.size, sha256: createHash('sha256').update(f.buf).digest('hex') }; },
    delete: async (/** @type {string} */ id) => { files.delete(id); },
  };
}

/** @param {string} key */
export function bearer(key) {
  return { authorization: `Bearer ${key}` };
}
