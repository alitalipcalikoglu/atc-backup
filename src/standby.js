import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ResponseBody } from '@atc-web/atc-service-core/http';
import { Cipher } from './crypto/cipher.js';
import { SqliteCheck } from './domain/sqlite-check.js';

/**
 * Warm standby: pulls a source's newest successful scheduled or manual snapshot (never a `pre-restore` safety
 * copy, which holds the state a live restore replaced, nor one imported from an unsigned manifest) from the primary atc-backup over HTTP(S),
 * checks its SHA-256 and SQLite integrity, and swaps it into place on this host. Run it on the
 * standby on a schedule (RPO = the primary's backup interval) and once more at promotion. The
 * service that owns `target` must be stopped while it runs; nothing here can tell a live file.
 */
export class StandbyPull {
  /**
   * `keys` (id -> hex, as `BACKUP_KEYS`): an encrypted snapshot is opened with the key its `keyId` names.
   * @param {{ url: string, apiKey: string, keys?: Record<string, string>, fetchImpl?: typeof fetch, downloadTimeoutMs?: number }} o
   */
  constructor({ url, apiKey, keys = {}, fetchImpl = fetch, downloadTimeoutMs = StandbyPull.DOWNLOAD_TIMEOUT_MS }) {
    this.url = url.replace(/\/+$/, '');
    this.apiKey = apiKey;
    /** @type {Map<string, Cipher>} */
    this.ciphers = new Map(Object.entries(keys).map(([id, hex]) => [id, Cipher.fromHex(hex)]));
    this.fetch = fetchImpl;
    this.downloadTimeoutMs = downloadTimeoutMs;
  }

  /** A download that takes longer than this is abandoned; the previous copy stays. */
  static DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

  /** @param {string} target */
  static markerOf(target) { return `${target}.standby.json`; }

  /**
   * @param {string} source  Backup source id on the primary (e.g. atc-auth).
   * @param {string} target  SQLite file this host's service opens.
   * @returns {Promise<{ status: 'updated'|'current', backupId: string, sha256: string }>}
   */
  async pull(source, target) {
    const headers = { authorization: `Bearer ${this.apiKey}` };
    const list = await this.fetch(`${this.url}/v1/backups?source=${encodeURIComponent(source)}&status=ok&safety=false&authenticated=true&limit=1`, { headers, signal: AbortSignal.timeout(15_000) });
    if (!list.ok) throw new Error(`listing backups failed: HTTP ${list.status}`);
    const latest = /** @type {{ items: any[] }} */ (await ResponseBody.json(list)).items[0];
    if (!latest) throw new Error(`no successful backup of ${source} on the primary yet that it made itself or can vouch for`);
    if (latest.format !== 'sqlite') throw new Error(`${source} is a file-tree backup; restore it by hand (see examples/standby.md)`);
    const cipher = latest.encrypted ? this.ciphers.get(String(latest.keyId)) : null;
    if (latest.encrypted && !cipher) throw new Error(`the backup is encrypted with key "${latest.keyId}"; add it to BACKUP_KEYS`);
    const marker = StandbyPull.markerOf(target);
    if (existsSync(target) && existsSync(marker) && JSON.parse(readFileSync(marker, 'utf8')).backupId === latest.id) return { status: 'current', backupId: latest.id, sha256: latest.sha256 };

    const download = `${target}.standby-download`;
    const plain = `${target}.standby-tmp`;
    // A referenced timer, not AbortSignal.timeout: the latter is unref'd and would not fire in an otherwise idle process.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`download timed out after ${this.downloadTimeoutMs} ms`)), this.downloadTimeoutMs);
    try {
      const res = await this.fetch(`${this.url}/v1/backups/${encodeURIComponent(latest.id)}/download`, { headers, signal: abort.signal });
      if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status}`);
      const expected = Number(latest.size);
      if (!Number.isFinite(expected) || expected <= 0) throw new Error('the primary recorded no size for this backup');
      const hash = createHash('sha256');
      const body = Readable.fromWeb(/** @type {any} */ (res.body));
      let received = 0;
      // The size is checked while streaming, so a wrong or hostile primary cannot fill the disk before the checksum runs.
      body.on('data', (/** @type {Buffer} */ chunk) => { received += chunk.length; hash.update(chunk); if (received > expected) body.destroy(new Error(`download exceeds the recorded size of ${expected} bytes`)); });
      await pipeline(body, createWriteStream(download, { mode: 0o600 }));
      if (received !== expected) throw new Error(`download is ${received} bytes, the primary recorded ${expected}`);
      const sha256 = hash.digest('hex');
      if (sha256 !== latest.sha256) throw new Error(`checksum mismatch: got ${sha256}, the primary recorded ${latest.sha256}`);
      if (cipher) await cipher.decrypt(download, plain);
      else await rename(download, plain);
      const integrity = await SqliteCheck.integrity(plain, { readOnly: true, signal: abort.signal });
      if (integrity !== 'ok') throw new Error(`integrity check failed: ${integrity.slice(0, 300)}`);
      // A WAL left by an earlier run of the service would be replayed over the new file.
      await Promise.all([rm(`${target}-wal`, { force: true }), rm(`${target}-shm`, { force: true })]);
      await rename(plain, target);
      await writeFile(marker, `${JSON.stringify({ backupId: latest.id, sha256: latest.sha256, startedAt: latest.startedAt, pulledAt: new Date().toISOString() })}\n`, { mode: 0o600 });
      return { status: 'updated', backupId: latest.id, sha256: latest.sha256 };
    } finally {
      clearTimeout(timer);
      await Promise.all([rm(download, { force: true }), rm(plain, { force: true })]);
    }
  }
}
