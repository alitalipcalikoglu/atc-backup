import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Encryption of stored backups with AES-256-GCM. File layout: `ATCBK1\n` (7 bytes), a random 12-byte IV,
 * the ciphertext, the 16-byte authentication tag. The key is 32 bytes (`BACKUP_ENCRYPTION_KEY`, 64 hex
 * characters). Decryption writes to a temporary file the caller removes; a wrong key or a changed byte
 * fails at the end (the tag) and the caller must not use the output. The file does not name its key:
 * the backup record stores the key id (`KeyRing`), and `POST /v1/rekey` re-encrypts old files with the
 * active key. Every method takes an optional `AbortSignal` that stops the stream between chunks.
 */
export class Cipher {
  static MAGIC = Buffer.from('ATCBK1\n');
  static IV = 12;
  static TAG = 16;

  /** @param {Buffer} key 32 bytes */
  constructor(key) {
    if (key.length !== 32) throw new Error('the encryption key must be 32 bytes');
    this.key = key;
  }

  /** @param {string} hex 64 hex characters */
  static fromHex(hex) {
    return new Cipher(Buffer.from(hex, 'hex'));
  }

  /** @param {string} src @param {string} dest @param {AbortSignal} [signal] @returns {Promise<void>} */
  async encrypt(src, dest, signal) {
    const iv = randomBytes(Cipher.IV);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const out = createWriteStream(dest, { mode: 0o600 });
    out.write(Buffer.concat([Cipher.MAGIC, iv]));
    // pipeline(): a read error on `src` fails the whole chain instead of leaving the cipher waiting forever.
    await pipeline(createReadStream(src), cipher, async function* (chunks) {
      for await (const chunk of chunks) yield chunk;
      yield cipher.getAuthTag(); // the readable side has ended, so final() has run
    }, out, ...(signal ? [{ signal }] : []));
  }

  /** @param {string} src @param {string} dest @param {AbortSignal} [signal] @returns {Promise<void>} */
  async decrypt(src, dest, signal) {
    await this.#decryptInto(src, () => createWriteStream(dest, { mode: 0o600 }), signal);
  }

  /**
   * SHA-256 of the plaintext, without writing it anywhere; fails like `decrypt` on a wrong key or a changed byte.
   * @param {string} src @param {AbortSignal} [signal] @returns {Promise<string>}
   */
  async plainSha256(src, signal) {
    const hash = createHash('sha256');
    await this.#decryptInto(src, () => new Writable({ write(chunk, _enc, done) { hash.update(chunk); done(); } }), signal);
    return hash.digest('hex');
  }

  /** @param {string} src @param {() => import('node:stream').Writable} makeOut opened only once the header checks pass @param {AbortSignal} [signal] */
  async #decryptInto(src, makeOut, signal) {
    const fh = await open(src, 'r');
    try {
      const { size } = await fh.stat();
      const head = Buffer.alloc(Cipher.MAGIC.length + Cipher.IV);
      if (size < head.length + Cipher.TAG) throw new Error('not an encrypted backup (too short)');
      await fh.read(head, 0, head.length, 0);
      if (!head.subarray(0, Cipher.MAGIC.length).equals(Cipher.MAGIC)) throw new Error('not an encrypted backup (unknown header)');
      const tag = Buffer.alloc(Cipher.TAG);
      await fh.read(tag, 0, Cipher.TAG, size - Cipher.TAG);
      const decipher = createDecipheriv('aes-256-gcm', this.key, head.subarray(Cipher.MAGIC.length));
      decipher.setAuthTag(tag);
      const input = createReadStream(src, { start: head.length, end: size - Cipher.TAG - 1 });
      await pipeline(input, decipher, makeOut(), ...(signal ? [{ signal }] : [])).catch((err) => {
        if (signal?.aborted) throw err;
        throw new Error('decryption failed: wrong key or the file was changed');
      });
    } finally {
      await fh.close();
    }
  }
}
