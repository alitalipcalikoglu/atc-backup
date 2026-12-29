/** @typedef {import('../types.js').BackupRow} BackupRow */

/** Backup records. Every method is one statement; the service owns ordering and files. */
export class BackupStore {
  /** @param {import('../db.js').Database} db */
  constructor(db) {
    const raw = db.raw;
    this.stmt = {
      insert: raw.prepare('INSERT INTO backups (id, source, status, trigger, created_by, started_at) VALUES (?, ?, \'running\', ?, ?, ?)'),
      finishOk: raw.prepare('UPDATE backups SET status = \'ok\', file = ?, size = ?, sha256 = ?, pages = ?, format = ?, encrypted = ?, key_id = ?, finished_at = ?, verified_at = ?, verify_ok = 1 WHERE id = ?'),
      rekeyed: raw.prepare('UPDATE backups SET file = ?, size = ?, sha256 = ?, key_id = ?, verified_at = ?, verify_ok = 1 WHERE id = ? AND status = \'ok\''),
      notWithKey: raw.prepare('SELECT * FROM backups WHERE status = \'ok\' AND encrypted = 1 AND key_id != ? ORDER BY started_at, id'),
      filesOf: raw.prepare('SELECT file FROM backups WHERE source = ? AND file IS NOT NULL'),
      okAll: raw.prepare('SELECT * FROM backups WHERE status = \'ok\' ORDER BY started_at, id'),
      copyQueue: raw.prepare('UPDATE backups SET copy_status = \'pending\', copy_attempts = 0, copy_next_at = ?, media_id = NULL, media_error = ? WHERE id = ?'),
      copyStored: raw.prepare('UPDATE backups SET copy_status = \'stored\', copy_attempts = copy_attempts + 1, copy_next_at = NULL, media_id = ?, media_error = NULL WHERE id = ?'),
      copyFailed: raw.prepare('UPDATE backups SET copy_status = ?, copy_attempts = copy_attempts + 1, copy_next_at = ?, media_id = NULL, media_error = ? WHERE id = ?'),
      copyNone: raw.prepare('UPDATE backups SET copy_status = NULL, copy_attempts = 0, copy_next_at = NULL, media_id = NULL, media_error = ? WHERE id = ?'),
      copiedHashes: raw.prepare('SELECT sha256 FROM backups WHERE copy_status = \'stored\' AND sha256 IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT ?'),
      byMediaId: raw.prepare('SELECT 1 AS n FROM backups WHERE media_id = ? LIMIT 1'),
      copyDue: raw.prepare('SELECT * FROM backups WHERE copy_status = \'pending\' AND copy_next_at <= ? AND status = \'ok\' ORDER BY copy_next_at, id LIMIT ?'),
      drill: raw.prepare('UPDATE backups SET drill_at = ?, drill_ok = ?, drill_detail = ? WHERE id = ?'),
      lastDrill: raw.prepare('SELECT MAX(drill_at) AS at FROM backups WHERE source = ?'),
      lastDrilled: raw.prepare('SELECT drill_at, drill_ok FROM backups WHERE source = ? AND drill_at IS NOT NULL ORDER BY drill_at DESC LIMIT 1'),
      newestOkOf: raw.prepare('SELECT * FROM backups WHERE source = ? AND status = \'ok\' AND trigger != \'pre-restore\' ORDER BY started_at DESC, id DESC LIMIT 1'),
      finishFailed: raw.prepare('UPDATE backups SET status = \'failed\', error = ?, finished_at = ? WHERE id = ?'),
      get: raw.prepare('SELECT * FROM backups WHERE id = ?'),
      verify: raw.prepare('UPDATE backups SET verified_at = ?, verify_ok = ? WHERE id = ?'),
      delete: raw.prepare('DELETE FROM backups WHERE id = ?'),
      running: raw.prepare('SELECT * FROM backups WHERE status = \'running\''),
      okOf: raw.prepare('SELECT * FROM backups WHERE source = ? AND status = \'ok\' ORDER BY started_at DESC, id DESC'),
      failedOf: raw.prepare('SELECT id FROM backups WHERE source = ? AND status = \'failed\' ORDER BY started_at DESC, id DESC LIMIT -1 OFFSET ?'),
      summary: raw.prepare(`SELECT source,
          MAX(started_at) AS last_at,
          MAX(CASE WHEN status = 'ok' THEN started_at END) AS last_ok_at,
          SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok_count,
          SUM(CASE WHEN status = 'ok' THEN size ELSE 0 END) AS bytes
        FROM backups GROUP BY source`),
      lastOf: raw.prepare('SELECT * FROM backups WHERE source = ? AND status != \'running\' ORDER BY started_at DESC, id DESC LIMIT 1'),
      lastAttempt: raw.prepare('SELECT status, started_at, finished_at FROM backups WHERE source = ? AND trigger != \'pre-restore\' ORDER BY started_at DESC, id DESC LIMIT 1'),
      failuresInARow: raw.prepare(`SELECT COUNT(*) AS n FROM backups WHERE source = ?1 AND status = 'failed' AND trigger != 'pre-restore'
        AND started_at > COALESCE((SELECT MAX(started_at) FROM backups WHERE source = ?1 AND status = 'ok' AND trigger != 'pre-restore'), -1)`),
      importRow: raw.prepare(`INSERT INTO backups (id, source, status, trigger, created_by, started_at, finished_at, file, size, sha256, pages, format, encrypted, key_id, authenticated)
        VALUES (?, ?, 'ok', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`),
    };
    this.raw = raw;
  }

  /** @param {string} id @param {string} source @param {import('../types.js').BackupTrigger} trigger @param {string} by @param {number} now */
  insert(id, source, trigger, by, now) { this.stmt.insert.run(id, source, trigger, by, now); }

  /** @param {string} id @param {{ file: string, size: number, sha256: string, pages: number|null, format: 'sqlite'|'tar.gz', keyId: string|null }} f @param {number} now */
  finishOk(id, f, now) { this.stmt.finishOk.run(f.file, f.size, f.sha256, f.pages, f.format, f.keyId ? 1 : 0, f.keyId, now, now, id); }

  /** A file re-encrypted with another key; false when the backup is gone. @param {string} id @param {{ file: string, size: number, sha256: string, keyId: string }} f @param {number} now */
  rekeyed(id, f, now) { return Number(this.stmt.rekeyed.run(f.file, f.size, f.sha256, f.keyId, now, id).changes) === 1; }

  /** Successful encrypted backups written with a key other than `keyId`, oldest first. @param {string} keyId @returns {BackupRow[]} */
  notWithKey(keyId) { return /** @type {any} */ (this.stmt.notWithKey.all(keyId)); }

  /** File names the records of a source point at. @param {string} source @returns {Set<string>} */
  filesOf(source) { return new Set(this.stmt.filesOf.all(source).map((r) => String(r.file))); }

  /** Every successful backup, oldest first. @returns {BackupRow[]} */
  okAll() { return /** @type {any} */ (this.stmt.okAll.all()); }

  /** Queue a fresh copy to atc-media, due at `at`. @param {string} id @param {number} at @param {string|null} [reason] */
  copyQueue(id, at, reason = null) { this.stmt.copyQueue.run(at, reason ? reason.slice(0, 500) : null, id); }

  /** No copy is wanted (excluded source) or possible (`reason`). @param {string} id @param {string|null} reason */
  copyNone(id, reason) { this.stmt.copyNone.run(reason, id); }

  /** SHA-256 of the newest backups with a stored copy. @param {number} limit @returns {string[]} */
  copiedHashes(limit) { return this.stmt.copiedHashes.all(limit).map((r) => String(r.sha256)); }

  /** True when a record points at this atc-media file. @param {string} mediaId */
  hasMediaId(mediaId) { return this.stmt.byMediaId.get(mediaId) !== undefined; }

  /** @param {string} id @param {string} mediaId */
  copyStored(id, mediaId) { this.stmt.copyStored.run(mediaId, id); }

  /** A failed upload attempt: `pending` with the next try at `nextAt`, or `failed` when the retries are spent. @param {string} id @param {string} error @param {'pending'|'failed'} status @param {number|null} nextAt */
  copyFailed(id, error, status, nextAt) { this.stmt.copyFailed.run(status, nextAt, error.slice(0, 500), id); }

  /** Pending copies whose next try is due, soonest first. @param {number} now @param {number} limit @returns {BackupRow[]} */
  copyDue(now, limit) { return /** @type {any} */ (this.stmt.copyDue.all(now, limit)); }

  /** @param {string} id @param {boolean} ok @param {object} detail @param {number} now */
  setDrill(id, ok, detail, now) { this.stmt.drill.run(now, ok ? 1 : 0, JSON.stringify(detail).slice(0, 2_000), id); }

  /** Outcome of the newest restore drill of a source. @param {string} source @returns {{ at: number, ok: boolean }|null} */
  lastDrilled(source) { const r = this.stmt.lastDrilled.get(source); return r ? { at: Number(r.drill_at), ok: r.drill_ok === 1 } : null; }

  /** When any backup of the source was last drilled. @param {string} source @returns {number|null} */
  lastDrillAt(source) { const at = this.stmt.lastDrill.get(source)?.at; return at === null || at === undefined ? null : Number(at); }

  /** The newest successful non-safety backup of a source. @param {string} source @returns {BackupRow|undefined} */
  newestOk(source) { return /** @type {any} */ (this.stmt.newestOkOf.get(source)); }

  /** @param {string} id @param {string} error @param {number} now */
  finishFailed(id, error, now) { this.stmt.finishFailed.run(error.slice(0, 1_000), now, id); }

  /** @param {string} id @returns {BackupRow|undefined} */
  get(id) { return /** @type {any} */ (this.stmt.get.get(id)); }

  /** @param {string} id @param {boolean} ok @param {number} now */
  setVerify(id, ok, now) { this.stmt.verify.run(now, ok ? 1 : 0, id); }

  /** @param {string} id */
  delete(id) { this.stmt.delete.run(id); }

  /** @returns {BackupRow[]} */
  running() { return /** @type {any} */ (this.stmt.running.all()); }

  /** Successful backups of one source, newest first. @param {string} source @returns {BackupRow[]} */
  okOf(source) { return /** @type {any} */ (this.stmt.okOf.all(source)); }

  /** Ids of failed rows of a source beyond the newest `keep`. @param {string} source @param {number} keep @returns {string[]} */
  failedBeyond(source, keep) { return this.stmt.failedOf.all(source, keep).map((r) => String(r.id)); }

  /** @param {string} source @returns {BackupRow|undefined} */
  lastOf(source) { return /** @type {any} */ (this.stmt.lastOf.get(source)); }

  /** The newest non-safety attempt, which the schedule counts from. @param {string} source @returns {{ failed: boolean, startedAt: number, finishedAt: number|null }|null} */
  lastAttempt(source) {
    const r = this.stmt.lastAttempt.get(source);
    return r ? { failed: r.status === 'failed', startedAt: Number(r.started_at), finishedAt: r.finished_at === null ? null : Number(r.finished_at) } : null;
  }

  /** Failed non-safety attempts since the newest successful one. @param {string} source */
  failuresInARow(source) { return Number(this.stmt.failuresInARow.get(source)?.n ?? 0); }

  /**
   * Register a backup file found on disk; an existing record is never touched. Its checks start empty: the
   * import compared the checksum, nothing has opened the content yet.
   * @param {import('../types.js').ImportRow} b @returns {boolean} false when a record with this id exists
   */
  importRow(b) {
    return Number(this.stmt.importRow.run(b.id, b.source, b.trigger, b.created_by, b.started_at, b.finished_at, b.file, b.size, b.sha256, b.pages, b.format, b.key_id === null ? 0 : 1, b.key_id, b.unauthenticated === null ? 1 : 0).changes) === 1;
  }

  /** @returns {Map<string, { lastAt: number, lastOkAt: number|null, okCount: number, bytes: number }>} */
  summary() {
    return new Map(this.stmt.summary.all().map((r) => [String(r.source), { lastAt: Number(r.last_at), lastOkAt: r.last_ok_at === null ? null : Number(r.last_ok_at), okCount: Number(r.ok_count), bytes: Number(r.bytes ?? 0) }]));
  }

  /**
   * Newest first, keyset paged on (started_at, id).
   * @param {{ sources: string[]|null, source?: string, status?: string, safety?: boolean, authenticated?: boolean, before?: { at: number, id: string }, limit: number }} q
   * @returns {BackupRow[]}
   */
  list(q) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const args = [];
    if (q.sources) { where.push(`source IN (${q.sources.map(() => '?').join(', ') || 'NULL'})`); args.push(...q.sources); }
    if (q.source) { where.push('source = ?'); args.push(q.source); }
    if (q.status) { where.push('status = ?'); args.push(q.status); }
    if (q.safety !== undefined) where.push(`trigger ${q.safety ? '=' : '!='} 'pre-restore'`);
    if (q.authenticated !== undefined) { where.push('authenticated = ?'); args.push(q.authenticated ? 1 : 0); }
    if (q.before) { where.push('(started_at < ? OR (started_at = ? AND id < ?))'); args.push(q.before.at, q.before.at, q.before.id); }
    const sql = `SELECT * FROM backups ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC, id DESC LIMIT ?`;
    // Dynamic WHERE: prepared per call, never cached.
    return /** @type {any} */ (this.raw.prepare(sql).all(...args, q.limit));
  }
}
