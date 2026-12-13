import { execFile, spawn } from 'node:child_process';
import { basename, dirname } from 'node:path';

/**
 * Tree sources (key files, media blobs, config directories) are stored as one `.tar.gz`. The work is
 * done by the system `tar` (no shell, fixed arguments, names passed as separate arguments), so the
 * service needs no archive library. Archives are created from a relative name and checked by the
 * service's own SHA-256 before anything is extracted, so extraction never meets a foreign archive.
 * Every method takes an optional `AbortSignal`: aborting it kills the `tar` process (shutdown).
 */
export class Archive {
  static ENV = Object.freeze({ ...process.env, COPYFILE_DISABLE: '1' });

  /** Pack a file or directory into `dest`. @param {string} path @param {string} dest @param {AbortSignal} [signal] */
  static create(path, dest, signal) {
    // `./name` so a name starting with a dash is never read as an option.
    return Archive.#tar(['-czf', dest, '-C', dirname(path), `./${basename(path)}`], signal);
  }

  /** Fails when the archive is truncated or corrupt (gzip CRC and tar structure are both read). @param {string} file @param {AbortSignal} [signal] */
  static async check(file, signal) {
    await Archive.#count(['-tzf', file], signal);
  }

  /** Number of entries (files and directories). @param {string} file @param {AbortSignal} [signal] */
  static entries(file, signal) {
    return Archive.#count(['-tzf', file], signal);
  }

  /** Unpack into an existing directory. @param {string} file @param {string} dir @param {AbortSignal} [signal] */
  static extract(file, dir, signal) {
    return Archive.#tar(['-xzf', file, '-C', dir], signal);
  }

  /**
   * Runs tar and counts the lines it lists without holding the listing in memory, so a tree of
   * millions of files is not capped by a buffer limit.
   * @param {string[]} args @param {AbortSignal} [signal] @returns {Promise<number>}
   */
  static #count(args, signal) {
    return new Promise((resolve, reject) => {
      const child = spawn('tar', args, { env: Archive.ENV, stdio: ['ignore', 'pipe', 'pipe'], signal });
      let lines = 0;
      let stderr = '';
      child.stdout.on('data', (/** @type {Buffer} */ b) => { for (let i = b.indexOf(10); i !== -1; i = b.indexOf(10, i + 1)) lines += 1; });
      child.stderr.on('data', (/** @type {Buffer} */ b) => { if (stderr.length < 4_096) stderr += b.toString(); });
      child.on('error', (err) => reject(signal?.aborted ? Archive.#stopped() : new Error(`tar failed: ${err.message}`)));
      child.on('close', (code) => {
        if (signal?.aborted) reject(Archive.#stopped());
        else if (code === 0) resolve(lines);
        else reject(new Error(`tar failed: ${(stderr.trim().split('\n')[0] || `exit code ${code}`).slice(0, 200)}`));
      });
    });
  }

  static #stopped() { return new Error('tar stopped: the service is shutting down'); }

  /** For create and extract, which print nothing on success. @param {string[]} args @param {AbortSignal} [signal] @returns {Promise<string>} */
  static #tar(args, signal) {
    return new Promise((resolve, reject) => {
      execFile('tar', args, { env: Archive.ENV, maxBuffer: 1024 * 1024, signal }, (err, stdout, stderr) => {
        if (err && signal?.aborted) reject(Archive.#stopped());
        else if (err) reject(new Error(`tar failed: ${String(stderr || err.message).trim().split('\n')[0].slice(0, 200)}`));
        else resolve(stdout);
      });
    });
  }
}
