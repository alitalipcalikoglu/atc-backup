import { open, lstat, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { KeyRing } from '../crypto/key-ring.js';

/** @typedef {import('../types.js').BackupRow} BackupRow */
/** @typedef {import('../types.js').ImportRow} ImportRow */

/**
 * The manifest beside every backup file (`<file>.json`): what the record of the backup says about it, so
 * `POST /v1/import` can register the file again after this service lost its own database. It names no key
 * material and no path. What is read back is untrusted: `parse` checks every field and that the
 * manifest, the file name and the source folder tell the same story.
 *
 * That alone proves nothing about who wrote it: whoever can write to BACKUP_DIR can write a file and a
 * manifest that agree. With BACKUP_KEYS the manifest is therefore signed (`mac`, an HMAC over every other
 * field with a key derived from the active one; the content is covered through `sha256`), and `parse`
 * reports whether the signature holds.
 */
export class BackupManifest {
  static VERSION = 1;
  static UNSIGNED = 'the manifest is not signed';
  static SUFFIX = '.json';
  static MAX_BYTES = 16_384;
  static ID_PATTERN = /^bk_[0-9a-z]{6,12}[0-9a-f]{16}$/;
  /** Every signed field, in the order it is signed. */
  static FIELDS = ['version', 'id', 'source', 'trigger', 'createdBy', 'startedAt', 'finishedAt', 'file', 'size', 'sha256', 'pages', 'format', 'encrypted', 'keyId'];
  /** `-<stamp>-<last 8 of the id>.db|.tar.gz[[.k-<key>].enc]`, the part of a backup file name after its source id. */
  static FILE_TAIL = /^-(\d{8}T\d{6}Z)-([0-9a-f]{8})\.(db|tar\.gz)((?:\.k-[a-z0-9_-]{1,32})?\.enc)?$/;
  /** A start this far ahead of the clock is refused: it would keep the source from ever being due. */
  static CLOCK_SKEW_MS = 60_000;

  /** @param {string} file */
  static nameOf(file) { return `${file}${BackupManifest.SUFFIX}`; }

  /** The stamp a backup file name carries for a start time. @param {number} at */
  static stamp(at) { return new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

  /**
   * Write the manifest of a finished backup (atomic, 0600, flushed), signed when `keys` has an active key. A
   * backup nobody vouched for (`authenticated` 0) never gets a signature.
   * @param {string} dir
   * @param {Pick<BackupRow, 'id'|'source'|'trigger'|'created_by'|'started_at'|'format'|'pages'> & { file: string, size: number, sha256: string, finished_at: number, key_id: string|null, authenticated: number }} b
   * @param {KeyRing} keys
   */
  static async write(dir, b, keys) {
    const path = join(dir, BackupManifest.nameOf(b.file));
    const tmp = join(dir, `.${BackupManifest.nameOf(b.file)}.partial`);
    const body = {
      version: BackupManifest.VERSION, id: b.id, source: b.source, trigger: b.trigger, createdBy: b.created_by,
      startedAt: new Date(Number(b.started_at)).toISOString(), finishedAt: new Date(Number(b.finished_at)).toISOString(),
      file: b.file, size: Number(b.size), sha256: b.sha256, pages: b.pages === null ? null : Number(b.pages), format: b.format, encrypted: b.key_id !== null, keyId: b.key_id,
    };
    const signature = Number(b.authenticated) === 1 ? keys.sign(BackupManifest.#signedText(body)) : null;
    const text = JSON.stringify(signature ? { ...body, macKeyId: signature.keyId, mac: signature.mac } : body, null, 2);
    try {
      const fh = await open(tmp, 'w', 0o600);
      try {
        await fh.writeFile(`${text}\n`);
        await fh.sync();
      } finally { await fh.close(); }
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /**
   * The checked manifest of one backup file. Throws `Error` with the reason it cannot be used.
   * @param {string} dir @param {string} source @param {string} file @param {number} now @param {KeyRing} keys
   * @returns {Promise<ImportRow>}
   */
  static async read(dir, source, file, now, keys) {
    const path = join(dir, BackupManifest.nameOf(file));
    const st = await lstat(path).catch(() => null);
    if (!st) throw new Error('no manifest beside the file');
    if (!st.isFile() || st.size > BackupManifest.MAX_BYTES) throw new Error('the manifest is not a regular file of a sane size');
    /** @type {unknown} */ let raw;
    try { raw = JSON.parse(await readFile(path, 'utf8')); } catch { throw new Error('the manifest is not valid JSON'); }
    return BackupManifest.parse(raw, source, file, now, keys);
  }

  /** What the signature covers. @param {Record<string, unknown>} m */
  static #signedText(m) { return JSON.stringify(BackupManifest.FIELDS.map((k) => m[k])); }

  /**
   * `unauthenticated` is null when the signature holds, else why nobody vouches for the manifest. A
   * signature made with a key of the ring that does not hold is an error: the manifest was changed.
   * @param {unknown} raw @param {string} source @param {string} file @param {number} now @param {KeyRing} keys @returns {ImportRow}
   */
  static parse(raw, source, file, now, keys) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('the manifest is not an object');
    const m = /** @type {Record<string, unknown>} */ (raw);
    /** @param {string} name @param {boolean} ok */
    const need = (name, ok) => { if (!ok) throw new Error(`the manifest has an invalid ${name}`); };
    /** @param {unknown} v */
    const time = (v) => (typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN);
    const count = (/** @type {unknown} */ v) => Number.isSafeInteger(v) && Number(v) > 0;
    const tail = file.startsWith(`${source}-`) ? BackupManifest.FILE_TAIL.exec(file.slice(source.length)) : null;
    if (!tail) throw new Error('not a backup file name of this source');
    const [, stamp, suffix, ext, enc] = tail;
    const strange = Object.keys(m).find((k) => !BackupManifest.FIELDS.includes(k) && k !== 'mac' && k !== 'macKeyId');
    if (strange !== undefined) throw new Error('the manifest has an unknown field');
    need('version', m.version === BackupManifest.VERSION);
    need('source', m.source === source);
    need('file', m.file === file);
    need('id', typeof m.id === 'string' && BackupManifest.ID_PATTERN.test(m.id) && m.id.endsWith(suffix));
    need('trigger', m.trigger === 'schedule' || m.trigger === 'manual' || m.trigger === 'pre-restore');
    need('createdBy', typeof m.createdBy === 'string' && /^[\x20-\x7e]{1,128}$/.test(m.createdBy));
    const startedAt = time(m.startedAt);
    const finishedAt = time(m.finishedAt);
    need('startedAt', Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= now + BackupManifest.CLOCK_SKEW_MS && BackupManifest.stamp(startedAt) === stamp);
    need('finishedAt', Number.isSafeInteger(finishedAt) && finishedAt > 0 && finishedAt <= now + BackupManifest.CLOCK_SKEW_MS);
    need('size', count(m.size));
    need('sha256', typeof m.sha256 === 'string' && /^[0-9a-f]{64}$/.test(m.sha256));
    need('format', m.format === (ext === 'db' ? 'sqlite' : 'tar.gz'));
    need('pages', ext === 'db' ? count(m.pages) : m.pages === null);
    need('encrypted', m.encrypted === Boolean(enc));
    need('keyId', enc ? typeof m.keyId === 'string' && KeyRing.ID_PATTERN.test(m.keyId) : m.keyId === null);
    /** @type {string|null} */ let unauthenticated = null;
    if (m.mac === undefined && m.macKeyId === undefined) unauthenticated = BackupManifest.UNSIGNED;
    else {
      need('macKeyId', typeof m.macKeyId === 'string' && KeyRing.ID_PATTERN.test(m.macKeyId));
      need('mac', typeof m.mac === 'string');
      const keyId = /** @type {string} */ (m.macKeyId);
      if (!keys.has(keyId)) unauthenticated = `the manifest is signed with key "${keyId}", which is not in BACKUP_KEYS`;
      else if (!keys.signed(keyId, BackupManifest.#signedText(m), /** @type {string} */ (m.mac))) throw new Error('the signature of the manifest does not hold: it was changed, or the key behind its id was');
    }
    return /** @type {ImportRow} */ ({
      id: m.id, source, trigger: m.trigger, created_by: m.createdBy, started_at: startedAt, finished_at: finishedAt,
      file, size: m.size, sha256: m.sha256, pages: m.pages, format: m.format, key_id: m.keyId, unauthenticated,
    });
  }
}
