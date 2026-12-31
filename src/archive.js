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
  static ENV = Object.freeze({ ...process.env, COPYFILE_DISABLE: '1', LC_ALL: 'C' });

  /** What tar says about a file that changed, shrank or went away while it was read. The archive holds everything else. */
  static CHANGED = /: (file changed as we read it|File removed before we read it|File shrank by \d+ bytes; padding with zeros|(Cannot stat: )?No such file or directory)$/;

  /**
   * Pack a file or directory into `dest`. Files of a live tree may change or go away meanwhile: that is
   * a warning, not a failure, and the caller reads the archive back ({@link check}) in any case.
   * @param {string} path @param {string} dest @param {AbortSignal} [signal]
   * @param {readonly string[]} [exclude]  Names directly under `path` that are left out.
   */
  static create(path, dest, signal, exclude = []) {
    const root = `./${basename(path)}`;
    // `./name` so a name starting with a dash is never read as an option.
    return Archive.#tar(['-czf', dest, ...exclude.map((name) => `--exclude=${root}/${name}`), '-C', dirname(path), root], signal, (line) => Archive.CHANGED.test(line) && line.includes(`${root}/`));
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

  /** tar's closing remark about an earlier message says nothing by itself. @param {string} stderr @param {(line: string) => boolean} harmless */
  static #onlyHarmless(stderr, harmless) {
    const lines = stderr.split('\n').filter((l) => l.trim() && !/^(bsd)?tar: (Error exit delayed from previous errors|error exit delayed from previous errors)\.?$/.test(l));
    return lines.length > 0 && lines.every(harmless);
  }

  static #stopped() { return new Error('tar stopped: the service is shutting down'); }

  /**
   * For create and extract, which print nothing on success.
   * @param {string[]} args @param {AbortSignal} [signal]
   * @param {(line: string) => boolean} [harmless]  With exit code 1 (GNU tar: "some files differ") and nothing but such lines, tar did its work.
   * @returns {Promise<string>}
   */
  static #tar(args, signal, harmless) {
    return new Promise((resolve, reject) => {
      execFile('tar', args, { env: Archive.ENV, maxBuffer: 1024 * 1024, signal }, (err, stdout, stderr) => {
        if (err && signal?.aborted) reject(Archive.#stopped());
        else if (err && err.code === 1 && harmless && Archive.#onlyHarmless(String(stderr), harmless)) resolve(stdout);
        else if (err) reject(new Error(`tar failed: ${String(stderr || err.message).trim().split('\n')[0].slice(0, 200)}`));
        else resolve(stdout);
      });
    });
  }
}
