import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { Archive } from '../archive.js';
import { KeyRing } from '../crypto/key-ring.js';
import { EventPublisher } from '../events/event-publisher.js';
import { MediaNotFound } from '../net/media-client.js';
import { BackupError } from './errors.js';

/** @typedef {import('../types.js').BackupRow} BackupRow */
/** @typedef {import('../types.js').Source} Source */
/** @typedef {import('../types.js').BackupTrigger} BackupTrigger */

/**
 * Online SQLite backups. A backup copies the live file through SQLite's backup API (consistent
 * under WAL, writers keep going), switches the copy to a self-contained rollback-journal file,
 * runs `PRAGMA integrity_check`, records size and SHA-256 and only then moves it into place.
 * Backups, restores and safety copies run one at a time; a source already being backed up answers
 * `BUSY`. Restores never touch a live database unless `ALLOW_LIVE_RESTORE` is on, the caller
 * names the source again in `confirm` and the owning service is not running (or `force` is set).
 * Every long file operation takes the `stopping` signal and stops at its next chunk at shutdown.
 */
export class BackupService {
  static NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  static FAILED_KEPT = 50;
  /** Safety copies (`pre-restore`) kept per source; they do not count against RETENTION_COUNT. */
  static SAFETY_KEPT = 3;
  /** First retry of a failed copy to atc-media after this long; each further retry waits twice as long, up to COPY_BACKOFF_MAX_MS. */
  static COPY_BACKOFF_BASE_MS = 60_000;
  static COPY_BACKOFF_MAX_MS = 3_600_000;
  /** A live restore asks the owner's `/health` for at most this long; no answer counts as not running. */
  static OWNER_PROBE_MS = 2_000;
  /** Ids and orphans listed in one reconcile answer (the counts are complete). */
  static RECONCILE_LIST_MAX = 100;

  /**
   * @param {object} deps
   * @param {import('../config.js').Config} deps.config
   * @param {import('../store/backup-store.js').BackupStore} deps.store
   * @param {import('../net/media-client.js').MediaClient|null} [deps.media]
   * @param {EventPublisher} [deps.publisher]
   * @param {() => number} [deps.now]
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {typeof fetch} [deps.fetchImpl] for the owner `/health` probe
   */
  constructor({ config, store, media = null, publisher = new EventPublisher({ source: 'atc-backup', target: null }), now = Date.now, logger, fetchImpl = fetch }) {
    this.config = config;
    this.store = store;
    this.media = media;
    this.publisher = publisher;
    this.keys = new KeyRing(config.encryptionKeys, config.activeKeyId);
    this.fetch = fetchImpl;
    /** @type {Map<string, number>} */
    this.staleSent = new Map();
    this.rekeying = false;
    this.startedAt = now();
    this.now = now;
    this.logger = logger;
    this.stopping = new AbortController();
    /** @type {Set<string>} */
    this.busy = new Set();
    /** @type {Promise<unknown>} */
    this.chain = Promise.resolve();
  }

  /** @param {string} id @returns {Source} */
  source(id) {
    const s = this.config.sources.find((x) => x.id === id);
    if (!s) throw new BackupError('SOURCE_NOT_FOUND', `no source "${id}"`);
    return s;
  }

  /** Configured sources with their live file and backup summary. */
  async sources() {
    const summary = this.store.summary();
    const every = this.config.schedule.intervalMin * 60_000;
    return Promise.all(this.config.sources.map(async (s) => {
      const st = await stat(s.path).catch(() => null);
      const sum = summary.get(s.id);
      const lastAttempt = this.store.lastAttemptAt(s.id);
      return {
        id: s.id, kind: s.kind, file: basename(s.path), exists: s.kind === 'tree' ? st !== null : Boolean(st?.isFile()), size: st?.isFile() ? st.size : null,
        last: this.store.lastOf(s.id) ?? null, lastOkAt: sum?.lastOkAt ?? null, okCount: sum?.okCount ?? 0, bytes: sum?.bytes ?? 0,
        running: this.busy.has(s.id), lastDrill: this.store.lastDrilled(s.id),
        nextDueAt: every ? (lastAttempt === null ? this.now() : lastAttempt + every) : null,
      };
    }));
  }

  /** @param {string} id @returns {BackupRow} */
  get(id) {
    const row = this.store.get(id);
    if (!row) throw new BackupError('BACKUP_NOT_FOUND', `no backup "${id}"`);
    return row;
  }

  /** @param {BackupRow} row */
  pathOf(row) {
    return join(this.config.backupDir, row.source, /** @type {string} */ (row.file));
  }

  /** The stored file of a successful backup. @param {string} id */
  async file(id) {
    const row = this.#okRow(id);
    const path = this.pathOf(row);
    const st = await stat(path).catch(() => null);
    if (!st) throw new BackupError('INVALID_STATE', `the file of backup "${id}" is missing`);
    return { row, path, size: st.size };
  }

  /**
   * Back up one source now. Resolves with the finished row (status `ok` or `failed`).
   * @param {string} sourceId
   * @param {{ trigger: BackupTrigger, by: string }} o
   * @returns {Promise<BackupRow>}
   */
  run(sourceId, { trigger, by }) {
    const source = this.source(sourceId);
    this.#assertRunning();
    if (this.busy.has(source.id)) throw new BackupError('BUSY', `a backup of "${source.id}" is already running`);
    const id = BackupService.#id(this.now());
    // The row goes in before the source is marked busy: a failed insert must not leave it busy until a restart.
    this.store.insert(id, source.id, trigger, by, this.now());
    this.busy.add(source.id);
    return this.#serial(async () => {
      try {
        const row = await this.#backupInto(source, id);
        this.#announce(row);
        return row;
      } finally {
        this.busy.delete(source.id);
      }
    });
  }

  /** Re-hash the stored file, then (decrypting first when needed) check its content: `PRAGMA integrity_check` or a full read of the archive. @param {string} id */
  verify(id) {
    const row = this.#okRow(id);
    return this.#serial(async () => {
      const path = this.pathOf(row);
      if (!existsSync(path)) {
        this.store.setVerify(row.id, false, this.now());
        return { backup: this.get(row.id), checksumOk: false, integrity: 'file missing' };
      }
      const checksumOk = (await BackupService.sha256(path, this.stopping.signal)) === row.sha256;
      const integrity = await this.#withPlain(row, (plain) => this.#integrityOf(row, plain)).catch((err) => {
        if (this.stopping.signal.aborted || (err instanceof BackupError && err.code === 'KEY_UNKNOWN')) throw err;
        return err instanceof Error ? err.message : String(err);
      });
      this.store.setVerify(row.id, checksumOk && integrity === 'ok', this.now());
      return { backup: this.get(row.id), checksumOk, integrity };
    });
  }

  /**
   * Restore drill: unpack the backup into a scratch place under RESTORE_DIR as a real restore would
   * (decrypt, copy, open) and read it back: every table's row count for a database, every entry for an
   * archive. Records the outcome on the backup; a failed drill publishes `ops.backup.failed` (stage `drill`).
   * @param {string} id
   */
  drill(id) {
    const row = this.#okRow(id);
    return this.#serial(async () => {
      /** @type {Record<string, unknown>} */ let detail;
      let ok = false;
      const started = performance.now();
      try {
        const path = this.pathOf(row);
        if (!existsSync(path)) throw new Error('file missing');
        if ((await BackupService.sha256(path, this.stopping.signal)) !== row.sha256) throw new Error('checksum mismatch');
        await BackupService.#privateDir(this.config.restoreDir);
        const scratch = await mkdtemp(join(this.config.restoreDir, '.drill-'));
        try {
          detail = await this.#withPlain(row, async (plain) => {
            if (row.format === 'tar.gz') {
              const out = join(scratch, 'tree');
              await mkdir(out);
              await Archive.extract(plain, out, this.stopping.signal);
              return { entries: await Archive.entries(plain, this.stopping.signal) };
            }
            const copy = join(scratch, 'restored.db');
            await this.#copy(plain, copy);
            const integrity = BackupService.integrity(copy, true);
            if (integrity !== 'ok') throw new Error(`integrity check failed: ${integrity}`);
            return { integrity, tables: BackupService.tableCounts(copy) };
          });
          ok = true;
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      } catch (err) {
        // A drill cut off by shutdown proves nothing either way: not recorded.
        if (this.stopping.signal.aborted) throw err;
        detail = { error: err instanceof Error ? err.message : String(err) };
      }
      detail = { ...detail, ms: Math.round(performance.now() - started) };
      this.store.setDrill(row.id, ok, detail, this.now());
      if (!ok) this.publisher.publish('ops.backup.failed', { source: row.source, id: row.id, trigger: 'drill', stage: 'drill', error: String(detail.error) });
      return { backup: this.get(row.id), ok, detail };
    });
  }

  /** Row count of every user table of a database file. @param {string} path @returns {Record<string, number>} */
  static tableCounts(path) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      /** @type {Record<string, number>} */ const out = {};
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        out[String(t.name)] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${String(t.name).replace(/"/g, '""')}"`).get()?.n ?? 0);
      }
      return out;
    } finally {
      db.close();
    }
  }

  /** The cipher a backup was written with, picked by the key id on its record. @param {BackupRow} row */
  cipherOf(row) {
    const id = row.key_id ?? KeyRing.DEFAULT_ID;
    const cipher = this.keys.get(id);
    if (!cipher) throw new BackupError('KEY_UNKNOWN', `backup "${row.id}" is encrypted with key "${id}", which is not in BACKUP_KEYS or BACKUP_ENCRYPTION_KEY`, { keyId: id });
    return cipher;
  }

  /**
   * Run `fn` on the plain content of a backup: the stored file itself (or `from`, a downloaded copy), or a
   * temporary decrypted copy that is removed afterwards.
   * @template T @param {BackupRow} row @param {(plainPath: string) => Promise<T>} fn @param {string} [from] @returns {Promise<T>}
   */
  async #withPlain(row, fn, from = this.pathOf(row)) {
    if (!row.encrypted) return fn(from);
    const cipher = this.cipherOf(row);
    await BackupService.#privateDir(this.config.restoreDir);
    const tmp = join(this.config.restoreDir, `.plain-${randomBytes(6).toString('hex')}`);
    try {
      await cipher.decrypt(from, tmp, this.stopping.signal);
      return await fn(tmp);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /** `ok`, or the first problem found in the plain content of a backup. @param {BackupRow} row @param {string} plain */
  async #integrityOf(row, plain) {
    if (row.format === 'tar.gz') {
      return Archive.check(plain, this.stopping.signal).then(() => 'ok', (err) => {
        if (this.stopping.signal.aborted) throw err;
        return err instanceof Error ? err.message : String(err);
      });
    }
    return BackupService.integrity(plain, true);
  }

  /**
   * Write a backup out. Default: a new file (database) or directory (tree) `target` inside RESTORE_DIR
   * (`overwrite` replaces an existing one). With `live`, replace the source's live database instead; needs
   * ALLOW_LIVE_RESTORE, `confirm` equal to the source id, an owner that is not running (its `/health` from
   * BACKUP_OWNER_URLS does not answer and no connection holds the write lock) unless `force`, and takes a
   * safety backup first. Trees are never restored live: they are unpacked next to the others and put in
   * place by a person. `from: 'media'` restores the atc-media copy instead of the local file: it is
   * downloaded to a temporary file, checked against the recorded size and SHA-256, then written out the same way.
   * @param {string} id
   * @param {{ target?: string, overwrite?: boolean, live?: boolean, confirm?: string, force?: boolean, from?: 'local'|'media', by: string }} o
   */
  restore(id, o) {
    const row = this.#okRow(id);
    if (o.live) {
      if (row.format === 'tar.gz') throw new BackupError('INVALID_ARGUMENT', 'a tree backup cannot be restored live; restore it to a target and put the files in place yourself');
      if (!this.config.allowLiveRestore) throw new BackupError('LIVE_RESTORE_DISABLED', 'live restores are disabled; set ALLOW_LIVE_RESTORE=true on this service');
      if (o.confirm !== row.source) throw new BackupError('INVALID_ARGUMENT', `a live restore needs confirm set to the source id "${row.source}"`);
      if (o.target) throw new BackupError('INVALID_ARGUMENT', 'name either target or live, not both');
    } else if (!o.target || !BackupService.NAME_PATTERN.test(o.target)) {
      throw new BackupError('INVALID_ARGUMENT', 'target must be a plain file name (letters, digits, dot, dash, underscore)');
    } else if (o.force) {
      throw new BackupError('INVALID_ARGUMENT', 'force applies to a live restore only');
    }
    const fromMedia = o.from === 'media';
    if (fromMedia && (!this.media || row.copy_status !== 'stored' || !row.media_id)) {
      throw new BackupError('COPY_NOT_FOUND', this.media ? `backup "${row.id}" has no stored copy in atc-media` : 'off-host copies are off (MEDIA_URL is not set)');
    }
    if (row.encrypted) this.cipherOf(row); // KEY_UNKNOWN before anything is touched
    this.#assertRunning();
    const source = o.live ? this.source(row.source) : null;
    if (source) {
      if (this.busy.has(source.id)) throw new BackupError('BUSY', `a backup of "${source.id}" is running`);
      this.busy.add(source.id);
    }
    return this.#serial(async () => {
      /** @type {string|null} */ let downloaded = null;
      try {
        if (source && existsSync(source.path)) {
          const owner = await this.ownerRunning(source);
          if (owner && !o.force) throw new BackupError('OWNER_RUNNING', `the owner of "${source.id}" is running (${owner}); stop it first, or pass force`, { detectedBy: owner });
        }
        let from = this.pathOf(row);
        if (fromMedia) {
          downloaded = await this.#fetchCopy(row);
          from = downloaded;
        } else if (!existsSync(from) || (await BackupService.sha256(from, this.stopping.signal)) !== row.sha256) {
          this.store.setVerify(row.id, false, this.now());
          throw new BackupError('CHECKSUM_MISMATCH', `backup "${row.id}" does not match its recorded checksum; it was not restored`);
        }
        /** @type {string|null} */ let safetyBackupId = null;
        let dest;
        if (source) {
          dest = source.path;
          if (existsSync(dest)) {
            safetyBackupId = BackupService.#id(this.now());
            this.store.insert(safetyBackupId, source.id, 'pre-restore', o.by, this.now());
            const safety = await this.#backupInto(source, safetyBackupId);
            if (safety.status !== 'ok') throw new BackupError('INVALID_STATE', `the safety backup of the live database failed (${safety.error}); nothing was restored`, { safetyBackupId });
          }
        } else {
          dest = join(this.config.restoreDir, /** @type {string} */ (o.target));
          if (existsSync(dest) && !o.overwrite) throw new BackupError('TARGET_EXISTS', `"${o.target}" already exists in RESTORE_DIR; pass overwrite to replace it`);
        }
        // A live restore writes into the owning service's own directory, which keeps its mode.
        if (source) await mkdir(dirname(dest), { recursive: true });
        else await BackupService.#privateDir(this.config.restoreDir);
        const tmp = `${dest}.restore-${randomBytes(6).toString('hex')}`;
        let plainSha = /** @type {string} */ (row.sha256);
        let plainSize = Number(row.size);
        try {
          await this.#withPlain(row, async (plain) => {
            if (row.format === 'tar.gz') {
              plainSize = (await stat(plain)).size; // the archive's plain size; the restored tree is a directory
              await mkdir(tmp, { mode: 0o700 });
              await Archive.extract(plain, tmp, this.stopping.signal);
              return;
            }
            await this.#copy(plain, tmp);
            await chmod(tmp, 0o600);
            await BackupService.#fsync(tmp);
            plainSha = await BackupService.sha256(tmp, this.stopping.signal);
            // For an encrypted backup the GCM tag has vouched for the content; for a plain one the recorded checksum must match.
            if (!row.encrypted && plainSha !== row.sha256) throw new BackupError('CHECKSUM_MISMATCH', 'the written copy does not match the backup checksum');
          }, from);
          if (this.stopping.signal.aborted) throw new BackupError('SHUTTING_DOWN', 'the service is shutting down; nothing was restored');
          if (row.format === 'tar.gz') {
            if (existsSync(dest)) await rm(dest, { recursive: true, force: true });
          } else {
            // Old WAL/SHM sidecars belong to the replaced file and would corrupt the restored one.
            await Promise.all(['-wal', '-shm', '-journal'].map((x) => rm(`${dest}${x}`, { force: true })));
          }
          await rename(tmp, dest);
          if (row.format !== 'tar.gz') plainSize = (await stat(dest)).size; // the file as written, not the (encrypted) backup
        } finally {
          await rm(tmp, { recursive: true, force: true });
        }
        return { backup: this.get(row.id), live: Boolean(source), target: source ? source.id : /** @type {string} */ (o.target), size: plainSize, sha256: plainSha, safetyBackupId, from: fromMedia ? 'media' : 'local' };
      } finally {
        if (downloaded) await rm(downloaded, { force: true });
        if (source) this.busy.delete(source.id);
      }
    });
  }

  /**
   * Why the owner of a database source counts as running, or null: its `/health` (BACKUP_OWNER_URLS)
   * answers, or a connection holds the write lock (`BEGIN IMMEDIATE` probe).
   * @param {Source} source @returns {Promise<string|null>}
   */
  async ownerRunning(source) {
    if (source.ownerUrl) {
      try {
        const res = await this.fetch(`${source.ownerUrl}/health`, { redirect: 'error', signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(BackupService.OWNER_PROBE_MS)]) });
        await res.body?.cancel().catch(() => {});
        return `its /health answered ${res.status}`;
      } catch { /* not answering: not running, or not reachable from here; the lock probe still runs */ }
    }
    return BackupService.writerLocked(source.path) ? 'a connection holds the database write lock' : null;
  }

  /**
   * True when another connection holds the write lock of a database. The probe never holds the lock
   * itself: open, `busy_timeout = 0`, `BEGIN IMMEDIATE`, roll back at once, close. A file that does not
   * open as a database counts as unlocked (the safety backup then fails and nothing is restored).
   * @param {string} path
   */
  static writerLocked(path) {
    /** @type {DatabaseSync|undefined} */ let db;
    try {
      db = new DatabaseSync(path);
      db.exec('PRAGMA busy_timeout = 0');
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
      return false;
    } catch (err) {
      return /\b(locked|busy)\b/i.test(err instanceof Error ? err.message : String(err));
    } finally {
      try { db?.close(); } catch { /* close releases any lock even if rollback failed */ }
    }
  }

  /**
   * Download the atc-media copy of a backup next to its local file (a `.partial` name the start-up sweep
   * removes) and check it against the record. Returns the temporary path; the caller removes it.
   * @param {BackupRow} row
   */
  async #fetchCopy(row) {
    const dir = join(this.config.backupDir, row.source);
    await BackupService.#privateDir(this.config.backupDir);
    await BackupService.#privateDir(dir);
    const tmp = join(dir, `.${row.file}.media-${randomBytes(6).toString('hex')}.partial`);
    try {
      const got = await /** @type {import('../net/media-client.js').MediaClient} */ (this.media).download(/** @type {string} */ (row.media_id), tmp, { maxBytes: Number(row.size), signal: this.stopping.signal });
      if (got.size !== Number(row.size) || got.sha256 !== row.sha256) throw new BackupError('CHECKSUM_MISMATCH', `the atc-media copy of backup "${row.id}" does not match its recorded size and checksum; it was not restored`);
      return tmp;
    } catch (err) {
      await rm(tmp, { force: true });
      if (err instanceof BackupError || this.stopping.signal.aborted) throw err;
      if (err instanceof MediaNotFound) throw new BackupError('COPY_NOT_FOUND', `atc-media no longer has the copy of backup "${row.id}"; run POST /v1/reconcile to queue a new one`);
      throw new BackupError('MEDIA_ERROR', `downloading the atc-media copy failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Delete a finished backup and its file (and its media copy, best effort). @param {string} id */
  async delete(id) {
    const row = this.get(id);
    if (row.status === 'running') throw new BackupError('INVALID_STATE', 'a running backup cannot be deleted');
    await this.#remove(row);
  }

  /** Back up every source whose interval has passed. Called by the scheduler; never throws. */
  async tick() {
    const every = this.config.schedule.intervalMin * 60_000;
    if (!every) return;
    for (const s of this.config.sources) {
      if (this.stopping.signal.aborted) return;
      const last = this.store.lastAttemptAt(s.id);
      if (this.busy.has(s.id) || (last !== null && this.now() - last < every)) continue;
      try {
        const row = await this.run(s.id, { trigger: 'schedule', by: 'scheduler' });
        if (row.status !== 'ok') this.logger?.warn({ source: s.id, error: row.error }, 'scheduled backup failed');
      } catch (err) {
        this.logger?.error({ err, source: s.id }, 'scheduled backup failed');
      }
    }
    this.checkStale();
    await this.retryCopies();
    await this.#drillDue();
  }

  /** Pending copies to atc-media whose backoff has passed, tried again one at a time. Called by the scheduler; never throws. */
  async retryCopies() {
    if (!this.media) return;
    for (const row of this.store.copyDue(this.now(), 20)) {
      if (this.stopping.signal.aborted) return;
      await this.#serial(() => this.#upload(row.id)).catch((err) => this.logger?.error({ err, backup: row.id }, 'copy retry failed to run'));
    }
  }

  /**
   * Copy one backup to atc-media now, with a fresh retry budget (admin). A copy already stored is a
   * conflict: reconcile finds copies that went missing on the media side.
   * @param {string} id
   */
  copy(id) {
    const row = this.#okRow(id);
    if (!this.media) throw new BackupError('INVALID_STATE', 'off-host copies are off (MEDIA_URL is not set)');
    if (row.copy_status === 'stored') throw new BackupError('INVALID_STATE', `backup "${id}" already has a stored copy; POST /v1/reconcile re-queues copies missing in atc-media`);
    return this.#serial(async () => {
      this.store.copyQueue(id, this.now());
      await this.#upload(id);
      return this.get(id);
    });
  }

  /**
   * Compare the records with atc-media: a stored copy that atc-media no longer lists (or lists with another
   * size) and a copy that gave up are queued again; files of this service's media key that no record points
   * at are reported as orphans. Nothing is deleted on either side.
   */
  async reconcile() {
    const media = this.media;
    if (!media) throw new BackupError('INVALID_STATE', 'off-host copies are off (MEDIA_URL is not set)');
    /** @type {Map<string, { id: string, name: string, size: number }>} */
    const files = new Map();
    try {
      for await (const f of media.list(this.stopping.signal)) files.set(f.id, { id: f.id, name: f.name, size: f.size });
    } catch (err) {
      if (this.stopping.signal.aborted) throw new BackupError('SHUTTING_DOWN', 'the service is shutting down');
      throw new BackupError('MEDIA_ERROR', `listing atc-media failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rows = this.store.okAll();
    const now = this.now();
    /** @type {string[]} */ const requeued = [];
    let stored = 0;
    for (const row of rows) {
      const file = row.media_id ? files.get(row.media_id) : undefined;
      if (row.copy_status === 'stored' && file && file.size === Number(row.size)) { stored += 1; continue; }
      if (row.copy_status === 'pending') continue; // already queued
      const reason = row.copy_status === 'stored' ? 'the copy is missing in atc-media (reconcile)' : null;
      // Re-read: a copy may have finished while atc-media was being listed.
      if (this.store.get(row.id)?.copy_status !== row.copy_status) continue;
      this.store.copyQueue(row.id, now, reason);
      requeued.push(row.id);
    }
    const referenced = new Set(this.store.okAll().map((r) => r.media_id).filter(Boolean));
    const orphans = [...files.values()].filter((f) => !referenced.has(f.id));
    const max = BackupService.RECONCILE_LIST_MAX;
    return { checked: rows.length, mediaFiles: files.size, stored, requeued: requeued.length, requeuedIds: requeued.slice(0, max), orphans: orphans.length, orphanFiles: orphans.slice(0, max) };
  }

  /**
   * Re-encrypt every backup written with a key other than the active one, one backup per serial step
   * (backups and restores interleave). A key id no configured key matches is refused up front
   * (`KEY_UNKNOWN`, nothing changed). Each file is crash-safe: the new file is written under a new name,
   * read back with the new key and compared with the plaintext hash, renamed into place, then the record
   * is pointed at it and only then the old file goes; a crash in between leaves a file no record names,
   * which the start-up sweep removes. Stops between backups at shutdown (`interrupted`).
   */
  async rekey() {
    const active = this.keys.activeId;
    if (!active) throw new BackupError('INVALID_STATE', 'no encryption key is active (set BACKUP_KEYS and BACKUP_ACTIVE_KEY, or BACKUP_ENCRYPTION_KEY)');
    if (this.rekeying) throw new BackupError('BUSY', 'a re-encryption is already running');
    const rows = this.store.notWithKey(active);
    const unknown = [...new Set(rows.map((r) => r.key_id ?? KeyRing.DEFAULT_ID).filter((k) => !this.keys.has(k)))];
    if (unknown.length) throw new BackupError('KEY_UNKNOWN', `backups are encrypted with key ids that are not configured: ${unknown.join(', ')}; add them to BACKUP_KEYS first`, { keyIds: unknown });
    const skipped = this.store.okAll().length - rows.length;
    this.rekeying = true;
    let reencrypted = 0;
    let gone = 0;
    let interrupted = false;
    /** @type {{ id: string, error: string }[]} */ const failed = [];
    try {
      for (const row of rows) {
        if (this.stopping.signal.aborted) { interrupted = true; break; }
        try {
          if (await this.#serial(() => this.#rekeyOne(row.id, active))) reencrypted += 1;
          else gone += 1;
        } catch (err) {
          if (this.stopping.signal.aborted) { interrupted = true; break; }
          failed.push({ id: row.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    } finally {
      this.rekeying = false;
    }
    return { keyId: active, reencrypted, skipped: skipped + gone, failed, interrupted };
  }

  /** Name of a file re-encrypted with `keyId`: `<name>.db.k-<keyId>.enc`. @param {string} file @param {string} keyId */
  static rekeyName(file, keyId) {
    return file.replace(/(\.k-[a-z0-9_-]{1,32})?\.enc$/, `.k-${keyId}.enc`);
  }

  /** @param {string} id @param {string} keyId @returns {Promise<boolean>} false when the backup no longer needs it (deleted, or already on the key) */
  async #rekeyOne(id, keyId) {
    const row = this.store.get(id);
    if (!row || row.status !== 'ok' || !row.file || !row.encrypted || row.key_id === keyId) return false;
    const oldCipher = this.cipherOf(row);
    const newCipher = /** @type {import('../crypto/cipher.js').Cipher} */ (this.keys.get(keyId));
    const signal = this.stopping.signal;
    const path = this.pathOf(row);
    if (!existsSync(path) || (await BackupService.sha256(path, signal)) !== row.sha256) {
      this.store.setVerify(row.id, false, this.now());
      throw new BackupError('CHECKSUM_MISMATCH', `backup "${row.id}" does not match its recorded checksum; it was not re-encrypted`);
    }
    const name = BackupService.rekeyName(row.file, keyId);
    const dir = dirname(path);
    const tmp = join(dir, `.${name}.partial`);
    await BackupService.#privateDir(this.config.restoreDir);
    const plain = join(this.config.restoreDir, `.plain-${randomBytes(6).toString('hex')}`);
    try {
      await oldCipher.decrypt(path, plain, signal);
      const plainSha = await BackupService.sha256(plain, signal);
      await newCipher.encrypt(plain, tmp, signal);
      if ((await newCipher.plainSha256(tmp, signal)) !== plainSha) throw new BackupError('INTEGRITY_FAILED', `the re-encrypted file of backup "${row.id}" does not read back to the same content`);
      await BackupService.#fsync(tmp);
      const sha256 = await BackupService.sha256(tmp, signal);
      const { size } = await stat(tmp);
      if (signal.aborted) throw new BackupError('SHUTTING_DOWN', 'the service is shutting down');
      await rename(tmp, join(dir, name));
      if (!this.store.rekeyed(row.id, { file: name, size, sha256, keyId }, this.now())) {
        await rm(join(dir, name), { force: true }); // deleted meanwhile
        return false;
      }
      if (name !== row.file) await rm(path, { force: true });
    } finally {
      await Promise.all([rm(plain, { force: true }), rm(tmp, { force: true })]);
    }
    if (this.media) {
      // The old copy is encrypted with the old key: replace it, and delete it only once the new one is stored.
      const oldMediaId = row.media_id;
      this.store.copyQueue(row.id, this.now());
      await this.#upload(row.id);
      if (oldMediaId && this.store.get(row.id)?.copy_status === 'stored') {
        await this.media.delete(oldMediaId).catch((err) => this.logger?.warn({ backup: row.id, error: err instanceof Error ? err.message : String(err) }, 'could not delete the atc-media copy written with the old key'));
      }
    }
    return true;
  }

  /**
   * True when a source has had no successful backup for two intervals; a source that never succeeded
   * counts from the service start. The one definition behind `/v1/stats` and `ops.backup.stale`.
   * @param {number|null} lastOkAt @param {number} [now]
   */
  isStale(lastOkAt, now = this.now()) {
    const every = this.config.schedule.intervalMin * 60_000;
    return every > 0 && now - (lastOkAt ?? this.startedAt) >= 2 * every;
  }

  /** Restore drill of the newest backup of each source whose last drill is older than DRILL_INTERVAL_HOURS. Never throws. */
  async #drillDue() {
    const every = this.config.drillIntervalHours * 3_600_000;
    if (!every) return;
    for (const s of this.config.sources) {
      if (this.stopping.signal.aborted) return;
      const newest = this.store.newestOk(s.id);
      const last = this.store.lastDrillAt(s.id);
      if (!newest || (last !== null && this.now() - last < every)) continue;
      try { await this.drill(newest.id); } catch (err) { this.logger?.error({ err, source: s.id }, 'restore drill failed to run'); }
    }
  }

  /** Events for a finished backup: `backup.completed`, or `ops.backup.failed` for a failed copy or a failed media upload. @param {BackupRow} row */
  #announce(row) {
    const base = { source: row.source, id: row.id, trigger: row.trigger };
    if (row.status !== 'ok') this.publisher.publish('ops.backup.failed', { ...base, stage: 'backup', error: row.error });
    else if (row.media_error) this.publisher.publish('ops.backup.failed', { ...base, stage: 'upload', error: row.media_error });
    else this.publisher.publish('backup.completed', { ...base, size: row.size, sha256: row.sha256 });
  }

  /** `ops.backup.stale` once per interval for a source with no successful backup for two intervals (a source that never succeeded counts from the service start). */
  checkStale() {
    const every = this.config.schedule.intervalMin * 60_000;
    if (!every) return;
    const now = this.now();
    const sums = this.store.summary();
    for (const s of this.config.sources) {
      const lastOk = sums.get(s.id)?.lastOkAt ?? this.startedAt;
      if (!this.isStale(lastOk, now) || now - (this.staleSent.get(s.id) ?? 0) < every) continue;
      this.staleSent.set(s.id, now);
      this.publisher.publish('ops.backup.stale', { source: s.id, lastOkAt: sums.get(s.id)?.lastOkAt ?? null, ageSec: Math.floor((now - lastOk) / 1000) });
    }
  }

  /**
   * On start: rows left `running` by a crash become `failed`; partial backup files (also half-downloaded
   * media copies and half-written re-encryptions), decrypted scratch copies (`.plain-*`), drill directories
   * (`.drill-*`), half-written restore targets (`*.restore-*`) and the second file of a backup left by an
   * interrupted re-encryption (a file no record names beside one of the same backup that a record does
   * name) go. Files of backups no record knows at all are kept: a lost or replaced `DB_PATH` must never
   * cost the backups themselves.
   */
  async recover() {
    for (const row of this.store.running()) this.store.finishFailed(row.id, 'interrupted by a restart', this.now());
    /** @param {string} dir @param {(name: string) => boolean} match */
    const sweep = async (dir, match) => {
      const names = await readdir(dir).catch(() => /** @type {string[]} */ ([]));
      await Promise.all(names.filter(match).map((n) => rm(join(dir, n), { recursive: true, force: true })));
    };
    for (const s of this.config.sources) {
      const named = this.store.filesOf(s.id);
      const stems = new Set([...named].map((n) => BackupService.stemOf(s.id, n)).filter(Boolean));
      await sweep(join(this.config.backupDir, s.id), (n) => (n.startsWith('.') && n.includes('.partial')) || (!named.has(n) && stems.has(BackupService.stemOf(s.id, n))));
      await sweep(dirname(s.path), (n) => BackupService.RESTORE_SCRATCH.test(n) && n.startsWith(`${basename(s.path)}.restore-`));
    }
    await sweep(this.config.restoreDir, (n) => /^\.(plain|drill)-/.test(n) || BackupService.RESTORE_SCRATCH.test(n));
  }

  /** True for a file name this service gives a backup of `source`: `<source>-<stamp>-<8 hex>.db|.tar.gz[.k-<key>].enc`. @param {string} source @param {string} name */
  static isBackupFileOf(source, name) {
    return name.startsWith(`${source}-`) && /^-\d{8}T\d{6}Z-[0-9a-f]{8}\.(db|tar\.gz)(\.k-[a-z0-9_-]{1,32}\.enc|\.enc)?$/.test(name.slice(source.length));
  }

  /** The part of a backup file name that stays across re-encryptions (`<source>-<stamp>-<8 hex>.db`), or '' for other names. @param {string} source @param {string} name */
  static stemOf(source, name) {
    return BackupService.isBackupFileOf(source, name) ? name.replace(/(\.k-[a-z0-9_-]{1,32})?\.enc$/, '') : '';
  }

  /** Name of a restore target still being written: `<target>.restore-<12 hex>`. */
  static RESTORE_SCRATCH = /\.restore-[0-9a-f]{12}$/;

  /**
   * Run `fn` in the serial queue, after the backup or restore in progress (WAL shipping uses it).
   * @template T @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  exclusive(fn) {
    return this.#serial(fn);
  }

  /** Resolves when the operation in progress (if any) has finished. */
  idle() {
    return this.chain.then(() => undefined, () => undefined);
  }

  /** @param {string} path @param {AbortSignal} [signal] stops the read at the next chunk */
  static async sha256(path, signal) {
    const h = createHash('sha256');
    for await (const chunk of createReadStream(path, signal ? { signal } : {})) h.update(chunk);
    return h.digest('hex');
  }

  /** Stream a file into a new 0600 file; stops at the next chunk at shutdown. @param {string} src @param {string} dest */
  async #copy(src, dest) {
    await pipeline(createReadStream(src), createWriteStream(dest, { mode: 0o600 }), { signal: this.stopping.signal });
  }

  /**
   * `ok`, or the first problem `PRAGMA integrity_check` reports (or why the file would not open).
   * @param {string} path @param {boolean} readOnly
   */
  static integrity(path, readOnly) {
    let db;
    try {
      db = new DatabaseSync(path, { readOnly });
      const rows = db.prepare('PRAGMA integrity_check').all();
      return String(rows[0]?.integrity_check ?? 'no result');
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      db?.close();
    }
  }

  /**
   * @param {Source} source @param {string} id
   * @returns {Promise<BackupRow>}
   */
  async #backupInto(source, id) {
    const started = this.store.get(id);
    const dir = join(this.config.backupDir, source.id);
    const tree = source.kind === 'tree';
    const cipher = this.keys.active;
    const keyId = this.keys.activeId;
    const encrypted = cipher !== null;
    const signal = this.stopping.signal;
    const stamp = new Date(started?.started_at ?? this.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const file = `${source.id}-${stamp}-${id.slice(-8)}${tree ? '.tar.gz' : '.db'}${encrypted ? '.enc' : ''}`;
    const plainTmp = join(dir, `.${file}.plain.partial`);
    const tmp = join(dir, `.${file}.partial`);
    try {
      if (signal.aborted) throw new BackupError('SHUTTING_DOWN', 'interrupted: the service is shutting down');
      if (!existsSync(source.path)) throw new BackupError('SOURCE_MISSING', `the ${tree ? 'path' : 'database file'} of "${source.id}" does not exist`);
      await BackupService.#privateDir(this.config.backupDir);
      await BackupService.#privateDir(dir);
      // Copies hold other services' secrets: owner-only from the first byte (SQLite gives its journal the same mode).
      await writeFile(plainTmp, '', { mode: 0o600, flag: 'wx' });
      /** @type {number|null} */ let pages = null;
      if (tree) {
        await Archive.create(source.path, plainTmp, signal);
        await chmod(plainTmp, 0o600);
        await Archive.check(plainTmp, signal).catch((err) => { throw signal.aborted ? err : new BackupError('INTEGRITY_FAILED', `integrity check failed: ${err.message}`); });
      } else {
        const src = new DatabaseSync(source.path, { readOnly: true });
        try {
          // Throwing from progress ends the copy between two steps of PAGES_PER_STEP pages (shutdown).
          pages = await sqliteBackup(src, plainTmp, { rate: this.config.schedule.pagesPerStep, progress: () => { if (signal.aborted) throw new Error('interrupted: the service is shutting down'); } });
        } finally {
          src.close();
        }
        // A self-contained file: rollback journal instead of WAL, so the copy is one file with no sidecars.
        const copy = new DatabaseSync(plainTmp);
        try { copy.exec('PRAGMA journal_mode = DELETE'); } finally { copy.close(); }
        await chmod(plainTmp, 0o600);
        const integrity = BackupService.integrity(plainTmp, false);
        if (integrity !== 'ok') throw new BackupError('INTEGRITY_FAILED', `integrity check failed: ${integrity}`);
      }
      if (cipher) {
        await cipher.encrypt(plainTmp, tmp, signal);
        await rm(plainTmp, { force: true });
      } else {
        await rename(plainTmp, tmp);
      }
      await BackupService.#fsync(tmp);
      const sha256 = await BackupService.sha256(tmp, signal);
      const { size } = await stat(tmp);
      if (signal.aborted) throw new Error('interrupted: the service is shutting down');
      await rename(tmp, join(dir, file));
      this.store.finishOk(id, { file, size, sha256, pages, format: tree ? 'tar.gz' : 'sqlite', keyId }, this.now());
    } catch (err) {
      this.store.finishFailed(id, signal.aborted ? 'interrupted: the service is shutting down' : err instanceof Error ? err.message : String(err), this.now());
      return this.get(id);
    } finally {
      await Promise.all(['', '-journal', '-wal', '-shm'].flatMap((x) => [rm(`${plainTmp}${x}`, { force: true }), rm(`${tmp}${x}`, { force: true })]));
    }
    // A safety copy taken during a restore must not prune the backup being restored.
    if (started?.trigger !== 'pre-restore') await this.#prune(source.id);
    if (this.media) {
      this.store.copyQueue(id, this.now());
      await this.#upload(id);
    }
    return this.get(id);
  }

  /** Keep the newest RETENTION_COUNT successful backups, drop older than RETENTION_DAYS (never the newest); the newest SAFETY_KEPT safety copies apart. @param {string} source */
  async #prune(source) {
    const { retentionCount, retentionDays } = this.config.schedule;
    const cutoff = retentionDays ? this.now() - retentionDays * 86_400_000 : -Infinity;
    const ok = this.store.okOf(source);
    // Safety copies taken before a live restore are kept apart, so they never evict the scheduled backups.
    const regular = ok.filter((r) => r.trigger !== 'pre-restore');
    const safety = ok.filter((r) => r.trigger === 'pre-restore');
    for (const [i, row] of regular.entries()) if (i > 0 && (i >= retentionCount || row.started_at < cutoff)) await this.#remove(row);
    for (const [i, row] of safety.entries()) if (i >= BackupService.SAFETY_KEPT || row.started_at < cutoff) await this.#remove(row);
    for (const id of this.store.failedBeyond(source, BackupService.FAILED_KEPT)) this.store.delete(id);
  }

  /** Delay before retry number `attempts` (1 = the first retry) of a failed copy. @param {number} attempts */
  static copyBackoffMs(attempts) {
    return Math.min(BackupService.COPY_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1), BackupService.COPY_BACKOFF_MAX_MS);
  }

  /**
   * One upload attempt of a pending copy. A failure stays `pending` with the next try after the backoff,
   * or becomes `failed` (and publishes `ops.backup.failed`, stage `copy`) once COPY_RETRY_MAX retries
   * have failed. An upload cut off by shutdown is not counted: the copy stays due.
   * @param {string} id
   */
  async #upload(id) {
    const media = this.media;
    const row = this.store.get(id);
    if (!media || !row || row.status !== 'ok' || !row.file || row.copy_status !== 'pending') return;
    try {
      const type = row.encrypted ? 'application/vnd.atc-backup' : row.format === 'tar.gz' ? 'application/gzip' : 'application/vnd.sqlite3';
      const f = await media.upload(this.pathOf(row), row.file, type, this.stopping.signal);
      this.store.copyStored(id, f.id);
    } catch (err) {
      if (this.stopping.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      const attempts = Number(row.copy_attempts) + 1;
      const giveUp = attempts > this.config.copyRetryMax;
      this.store.copyFailed(id, message, giveUp ? 'failed' : 'pending', giveUp ? null : this.now() + BackupService.copyBackoffMs(attempts));
      this.logger?.warn({ backup: id, attempts, error: message }, giveUp ? 'backup copy to atc-media failed; retries spent' : 'backup copy to atc-media failed; will retry');
      if (giveUp && attempts > 1) this.publisher.publish('ops.backup.failed', { source: row.source, id: row.id, trigger: row.trigger, stage: 'copy', error: message });
    }
  }

  /** @param {BackupRow} row */
  async #remove(row) {
    if (row.file) await rm(this.pathOf(row), { force: true });
    if (row.media_id && this.media) {
      await this.media.delete(row.media_id).catch((err) => this.logger?.warn({ backup: row.id, error: err instanceof Error ? err.message : String(err) }, 'could not delete the atc-media copy'));
    }
    this.store.delete(row.id);
  }

  /** @param {string} id */
  #okRow(id) {
    const row = this.get(id);
    if (row.status !== 'ok' || !row.file) throw new BackupError('INVALID_STATE', `backup "${id}" is ${row.status}, not a usable backup`);
    return row;
  }

  /**
   * One backup or restore at a time. An operation cut off by shutdown answers `SHUTTING_DOWN`.
   * @template T @param {() => Promise<T>} fn @returns {Promise<T>}
   */
  #serial(fn) {
    const run = () => {
      if (this.stopping.signal.aborted) throw new BackupError('SHUTTING_DOWN', 'the service is shutting down');
      return fn().catch((err) => {
        if (this.stopping.signal.aborted && !(err instanceof BackupError)) throw new BackupError('SHUTTING_DOWN', 'interrupted: the service is shutting down');
        throw err;
      });
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** Nothing new starts once shutdown has begun (a started operation would leave its source busy). */
  #assertRunning() {
    if (this.stopping.signal.aborted) throw new BackupError('SHUTTING_DOWN', 'the service is shutting down');
  }

  /** Create (or tighten) a directory to owner-only access. @param {string} path */
  static async #privateDir(path) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await chmod(path, 0o700);
  }

  /** @param {string} path */
  static async #fsync(path) {
    const fh = await open(path, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
  }

  /** @param {number} now */
  static #id(now) {
    return `bk_${now.toString(36)}${randomBytes(8).toString('hex')}`;
  }
}
