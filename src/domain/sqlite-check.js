import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * `PRAGMA integrity_check` and per-table row counts of a SQLite file, run in a separate process so a
 * large database never blocks this service's event loop and the check can be stopped at any moment:
 * an `AbortSignal` (shutdown) or the time limit kills the process with `SIGKILL` and the promise
 * rejects. A worker thread cannot give that guarantee: `node:sqlite` has no interrupt, a thread inside
 * one long SQLite call cannot be terminated until the call returns, and `process.exit()` waits for it,
 * so a huge file would hold the process past PM2's `kill_timeout`.
 */
export class SqliteCheck {
  static SCRIPT = fileURLToPath(new URL('./sqlite-check-child.js', import.meta.url));
  /** Default time limit of one check (`CHECK_TIMEOUT_MS`). */
  static TIMEOUT_MS = 600_000;

  /**
   * `ok`, or the first problem the check reports (or why the file would not open).
   * @param {string} path
   * @param {{ readOnly: boolean, signal?: AbortSignal, timeoutMs?: number }} o
   * @returns {Promise<string>}
   */
  static async integrity(path, { readOnly, signal, timeoutMs }) {
    return /** @type {string} */ (await SqliteCheck.#run({ op: 'integrity', path, readOnly }, signal, timeoutMs));
  }

  /**
   * Row count of every user table of a database file.
   * @param {string} path
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [o]
   * @returns {Promise<Record<string, number>>}
   */
  static async tableCounts(path, { signal, timeoutMs } = {}) {
    return /** @type {Record<string, number>} */ (await SqliteCheck.#run({ op: 'tables', path, readOnly: true }, signal, timeoutMs));
  }

  /**
   * @param {{ op: 'integrity'|'tables', path: string, readOnly: boolean }} message
   * @param {AbortSignal|undefined} signal
   * @param {number} [timeoutMs]
   * @returns {Promise<unknown>}
   */
  static #run(message, signal, timeoutMs = SqliteCheck.TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const child = fork(SqliteCheck.SCRIPT, [], { execArgv: ['--disable-warning=ExperimentalWarning'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json' });
      let settled = false;
      /** @param {() => void} settle */
      const finish = (settle) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        settle();
      };
      const onAbort = () => finish(() => reject(/** @type {AbortSignal} */ (signal).reason));
      const timer = setTimeout(() => finish(() => reject(new Error(`the check took longer than ${timeoutMs} ms (CHECK_TIMEOUT_MS)`))), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.once('message', (/** @type {{ ok: boolean, result?: unknown, error?: string }} */ m) => finish(() => (m.ok ? resolve(m.result) : reject(new Error(String(m.error))))));
      child.once('error', (err) => finish(() => reject(err)));
      child.once('exit', (code, sig) => finish(() => reject(new Error(`the check process exited (${sig ?? code}) without a result`))));
      child.send(message);
    });
  }
}
