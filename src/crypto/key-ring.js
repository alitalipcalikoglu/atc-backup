import { Cipher } from './cipher.js';

/**
 * The encryption keys this instance knows, by id. New backups are written with the active key and
 * record its id; reading a backup picks the key by the id on its record, so old keys stay readable
 * after a rotation until `POST /v1/rekey` has re-encrypted every file written with them.
 */
export class KeyRing {
  /** Id of the key given in the single-key form (`BACKUP_ENCRYPTION_KEY`), and of every backup encrypted before key ids existed. */
  static DEFAULT_ID = 'default';
  static ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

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

  /** Configured key ids, in configuration order. */
  ids() { return [...this.ciphers.keys()]; }
}
