import { randomBytes } from 'node:crypto';
import { rename, rm, stat } from 'node:fs/promises';
import { Cipher } from './crypto/cipher.js';
import { KeyRing } from './crypto/key-ring.js';

// Decrypts a stored backup outside the service:
// `BACKUP_KEYS=<id:64 hex,...> [BACKUP_KEY_ID=<id>] npm run decrypt -- <encrypted-file> <output-file>`.
// The result is written next to <output-file> and renamed over it once it is complete, so a failure leaves an
// existing file, and always the backup itself, as they were.
// With `BACKUP_KEY_ID` only that key is used (the backup record's `keyId`); without it every listed key is tried.
const usage = 'usage: BACKUP_KEYS=<id:64 hex,...> [BACKUP_KEY_ID=<id>] npm run decrypt -- <encrypted-file> <output-file>';
const [input, output] = process.argv.slice(2);
/** @type {Record<string, string>} */
let keys = {};
try { keys = KeyRing.parse(process.env.BACKUP_KEYS ?? ''); } catch (err) { console.error(err instanceof Error ? err.message : String(err)); }
const only = process.env.BACKUP_KEY_ID ?? '';
const ids = only ? (Object.hasOwn(keys, only) ? [only] : []) : Object.keys(keys);
if (!input || !output || ids.length === 0) {
  console.error(only && Object.keys(keys).length ? `BACKUP_KEY_ID "${only}" is not in BACKUP_KEYS` : usage);
  process.exit(2);
}
const [from, to] = await Promise.all([input, output].map((p) => stat(p).catch(() => null)));
if (from && to && from.dev === to.dev && from.ino === to.ino) {
  console.error('input and output are the same file');
  process.exit(2);
}
const partial = `${output}.${randomBytes(6).toString('hex')}.partial`;
/** @type {string} */
let last = '';
for (const id of ids) {
  try {
    await Cipher.fromHex(keys[id]).decrypt(input, partial);
    await rename(partial, output);
    console.log(`decrypted ${input} -> ${output} with key "${id}"`);
    process.exit(0);
  } catch (err) {
    last = err instanceof Error ? err.message : String(err);
    await rm(partial, { force: true });
    if (!/wrong key/.test(last)) break;
  }
}
console.error(last);
process.exit(1);
