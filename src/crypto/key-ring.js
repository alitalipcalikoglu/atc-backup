import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Cipher } from './cipher.js';

/**
 * The encryption keys this instance knows, by id. New backups are written with the active key and
 * record its id; reading a backup picks the key by the id on its record, so old keys stay readable
 * after a rotation until `POST /v1/rekey` has re-encrypted every file written with them.
 */
export class KeyRing {
  static ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

  /**
   * The `BACKUP_KEYS` form, `id:hex,...` (64 hex characters per key), shared by the service, the
   * decrypt CLI and the standby CLI. Throws `Error` with a message naming the bad entry.
   * @param {string} raw
   * @returns {Record<string, string>} key id -> lowercase hex, in configuration order
   */
  static parse(raw) {
    /** @type {Record<string, string>} */
    const keys = {};
    for (const entry of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const at = entry.indexOf(':');
      const id = at > 0 ? entry.slice(0, at).trim() : '';
      if (!KeyRing.ID_PATTERN.test(id)) throw new Error('BACKUP_KEYS entries are id:hex with a lowercase id (letters, digits, dash, underscore; up to 32)');
      if (Object.hasOwn(keys, id)) throw new Error(`BACKUP_KEYS id "${id}" is listed twice`);
      const hex = entry.slice(at + 1).trim();
      if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`BACKUP_KEYS "${id}" must be 64 hex characters (32 bytes)`);
      keys[id] = hex.toLowerCase();
    }
    return keys;
  }

  /**
   * @param {Record<string, string>} keys key id -> 64 hex characters
   * @param {string|null} activeId the key new backups use; null when there are no keys
   */
  constructor(keys, activeId) {
    /** @type {Map<string, Cipher>} */
    this.ciphers = new Map(Object.entries(keys).map(([id, hex]) => [id, Cipher.fromHex(hex)]));
    if (activeId !== null && !this.ciphers.has(activeId)) throw new Error(`the active key "${activeId}" is not in the key ring`);
    this.activeId = activeId;
  }

  /** True when new backups are encrypted. */
  get enabled() { return this.activeId !== null; }

  /** The cipher of the active key, or null when encryption is off. */
  get active() { return this.activeId === null ? null : /** @type {Cipher} */ (this.ciphers.get(this.activeId)); }

  /** @param {string} id */
  has(id) { return this.ciphers.has(id); }

  /** The cipher of a key id, or null when the id is not configured. @param {string} id */
  get(id) { return this.ciphers.get(id) ?? null; }

  /**
   * HMAC-SHA256 of `text` with a key derived from the active one (never the encryption key itself), or null without keys.
   * @param {string} text @returns {{ keyId: string, mac: string }|null}
   */
  sign(text) {
    return this.active && this.activeId ? { keyId: this.activeId, mac: KeyRing.#mac(this.active, text).toString('hex') } : null;
  }

  /** Whether `mac` is the HMAC of `text` under a key of this ring. @param {string} keyId @param {string} text @param {string} mac 64 hex characters */
  signed(keyId, text, mac) {
    const cipher = this.get(keyId);
    return cipher !== null && /^[0-9a-f]{64}$/.test(mac) && timingSafeEqual(KeyRing.#mac(cipher, text), Buffer.from(mac, 'hex'));
  }

  /** @param {Cipher} cipher @param {string} text */
  static #mac(cipher, text) {
    return createHmac('sha256', Buffer.from(hkdfSync('sha256', cipher.key, '', 'atc-backup manifest v1', 32))).update(text).digest();
  }

  /** Configured key ids, in configuration order. */
  ids() { return [...this.ciphers.keys()]; }
}
