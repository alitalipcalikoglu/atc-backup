import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** atc-media has no such file (deleted, purged, or owned by another key). */
export class MediaNotFound extends Error {
  /** @param {string} id */
  constructor(id) {
    super(`atc-media has no file "${id}"`);
    this.name = 'MediaNotFound';
  }
}

/**
 * Second copies: each successful backup is streamed into atc-media as a private file (off this host only when
 * that atc-media runs, or stores its files, on another one). atc-media
 * must list the stored types in its ALLOWED_TYPES: `application/vnd.sqlite3` (databases), `application/gzip` (trees) and
 * `application/vnd.atc-backup` (encrypted backups). Every request goes to `MEDIA_URL` only: a download takes
 * the path and signature of the signed delivery URL atc-media returns and asks `MEDIA_URL` for it, so the
 * host in atc-media's `PUBLIC_BASE_URL` is never contacted.
 */
export class MediaClient {
  /**
   * @param {import('../types.js').MediaTarget} target
   * @param {typeof fetch} [fetchImpl]
   */
  constructor(target, fetchImpl = fetch) {
    this.target = target;
    this.fetch = fetchImpl;
  }

  /**
   * Never retried: a failed upload leaves nothing behind on the media side.
   * @param {string} path @param {string} name @param {string} contentType @param {AbortSignal} signal
   * @returns {Promise<{ id: string, size: number }>}
   */
  async upload(path, name, contentType, signal) {
    const { size } = await stat(path);
    const res = await this.fetch(`${this.target.url}/v1/files?visibility=private&name=${encodeURIComponent(name)}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${this.target.apiKey}`, 'content-type': contentType, 'content-length': String(size) },
      body: /** @type {any} */ (createReadStream(path)),
      // @ts-ignore -- Node's fetch needs duplex for a streamed request body.
      duplex: 'half',
      redirect: 'error',
      signal: this.#signal(signal),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(MediaClient.#message(res.status, text));
    const file = JSON.parse(text).file;
    return { id: String(file.id), size: Number(file.size) };
  }

  /** An already missing file counts as deleted. @param {string} id @param {AbortSignal} [signal] */
  async delete(id, signal) {
    const res = await this.fetch(`${this.target.url}/v1/files/${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${this.target.apiKey}` }, redirect: 'error', signal: this.#signal(signal),
    });
    if (!res.ok && res.status !== 404) throw new Error(MediaClient.#message(res.status, await res.text().catch(() => '')));
  }

  /**
   * Stream a stored file into `dest` (created 0600). The size is checked while the bytes arrive, so a
   * wrong answer cannot fill the disk; the caller compares the returned SHA-256 with its record.
   * Throws `MediaNotFound` when atc-media has no such file.
   * @param {string} id @param {string} dest @param {{ maxBytes: number, signal?: AbortSignal }} o
   * @returns {Promise<{ size: number, sha256: string }>}
   */
  async download(id, dest, { maxBytes, signal }) {
    const meta = await this.fetch(`${this.target.url}/v1/files/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${this.target.apiKey}` }, redirect: 'error', signal: this.#signal(signal) });
    const text = await meta.text().catch(() => '');
    if (meta.status === 404) throw new MediaNotFound(id);
    if (!meta.ok) throw new Error(MediaClient.#message(meta.status, text));
    const signed = JSON.parse(text)?.file?.urls?.original?.url;
    if (typeof signed !== 'string') throw new MediaNotFound(id);
    const u = new URL(signed);
    const res = await this.fetch(`${this.target.url}${u.pathname}${u.search}`, { redirect: 'error', signal: this.#signal(signal) });
    if (res.status === 404) throw new MediaNotFound(id);
    if (res.status !== 200 || !res.body) throw new Error(MediaClient.#message(res.status, await res.text().catch(() => '')));
    const hash = createHash('sha256');
    let size = 0;
    const body = Readable.fromWeb(/** @type {any} */ (res.body));
    body.on('data', (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      hash.update(chunk);
      if (size > maxBytes) body.destroy(new Error(`the atc-media copy is larger than the recorded ${maxBytes} bytes`));
    });
    await pipeline(body, createWriteStream(dest, { mode: 0o600 }));
    return { size, sha256: hash.digest('hex') };
  }

  /** Pages of 100 read at most by `list` (100 000 files). */
  static LIST_MAX_PAGES = 1_000;

  /**
   * Every live file of this service's media key, page by page.
   * @param {AbortSignal} [signal]
   * @returns {AsyncGenerator<{ id: string, name: string, size: number, sha256: string }>}
   */
  async *list(signal) {
    /** @type {string|null} */ let cursor = null;
    for (let page = 0; page < MediaClient.LIST_MAX_PAGES; page++) {
      const res = await this.fetch(`${this.target.url}/v1/files?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, { headers: { authorization: `Bearer ${this.target.apiKey}` }, redirect: 'error', signal: this.#signal(signal) });
      const text = await res.text().catch(() => '');
      if (!res.ok) throw new Error(MediaClient.#message(res.status, text));
      const body = JSON.parse(text);
      for (const f of Array.isArray(body?.items) ? body.items : []) yield { id: String(f.id), name: String(f.name), size: Number(f.size), sha256: String(f.sha256) };
      cursor = typeof body?.nextCursor === 'string' ? body.nextCursor : null;
      if (!cursor) return;
    }
    throw new Error(`atc-media lists more than ${MediaClient.LIST_MAX_PAGES * 100} files; reconcile stopped`);
  }

  /** The caller's signal (shutdown) combined with MEDIA_TIMEOUT_MS. @param {AbortSignal} [signal] */
  #signal(signal) {
    const timeout = AbortSignal.timeout(this.target.timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  /** @param {number} status @param {string} text */
  static #message(status, text) {
    try { const j = JSON.parse(text); if (j?.error?.message) return `atc-media: ${j.error.message}`; } catch { /* not JSON */ }
    return `atc-media responded ${status}`;
  }
}
