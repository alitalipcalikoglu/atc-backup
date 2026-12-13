import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BackupError } from './errors.js';

/**
 * @typedef {object} WalSegment
 * @property {number} seq             Per source, increasing from 1.
 * @property {string} file            `<seq, 12 digits>.wal` inside `WAL_SHIP_DIR/<source>/`.
 * @property {number} size            Bytes: the 32-byte WAL header and whole frames only.
 * @property {number} frames
 * @property {number} pageSize
 * @property {number} checkpointSeq   From the WAL header; with the salts it names the WAL generation.
 * @property {number} salt1
 * @property {number} salt2
 * @property {string} sha256
 * @property {number} shippedAt       Epoch ms.
 */

/**
 * @typedef {object} WalManifest
 * @property {string} source
 * @property {WalSegment[]} segments  Oldest first.
 * @property {number|null} lastShippedAt
 * @property {number|null} lastCheckedAt
 * @property {string|null} lastError
 */

/**
 * Limited WAL shipping for a standby. Every `WAL_SHIP_INTERVAL_SEC`, for each shipped database source:
 * `PRAGMA wal_checkpoint(PASSIVE)` (never waits for, nor blocks, the owner), then a copy of the `-wal`
 * file cut at its last whole frame into `WAL_SHIP_DIR/<source>/<seq>.wal`, recorded in `manifest.json`
 * beside it; a WAL unchanged since the last segment ships nothing, and only the newest `WAL_SHIP_KEEP`
 * segments are kept. A segment is a byte copy of the live WAL: the frames written since the last
 * checkpoint reset, valid up to the first frame whose checksum fails (SQLite's own rule). This is not
 * point-in-time recovery: nothing here replays segments; a standby restores the newest snapshot and
 * may apply the segments of the same WAL generation by hand (README, "Out of scope by design").
 * Rounds run in the backup service's serial queue, so a ship never overlaps a backup or restore,
 * and the copy stops at its next chunk at shutdown.
 */
export class WalShipper {
  static HEADER = 32;
  static FRAME_HEADER = 24;
  static MAGIC = new Set([0x377f0682, 0x377f0683]);
  static MANIFEST = 'manifest.json';
  static SEGMENT_PATTERN = /^(\d{12})\.wal$/;

  /**
   * @param {object} deps
   * @param {import('../types.js').WalShip} deps.walShip
   * @param {import('../config.js').Config['sources']} deps.sources
   * @param {import('./backup-service.js').BackupService} deps.service  for its serial queue and stop signal
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   */
  constructor({ walShip, sources, service, now = Date.now, logger }) {
    this.walShip = walShip;
    this.sources = sources.filter((s) => walShip.sources.includes(s.id));
    this.service = service;
    this.now = now;
    this.logger = logger;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** @type {Promise<void>} */
    this.round = Promise.resolve();
    this.running = false;
  }

  /** True when the WAL of `sourceId` is shipped. @param {string} sourceId */
  ships(sourceId) { return this.sources.some((s) => s.id === sourceId); }

  /** Sweep half-written segments, then ship now and every interval. */
  async start() {
    for (const s of this.sources) {
      const dir = join(this.walShip.dir, s.id);
      const names = await readdir(dir).catch(() => /** @type {string[]} */ ([]));
      await Promise.all(names.filter((n) => n.startsWith('.') && n.endsWith('.partial')).map((n) => rm(join(dir, n), { force: true })));
    }
    const tick = () => { if (!this.running) this.round = this.shipAll(); };
    this.timer = setInterval(tick, this.walShip.intervalSec * 1000);
    this.timer.unref();
    setImmediate(tick);
  }

  /** Stop the timer and wait for the round in progress (its copy stops at the next chunk once `stopping` fires). */
  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.round;
  }

  /** One round over every shipped source. Never throws; a failure is kept as the source's `lastError`. */
  async shipAll() {
    this.running = true;
    try {
      for (const s of this.sources) {
        if (this.service.stopping.signal.aborted) return;
        try {
          await this.service.exclusive(() => this.ship(s.id));
        } catch (err) {
          if (this.service.stopping.signal.aborted) return;
          const message = err instanceof Error ? err.message : String(err);
          this.logger?.warn({ source: s.id, error: message }, 'WAL shipping failed');
          await this.#note(s.id, message).catch(() => {});
        }
      }
    } finally {
      this.running = false;
    }
  }

  /**
   * Checkpoint and copy the WAL of one source. Resolves with the new segment, or null when there was
   * nothing new to ship (no WAL, an empty one, or the same bytes as the newest segment).
   * @param {string} sourceId @returns {Promise<WalSegment|null>}
   */
  async ship(sourceId) {
    const source = this.sources.find((s) => s.id === sourceId);
    if (!source) throw new BackupError('INVALID_STATE', `WAL shipping is not enabled for "${sourceId}"`);
    if (!existsSync(source.path)) throw new Error(`the database file of "${sourceId}" does not exist`);
    const signal = this.service.stopping.signal;
    const dir = join(this.walShip.dir, sourceId);
    await WalShipper.#privateDir(this.walShip.dir);
    await WalShipper.#privateDir(dir);
    const manifest = await this.manifest(sourceId);
    const db = new DatabaseSync(source.path);
    // Kept open until the copy is done: the last connection to close would checkpoint and delete the WAL.
    try {
      db.exec('PRAGMA busy_timeout = 0');
      const mode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '');
      if (mode !== 'wal') throw new Error(`"${sourceId}" is not in WAL mode (journal_mode=${mode})`);
      db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
      const wal = `${source.path}-wal`;
      const st = await stat(wal).catch(() => null);
      if (!st || st.size <= WalShipper.HEADER) return this.#checked(manifest, null);
      const head = Buffer.alloc(WalShipper.HEADER);
      const fh = await open(wal, 'r');
      try { await fh.read(head, 0, WalShipper.HEADER, 0); } finally { await fh.close(); }
      if (!WalShipper.MAGIC.has(head.readUInt32BE(0))) throw new Error(`the WAL of "${sourceId}" has an unknown header`);
      const pageSize = head.readUInt32BE(8);
      const frameSize = WalShipper.FRAME_HEADER + pageSize;
      const frames = Math.floor((st.size - WalShipper.HEADER) / frameSize);
      if (frames === 0) return this.#checked(manifest, null);
      const size = WalShipper.HEADER + frames * frameSize;
      const seq = Math.max(manifest.segments.at(-1)?.seq ?? 0, await this.#highestOnDisk(dir)) + 1;
      const file = `${String(seq).padStart(12, '0')}.wal`;
      const tmp = join(dir, `.${file}.${randomBytes(4).toString('hex')}.partial`);
      try {
        const hash = createHash('sha256');
        const tap = new Transform({ transform(chunk, _enc, done) { hash.update(chunk); done(null, chunk); } });
        await pipeline(createReadStream(wal, { start: 0, end: size - 1 }), tap, createWriteStream(tmp, { mode: 0o600 }), { signal });
        const sha256 = hash.digest('hex');
        if (manifest.segments.at(-1)?.sha256 === sha256) return this.#checked(manifest, null);
        await chmod(tmp, 0o600);
        const fd = await open(tmp, 'r+');
        try { await fd.sync(); } finally { await fd.close(); }
        await rename(tmp, join(dir, file));
        /** @type {WalSegment} */
        const segment = { seq, file, size, frames, pageSize, checkpointSeq: head.readUInt32BE(12), salt1: head.readUInt32BE(16), salt2: head.readUInt32BE(20), sha256, shippedAt: this.now() };
        manifest.segments.push(segment);
        const drop = manifest.segments.splice(0, Math.max(0, manifest.segments.length - this.walShip.keep));
        manifest.lastShippedAt = segment.shippedAt;
        await this.#checked(manifest, segment);
        await Promise.all(drop.map((d) => rm(join(dir, d.file), { force: true })));
        return segment;
      } finally {
        await rm(tmp, { force: true });
      }
    } finally {
      db.close();
    }
  }

  /** @param {string} sourceId @returns {Promise<WalManifest>} */
  async manifest(sourceId) {
    const path = join(this.walShip.dir, sourceId, WalShipper.MANIFEST);
    const raw = await readFile(path, 'utf8').catch(() => null);
    /** @type {WalManifest} */
    const empty = { source: sourceId, segments: [], lastShippedAt: null, lastCheckedAt: null, lastError: null };
    if (raw === null) return empty;
    try {
      const m = JSON.parse(raw);
      return { ...empty, ...m, segments: Array.isArray(m.segments) ? m.segments : [] };
    } catch {
      return empty; // a damaged manifest is rewritten on the next segment; the files stay
    }
  }

  /**
   * Segments newest first, keyset paged on `seq`.
   * @param {string} sourceId @param {{ limit: number, beforeSeq?: number }} q
   */
  async list(sourceId, { limit, beforeSeq }) {
    const m = await this.manifest(sourceId);
    const rows = m.segments.filter((s) => beforeSeq === undefined || s.seq < beforeSeq).sort((a, b) => b.seq - a.seq).slice(0, limit + 1);
    return { rows, lastShippedAt: m.lastShippedAt, lastCheckedAt: m.lastCheckedAt, lastError: m.lastError };
  }

  /** Record a round with no new segment (or the one just added) and clear the last error. @param {WalManifest} m @param {WalSegment|null} segment */
  async #checked(m, segment) {
    m.lastCheckedAt = this.now();
    m.lastError = null;
    await this.#write(m);
    return segment;
  }

  /** @param {string} sourceId @param {string} error */
  async #note(sourceId, error) {
    const m = await this.manifest(sourceId);
    m.lastCheckedAt = this.now();
    m.lastError = error.slice(0, 500);
    await WalShipper.#privateDir(this.walShip.dir);
    await WalShipper.#privateDir(join(this.walShip.dir, sourceId));
    await this.#write(m);
  }

  /** Atomic: a temporary file renamed over the manifest. @param {WalManifest} m */
  async #write(m) {
    const path = join(this.walShip.dir, m.source, WalShipper.MANIFEST);
    const tmp = `${join(this.walShip.dir, m.source)}/.${WalShipper.MANIFEST}.${randomBytes(4).toString('hex')}.partial`;
    await writeFile(tmp, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, path);
  }

  /** Highest segment number among the files, so a lost manifest never reuses a number. @param {string} dir */
  async #highestOnDisk(dir) {
    const names = await readdir(dir).catch(() => /** @type {string[]} */ ([]));
    return names.reduce((max, n) => { const m = WalShipper.SEGMENT_PATTERN.exec(n); return m ? Math.max(max, Number(m[1])) : max; }, 0);
  }

  /** @param {string} path */
  static async #privateDir(path) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
  }
}
