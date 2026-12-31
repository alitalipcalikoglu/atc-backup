import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { EventPublisher } from '@atc-web/atc-service-core/events';
import { ResponseBody } from '@atc-web/atc-service-core/http';
import { Archive } from '../archive.js';
import { KeyRing } from '../crypto/key-ring.js';
import { BackupManifest } from './backup-manifest.js';
import { MediaStorageProbe } from './media-storage-probe.js';
import { SqliteCheck } from './sqlite-check.js';
import { MediaNotFound } from '../net/media-client.js';
import { BackupError } from './errors.js';

/** @typedef {import('../types.js').BackupRow} BackupRow */
/** @typedef {import('../types.js').Source} Source */
/** @typedef {import('../types.js').BackupTrigger} BackupTrigger */

/**
 * Online SQLite backups. A backup copies the live file through SQLite's backup API from one pinned
 * snapshot (consistent under WAL, writers keep going and never restart the copy), switches the copy to a self-contained rollback-journal file,
 * runs `PRAGMA integrity_check`, records size and SHA-256 and only then moves it into place.
 * Backups, restores and safety copies run one at a time; a source already being backed up answers
 * `BUSY`. One backup may take BACKUP_TIMEOUT_MS, so no source can hold the queue for good. Restores never touch a live database unless `ALLOW_LIVE_RESTORE` is on, the caller
 * names the source again in `confirm` and the owning service is not running (or `force` is set).
 * Every long file operation takes the `stopping` signal and stops at its next chunk at shutdown.
 */
export class BackupService {
  static NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  static FAILED_KEPT = 50;
  /** Safety copies (`pre-restore`) kept per source; they do not count against RETENTION_COUNT. */
  static SAFETY_KEPT = 3;

  /** Journals that belong to a database file's content; `-shm` is only an index SQLite rebuilds. */
  static JOURNALS = Object.freeze(['-wal', '-journal']);

  /** Errors of a safety backup that say the live file itself is damaged: there is nothing a restore could spoil. */
  static DAMAGED = /^integrity check failed|malformed|file is not a database/;
  /** First retry of a failed copy to atc-media after this long; each further retry waits twice as long, up to COPY_BACKOFF_MAX_MS. */
  static COPY_BACKOFF_BASE_MS = 60_000;
  static COPY_BACKOFF_MAX_MS = 3_600_000;
  /** A live restore asks the owner's `/health` for at most this long; no answer counts as not running. */
  static OWNER_PROBE_MS = 2_000;
  /** First retry of a failed scheduled backup this long after it ended; each further failure waits twice as long, up to the interval. */
  static RETRY_BASE_MS = 300_000;
  /** Stored copies looked for inside a tree to tell whether it holds the receiving atc-media's storage. */
  static PROBE_COPIES = 50;
  static SELF_CONTAINING = 'not copied: this tree holds the storage of the atc-media instance behind MEDIA_URL, so every copy would contain the earlier ones; add the source to MEDIA_COPY_EXCLUDE';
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
    /** Tree sources proven to hold the storage of the receiving atc-media. @type {Set<string>} */
    this.selfContaining = new Set();
    this.rekeying = false;
    this.importing = false;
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
    return Promise.all(this.config.sources.map(async (s) => {
      const st = await stat(s.path).catch(() => null);
      const sum = summary.get(s.id);
      return {
        id: s.id, kind: s.kind, file: basename(s.path), exists: s.kind === 'tree' ? st !== null : Boolean(st?.isFile()), size: st?.isFile() ? st.size : null,
        last: this.store.lastOf(s.id) ?? null, lastOkAt: sum?.lastOkAt ?? null, okCount: sum?.okCount ?? 0, bytes: sum?.bytes ?? 0,
        running: this.busy.has(s.id), lastDrill: this.store.lastDrilled(s.id),
        nextDueAt: this.nextDueAt(s.id), mediaCopy: this.mediaCopy(s.id),
      };
    }));
  }

  /**
   * When the schedule backs a source up next, or null when it is manual only: one interval after the start of
   * the newest attempt, or, when that one failed, RETRY_BASE_MS after it ended, doubling with every further
   * failure up to the interval.
   * @param {string} sourceId @returns {number|null}
   */
  nextDueAt(sourceId) {
    const every = this.config.schedule.intervalMin * 60_000;
    if (!every) return null;
    const last = this.store.lastAttempt(sourceId);
    if (!last) return this.now();
    if (!last.failed) return last.startedAt + every;
    return (last.finishedAt ?? last.startedAt) + Math.min(BackupService.RETRY_BASE_MS * 2 ** (this.store.failuresInARow(sourceId) - 1), every);
  }

  /** Whether backups of a source are copied to atc-media; those of a source that is not configured (any more) never are, because nothing says they may be. @param {string} sourceId @returns {import('../types.js').MediaCopyState} */
  mediaCopy(sourceId) {
    if (!this.media) return 'off';
    if (!this.config.sources.some((s) => s.id === sourceId) || this.config.media?.exclude.includes(sourceId)) return 'excluded';
    return this.selfContaining.has(sourceId) ? 'self-containing' : 'on';
  }

  /**
   * Look for the receiving atc-media's storage inside every tree that would be copied to it. A tree that
   * holds a stored copy is proven and its copies are refused; one that holds some atc-media storage before
   * any copy exists cannot be told apart yet, so it is named in the log and checked again at its first copy.
   * Called at start-up.
   */
  async probeTrees() {
    for (const s of this.config.sources) {
      if (s.kind !== 'tree' || this.mediaCopy(s.id) !== 'on') continue;
      const storages = await MediaStorageProbe.storages(s.path);
      if (!storages.length || await this.#provenSelfContaining(s, storages)) continue;
      if (!this.store.copiedHashes(1).length) this.logger?.warn({ source: s.id }, 'this tree holds an atc-media storage; if it belongs to the instance behind MEDIA_URL, add the source to MEDIA_COPY_EXCLUDE');
    }
  }

  /** @param {Source} source @param {string[]} [storages] */
  async #provenSelfContaining(source, storages) {
    const dirs = storages ?? await MediaStorageProbe.storages(source.path);
    if (!dirs.length || !(await MediaStorageProbe.holds(dirs, this.store.copiedHashes(BackupService.PROBE_COPIES)))) return false;
    this.selfContaining.add(source.id);
    this.logger?.error({ source: source.id }, BackupService.SELF_CONTAINING);
    return true;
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
            const check = { signal: this.stopping.signal, timeoutMs: this.config.checkTimeoutMs };
            const integrity = await SqliteCheck.integrity(copy, { ...check, readOnly: true });
            if (integrity !== 'ok') throw new Error(`integrity check failed: ${integrity}`);
            return { integrity, tables: await SqliteCheck.tableCounts(copy, check) };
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

  /** The cipher a backup was written with, picked by the key id on its record. @param {BackupRow} row */
  cipherOf(row) {
    const id = String(row.key_id);
    const cipher = this.keys.get(id);
    if (!cipher) throw new BackupError('KEY_UNKNOWN', `backup "${row.id}" is encrypted with key "${id}", which is not in BACKUP_KEYS`, { keyId: id });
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
    return SqliteCheck.integrity(plain, { readOnly: true, signal: this.stopping.signal, timeoutMs: this.config.checkTimeoutMs });
  }

  /**
   * Write a backup out. Default: a new file (database) or directory (tree) `target` inside RESTORE_DIR
   * (`overwrite` replaces an existing one). With `live`, replace the source's live database instead; needs
   * ALLOW_LIVE_RESTORE, `confirm` equal to the source id, an owner that is not running (its `/health` from
   * BACKUP_OWNER_URLS does not answer and no connection holds the write lock) unless `force`, and takes a
   * safety backup first; a live file too damaged for one is kept as it is under RESTORE_DIR (`damagedCopy`). Trees are never restored live: they are unpacked next to the others and put in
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
      throw new BackupError('COPY_NOT_FOUND', this.media ? `backup "${row.id}" has no stored copy in atc-media` : 'copies to atc-media are off (MEDIA_URL is not set)');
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
      /** @type {string|null} */ let damagedCopy = null;
      const rawName = `${o.live ? row.source : ''}-damaged-${BackupManifest.stamp(this.now())}-${randomBytes(3).toString('hex')}.db`;
      try {
        if (source && existsSync(source.path)) {
          // Before anything opens the file: SQLite may drop the journal of a damaged database on its own.
          await this.#keepRaw(source, rawName, BackupService.JOURNALS);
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
            if (safety.status !== 'ok' && !this.stopping.signal.aborted && BackupService.DAMAGED.test(String(safety.error))) {
              await this.#keepRaw(source, rawName, ['']);
              damagedCopy = rawName;
              this.logger?.warn({ source: source.id, copy: rawName }, 'the live database is damaged; it was kept as it is in RESTORE_DIR before the restore');
            } else if (safety.status !== 'ok') throw new BackupError('INVALID_STATE', `the safety backup of the live database failed (${safety.error}); nothing was restored`, { safetyBackupId });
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
        return { backup: this.get(row.id), live: Boolean(source), target: source ? source.id : /** @type {string} */ (o.target), size: plainSize, sha256: plainSha, safetyBackupId: damagedCopy ? null : safetyBackupId, damagedCopy, from: fromMedia ? 'media' : 'local' };
      } finally {
        if (downloaded) await rm(downloaded, { force: true });
        if (source && !damagedCopy) await Promise.all(BackupService.JOURNALS.map((x) => rm(join(this.config.restoreDir, `${rawName}${x}`), { force: true })));
        if (source) this.busy.delete(source.id);
      }
    });
  }

  /**
   * Copy parts of a live database byte for byte into RESTORE_DIR, so whatever can still be salvaged from a
   * damaged one outlives the restore. A failure stops the restore.
   * @param {Source} source @param {string} name @param {readonly string[]} parts File name suffixes; missing files are skipped.
   */
  async #keepRaw(source, name, parts) {
    await BackupService.#privateDir(this.config.restoreDir);
    for (const x of parts) {
      if (!existsSync(`${source.path}${x}`)) continue;
      const to = join(this.config.restoreDir, `${name}${x}`);
      await this.#copy(`${source.path}${x}`, to);
      await BackupService.#fsync(to);
    }
    await BackupService.#fsyncDir(this.config.restoreDir);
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
        await ResponseBody.discard(res);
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

  /**
   * Back up every source that is due (`nextDueAt`; none with BACKUP_INTERVAL_MIN=0), then retry the copies and
   * run the drills that are due: those concern the manual backups just as well. Called by the scheduler; never throws.
   */
  async tick() {
    for (const s of this.config.sources) {
      if (this.stopping.signal.aborted) return;
      const due = this.nextDueAt(s.id);
      if (due === null || due > this.now() || this.busy.has(s.id)) continue;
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
    if (!this.media) throw new BackupError('INVALID_STATE', 'copies to atc-media are off (MEDIA_URL is not set)');
    const state = this.mediaCopy(row.source);
    if (state !== 'on') throw new BackupError('INVALID_STATE', state === 'excluded' ? `"${row.source}" is in MEDIA_COPY_EXCLUDE or no longer configured; its backups are not copied` : BackupService.SELF_CONTAINING);
    if (row.copy_status === 'stored') throw new BackupError('INVALID_STATE', `backup "${id}" already has a stored copy; POST /v1/reconcile re-queues copies missing in atc-media`);
    return this.#serial(async () => {
      this.store.copyQueue(id, this.now());
      await this.#upload(id);
      return this.get(id);
    });
  }

  /**
   * Compare the records with atc-media. A backup without a stored copy adopts a file of the same name, size and
   * SHA-256 that no record names (an upload whose answer was lost, or records rebuilt by `importFiles`);
   * otherwise a copy that is missing, has another size or checksum, or gave up is queued again. Backups of sources that
   * are not copied are left alone. Files of this service's media key that no record names are reported as orphans.
   * `deleteOrphans` deletes the named ones: only files that carry a backup file name, that still no record
   * names when their turn comes in the serial queue, and whose backup is not lying unregistered in
   * BACKUP_DIR (import it first). Nothing is deleted without being named.
   * @param {{ deleteOrphans?: string[] }} [o]
   */
  async reconcile({ deleteOrphans = [] } = {}) {
    const media = this.media;
    if (!media) throw new BackupError('INVALID_STATE', 'copies to atc-media are off (MEDIA_URL is not set)');
    /** @type {Map<string, { id: string, name: string, size: number, sha256: string }>} */
    const files = new Map();
    try {
      for await (const f of media.list(this.stopping.signal)) files.set(f.id, f);
    } catch (err) {
      if (this.stopping.signal.aborted) throw new BackupError('SHUTTING_DOWN', 'the service is shutting down');
      throw new BackupError('MEDIA_ERROR', `listing atc-media failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const rows = this.store.okAll();
    const now = this.now();
    /** Files a record could adopt, by name. @type {Map<string, { id: string, size: number, sha256: string }[]>} */
    const free = new Map();
    for (const f of files.values()) if (!this.store.hasMediaId(f.id)) { const name = BackupService.nameFromMedia(f.name); free.set(name, [...(free.get(name) ?? []), f]); }
    /** @type {string[]} */ const requeued = [];
    let stored = 0;
    let adopted = 0;
    for (const row of rows) {
      const file = row.media_id ? files.get(row.media_id) : undefined;
      if (row.copy_status === 'stored' && file && file.size === Number(row.size) && file.sha256 === row.sha256) { stored += 1; continue; }
      if (row.copy_status === 'pending') continue; // already queued
      // Re-read: a copy may have finished while atc-media was being listed.
      const fresh = this.store.get(row.id);
      if (fresh?.status !== 'ok' || fresh.copy_status !== row.copy_status || fresh.media_id !== row.media_id) continue;
      const twin = free.get(String(row.file))?.find((f) => f.size === Number(row.size) && f.sha256 === row.sha256);
      if (twin) {
        this.store.copyStored(row.id, twin.id);
        adopted += 1;
        stored += 1;
        continue;
      }
      if (['excluded', 'self-containing'].includes(this.mediaCopy(row.source))) {
        if (row.copy_status) this.store.copyNone(row.id, null);
        continue;
      }
      this.store.copyQueue(row.id, now, row.copy_status === 'stored' ? 'the copy is missing in atc-media (reconcile)' : null);
      requeued.push(row.id);
    }
    /** @type {string[]} */ const deleted = [];
    /** @type {{ id: string, reason: string }[]} */ const kept = [];
    for (const id of new Set(deleteOrphans)) {
      const reason = await this.#serial(() => this.#deleteOrphan(id, files.get(id)));
      if (reason === null) deleted.push(id);
      else kept.push({ id, reason });
    }
    const orphans = [...files.values()].filter((f) => !deleted.includes(f.id) && !this.store.hasMediaId(f.id)).map((f) => ({ id: f.id, name: f.name, size: f.size }));
    const max = BackupService.RECONCILE_LIST_MAX;
    return { checked: rows.length, mediaFiles: files.size, stored, adopted, requeued: requeued.length, requeuedIds: requeued.slice(0, max), orphans: orphans.length, orphanFiles: orphans.slice(0, max), orphansDeleted: deleted, orphansKept: kept };
  }

  /** Delete one orphan from atc-media. @param {string} id @param {{ name: string }|undefined} file as listed @returns {Promise<string|null>} why it was kept, or null when it is gone */
  async #deleteOrphan(id, file) {
    if (!file) return 'atc-media does not list this file';
    if (this.store.hasMediaId(id)) return 'a backup record names this file';
    const name = BackupService.nameFromMedia(file.name);
    const at = name.search(/-\d{8}T\d{6}Z-[0-9a-f]{8}\./);
    const source = at > 0 ? name.slice(0, at) : '';
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(source) || !BackupService.isBackupFileOf(source, name)) return 'not a backup file of this service';
    const stem = BackupService.stemOf(source, name);
    const known = this.store.filesOf(source);
    const local = await readdir(join(this.config.backupDir, source)).catch(() => /** @type {string[]} */ ([]));
    if (![...known].some((n) => BackupService.stemOf(source, n) === stem) && local.some((n) => BackupService.stemOf(source, n) === stem)) return 'its backup lies unregistered in BACKUP_DIR; run POST /v1/import first';
    try {
      await /** @type {import('../net/media-client.js').MediaClient} */ (this.media).delete(id, this.stopping.signal);
      return null;
    } catch (err) {
      if (this.stopping.signal.aborted) throw err;
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * Register backup files that lie in BACKUP_DIR without a record, from the manifests beside them: the way
   * back after this service lost its own database. Everything read from disk is checked (`BackupManifest`:
   * every field, and that name, folder and manifest agree; the file is a regular one of the recorded size
   * and SHA-256; an encrypted one is opened with its key). With BACKUP_KEYS the manifest must also carry a
   * signature by a key of the ring. `allowUnauthenticated` takes files without one, or whose key is not
   * configured; they stay marked (`authenticated` false), as every import does on a service without keys,
   * where nothing can be proven. A signature that does not hold is always refused. A record that exists is never changed, nothing on disk is moved or deleted. One file per
   * serial step, so backups interleave. Folders of sources that are not configured are not read.
   * @param {{ allowUnauthenticated?: boolean }} [o]
   */
  async importFiles({ allowUnauthenticated = false } = {}) {
    if (this.importing) throw new BackupError('BUSY', 'an import is already running');
    this.#assertRunning();
    this.importing = true;
    let files = 0;
    let registered = 0;
    let unauthenticated = 0;
    let interrupted = false;
    /** @type {string[]} */ const imported = [];
    /** @type {{ source: string, file: string, reason: string }[]} */ const skipped = [];
    try {
      for (const s of this.config.sources) {
        const names = (await readdir(join(this.config.backupDir, s.id)).catch(() => /** @type {string[]} */ ([]))).filter((n) => BackupService.isBackupFileOf(s.id, n)).sort();
        for (const name of names) {
          if (this.stopping.signal.aborted) { interrupted = true; break; }
          files += 1;
          if (this.store.filesOf(s.id).has(name)) { registered += 1; continue; }
          try {
            const row = await this.#serial(() => this.#importOne(s.id, name, allowUnauthenticated));
            imported.push(row.id);
            if (row.unauthenticated !== null) unauthenticated += 1;
          } catch (err) {
            if (this.stopping.signal.aborted) { interrupted = true; break; }
            skipped.push({ source: s.id, file: name, reason: err instanceof Error ? err.message : String(err) });
          }
        }
      }
    } finally {
      this.importing = false;
    }
    const max = BackupService.RECONCILE_LIST_MAX;
    return { files, registered, imported: imported.length, importedIds: imported.slice(0, max), unauthenticated, skipped: skipped.length, skippedFiles: skipped.slice(0, max), interrupted };
  }

  /** @param {string} source @param {string} name @param {boolean} allowUnauthenticated @returns {Promise<import('../types.js').ImportRow>} the new record; throws the reason a file is skipped */
  async #importOne(source, name, allowUnauthenticated) {
    const dir = join(this.config.backupDir, source);
    const m = await BackupManifest.read(dir, source, name, this.now(), this.keys);
    const cipher = m.key_id === null ? null : this.keys.get(m.key_id);
    if (!allowUnauthenticated) {
      if (m.key_id !== null && !cipher) throw new Error(`the file is encrypted with key "${m.key_id}", which is not in BACKUP_KEYS`);
      if (m.unauthenticated !== null && (this.keys.enabled || m.unauthenticated !== BackupManifest.UNSIGNED)) throw new Error(m.unauthenticated);
    }
    if (this.store.get(m.id)) throw new Error(`a record "${m.id}" exists already`);
    const path = join(dir, name);
    const st = await lstat(path).catch(() => null);
    if (!st?.isFile()) throw new Error('not a regular file');
    if (st.size !== m.size) throw new Error(`the file has ${st.size} bytes, its manifest says ${m.size}`);
    if ((await BackupService.sha256(path, this.stopping.signal)) !== m.sha256) throw new Error('the file does not match the checksum in its manifest');
    if (cipher) await cipher.plainSha256(path, this.stopping.signal); // throws unless the authentication tag holds
    if (!this.store.importRow(m)) throw new Error(`a record "${m.id}" exists already`);
    return m;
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
    if (!active) throw new BackupError('INVALID_STATE', 'no encryption key is active (set BACKUP_KEYS, and BACKUP_ACTIVE_KEY when it lists more than one key)');
    if (this.rekeying) throw new BackupError('BUSY', 'a re-encryption is already running');
    const rows = this.store.notWithKey(active);
    const unknown = [...new Set(rows.map((r) => String(r.key_id)).filter((k) => !this.keys.has(k)))];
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
      await BackupManifest.write(dir, { ...row, file: name, size, sha256, key_id: keyId, finished_at: Number(row.finished_at) }, this.keys);
      await BackupService.#fsyncDir(dir);
      if (!this.store.rekeyed(row.id, { file: name, size, sha256, keyId }, this.now())) {
        await BackupService.#removeFile(dir, name); // deleted meanwhile
        return false;
      }
      if (name !== row.file) await BackupService.#removeFile(dir, row.file);
    } finally {
      await Promise.all([rm(plain, { force: true }), rm(tmp, { force: true })]);
    }
    await this.#replaceOldCopy(row);
    return true;
  }

  /**
   * After a re-encryption the copy in atc-media still opens with the old key: upload the new file (when the
   * source is copied) and delete the old copy, only once the new one is stored. Throws when the old copy
   * stays, so the backup is reported under `failed`; no record names it then, and reconcile lists it as an orphan.
   * @param {BackupRow} old the record before the re-encryption
   */
  async #replaceOldCopy(old) {
    if (this.mediaCopy(old.source) === 'on') {
      this.store.copyQueue(old.id, this.now());
      await this.#upload(old.id);
    } else if (old.copy_status || old.media_id) this.store.copyNone(old.id, null);
    if (!old.media_id) return;
    const stays = (/** @type {string} */ why) => new Error(`the backup was re-encrypted, but its atc-media copy "${old.media_id}" written with key "${old.key_id}" is still there (${why}); delete it with POST /v1/reconcile and deleteOrphans`);
    if (!this.media) throw stays('MEDIA_URL is not set');
    if (this.store.get(old.id)?.copy_status === 'pending' || this.store.get(old.id)?.copy_status === 'failed') throw stays('the new copy is not stored yet');
    try {
      await this.media.delete(old.media_id, this.stopping.signal);
    } catch (err) {
      throw stays(err instanceof Error ? err.message : String(err));
    }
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
   * name) go, with their manifests and those of files that are gone. Files of backups no record knows at all
   * are kept: a lost or replaced `DB_PATH` must never cost the backups themselves (`importFiles` registers them
   * again). A backup recorded without a manifest beside its file gets one, and so does one whose manifest
   * carries no valid signature although a key is active now (written before the keys, or with a key that is gone).
   */
  async recover() {
    for (const row of this.store.running()) {
      this.store.finishFailed(row.id, 'interrupted by a restart', this.now());
      // Stopped between moving the file into place and recording it: the record says failed, so its file goes too.
      const dir = join(this.config.backupDir, row.source);
      const file = (await readdir(dir).catch(() => /** @type {string[]} */ ([]))).find((n) => BackupService.isBackupFileOf(row.source, n) && n.startsWith(`${row.source}-${BackupManifest.stamp(Number(row.started_at))}-${row.id.slice(-8)}.`));
      if (file) await BackupService.#removeFile(dir, file);
    }
    /** @param {string} dir @param {(name: string) => boolean} match */
    const sweep = async (dir, match) => {
      const names = await readdir(dir).catch(() => /** @type {string[]} */ ([]));
      await Promise.all(names.filter(match).map((n) => rm(join(dir, n), { recursive: true, force: true })));
    };
    for (const s of this.config.sources) {
      const named = this.store.filesOf(s.id);
      const stems = new Set([...named].map((n) => BackupService.stemOf(s.id, n)).filter(Boolean));
      const dir = join(this.config.backupDir, s.id);
      await sweep(dir, (n) => (n.startsWith('.') && n.includes('.partial')) || (!named.has(n) && stems.has(BackupService.stemOf(s.id, n))));
      const left = new Set(await readdir(dir).catch(() => /** @type {string[]} */ ([])));
      await sweep(dir, (n) => n.endsWith(BackupManifest.SUFFIX) && BackupService.isBackupFileOf(s.id, n.slice(0, -BackupManifest.SUFFIX.length)) && !left.has(n.slice(0, -BackupManifest.SUFFIX.length)));
      await sweep(dirname(s.path), (n) => BackupService.RESTORE_SCRATCH.test(n) && n.startsWith(`${basename(s.path)}.restore-`));
    }
    await sweep(this.config.restoreDir, (n) => /^\.(plain|drill)-/.test(n) || BackupService.RESTORE_SCRATCH.test(n));
    for (const row of this.store.okAll()) {
      if (!row.file || !existsSync(this.pathOf(row))) continue;
      const dir = dirname(this.pathOf(row));
      if (existsSync(BackupManifest.nameOf(this.pathOf(row)))) {
        if (!row.authenticated || !this.keys.enabled) continue;
        if (await BackupManifest.read(dir, row.source, row.file, this.now(), this.keys).then((m) => m.unauthenticated === null, () => false)) continue;
      }
      await BackupManifest.write(dir, { ...row, file: row.file, size: Number(row.size), sha256: String(row.sha256), finished_at: Number(row.finished_at) }, this.keys)
        .catch((err) => this.logger?.warn({ backup: row.id, error: err instanceof Error ? err.message : String(err) }, 'could not write the manifest of a backup'));
    }
  }

  /** True for a file name this service gives a backup of `source`: `<source>-<stamp>-<8 hex>.db|.tar.gz[.k-<key>].enc`. @param {string} source @param {string} name */
  static isBackupFileOf(source, name) {
    return name.startsWith(`${source}-`) && BackupManifest.FILE_TAIL.test(name.slice(source.length));
  }

  /**
   * The name a file had here before atc-media replaced its last extension by the one of the type it found
   * in the bytes: `.db` is stored as `.sqlite`, `.enc` as `.atcbk`; `.tar.gz` stays.
   * @param {string} name
   */
  static nameFromMedia(name) {
    return name.replace(/\.sqlite$/, '.db').replace(/\.atcbk$/, '.enc');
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
    // A timer of its own, not AbortSignal.timeout: that one is unref'd and ends no wait in an otherwise idle process.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error('deadline')), this.config.schedule.timeoutMs);
    const signal = AbortSignal.any([this.stopping.signal, deadline.signal]);
    const why = () => (this.stopping.signal.aborted ? 'interrupted: the service is shutting down' : `the backup took longer than ${this.config.schedule.timeoutMs} ms (BACKUP_TIMEOUT_MS)`);
    const stamp = BackupManifest.stamp(started?.started_at ?? this.now());
    const file = `${source.id}-${stamp}-${id.slice(-8)}${tree ? '.tar.gz' : '.db'}${encrypted ? '.enc' : ''}`;
    const plainTmp = join(dir, `.${file}.plain.partial`);
    const tmp = join(dir, `.${file}.partial`);
    try {
      if (signal.aborted) throw new Error(why());
      if (!existsSync(source.path)) throw new BackupError('SOURCE_MISSING', `the ${tree ? 'path' : 'database file'} of "${source.id}" does not exist`);
      await BackupService.#privateDir(this.config.backupDir);
      await BackupService.#privateDir(dir);
      // Copies hold other services' secrets: owner-only from the first byte (SQLite gives its journal the same mode).
      await writeFile(plainTmp, '', { mode: 0o600, flag: 'wx' });
      /** @type {number|null} */ let pages = null;
      if (tree) {
        await Archive.create(source.path, plainTmp, signal, source.exclude);
        await chmod(plainTmp, 0o600);
        await Archive.check(plainTmp, signal).catch((err) => { throw signal.aborted ? err : new BackupError('INTEGRITY_FAILED', `integrity check failed: ${err.message}`); });
      } else {
        const src = new DatabaseSync(source.path, { readOnly: true });
        try {
          // One read transaction for the whole copy: without it every commit of the owner between two steps sends the
          // copy back to the first page, and a busy database is never done. Only under WAL, where a reader blocks no
          // writer; with a rollback journal it would lock the owner out, so there the deadline is the only bound.
          if (src.prepare('PRAGMA journal_mode').get()?.journal_mode === 'wal') {
            src.exec('BEGIN');
            src.prepare('SELECT COUNT(*) FROM sqlite_master').get(); // the first read takes the snapshot
          }
          // Throwing from progress ends the copy between two steps of PAGES_PER_STEP pages (shutdown).
          pages = await sqliteBackup(src, plainTmp, { rate: this.config.schedule.pagesPerStep, progress: () => { if (signal.aborted) throw new Error(why()); } });
        } finally {
          src.close();
        }
        // A self-contained file: rollback journal instead of WAL, so the copy is one file with no sidecars.
        const copy = new DatabaseSync(plainTmp);
        try { copy.exec('PRAGMA journal_mode = DELETE'); } finally { copy.close(); }
        await chmod(plainTmp, 0o600);
        const integrity = await SqliteCheck.integrity(plainTmp, { readOnly: false, signal, timeoutMs: this.config.checkTimeoutMs });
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
      if (signal.aborted) throw new Error(why());
      const format = tree ? 'tar.gz' : 'sqlite';
      const finishedAt = this.now();
      await rename(tmp, join(dir, file));
      await BackupManifest.write(dir, { ...this.get(id), file, size, sha256, pages, format, key_id: keyId, finished_at: finishedAt }, this.keys);
      await BackupService.#fsyncDir(dir);
      this.store.finishOk(id, { file, size, sha256, pages, format, keyId }, finishedAt);
    } catch (err) {
      await BackupService.#removeFile(dir, file);
      this.store.finishFailed(id, signal.aborted ? why() : err instanceof Error ? err.message : String(err), this.now());
      return this.get(id);
    } finally {
      clearTimeout(timer);
      await Promise.all(['', '-journal', '-wal', '-shm'].flatMap((x) => [rm(`${plainTmp}${x}`, { force: true }), rm(`${tmp}${x}`, { force: true })]));
    }
    // A safety copy taken during a restore must not prune the backup being restored.
    if (started?.trigger !== 'pre-restore') await this.#prune(source.id);
    if (this.media && this.mediaCopy(source.id) !== 'excluded') {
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
   * have failed. An upload cut off by shutdown is not counted: the copy stays due. A source that is not
   * copied gets no copy: excluded ones silently, a self-containing tree with the reason in `media_error`. A tree
   * is probed before its backup goes out and again right after, when the copy itself is the proof (it is
   * deleted again), so not even the first copy of a tree nests.
   * @param {string} id
   */
  async #upload(id) {
    const media = this.media;
    const row = this.store.get(id);
    if (!media || !row || row.status !== 'ok' || !row.file || row.copy_status !== 'pending') return;
    const tree = this.config.sources.find((s) => s.id === row.source && s.kind === 'tree');
    if (tree && this.mediaCopy(tree.id) === 'on') await this.#provenSelfContaining(tree);
    const state = this.mediaCopy(row.source);
    if (state !== 'on') { this.store.copyNone(id, state === 'excluded' ? null : BackupService.SELF_CONTAINING); return; }
    try {
      const type = row.encrypted ? 'application/vnd.atc-backup' : row.format === 'tar.gz' ? 'application/gzip' : 'application/vnd.sqlite3';
      const f = await media.upload(this.pathOf(row), row.file, type, this.stopping.signal);
      this.store.copyStored(id, f.id);
      if (tree && await this.#provenSelfContaining(tree)) {
        this.store.copyNone(id, BackupService.SELF_CONTAINING);
        await media.delete(f.id, this.stopping.signal).catch((err) => this.logger?.warn({ backup: id, mediaId: f.id, error: err instanceof Error ? err.message : String(err) }, 'could not delete the refused atc-media copy'));
      }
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
    if (row.file) await BackupService.#removeFile(join(this.config.backupDir, row.source), row.file);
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

  /** Remove a backup file, then its manifest. @param {string} dir @param {string} file */
  static async #removeFile(dir, file) {
    await rm(join(dir, file), { force: true });
    await rm(join(dir, BackupManifest.nameOf(file)), { force: true });
  }

  /** Make renames in a directory durable. @param {string} dir */
  static async #fsyncDir(dir) {
    const fh = await open(dir, 'r');
    try { await fh.sync(); } finally { await fh.close(); }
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
