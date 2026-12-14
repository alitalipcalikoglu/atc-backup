import { DatabaseSync } from 'node:sqlite';

/**
 * Child process of `SqliteCheck`: answers one `{ op, path, readOnly }` message over IPC and exits.
 * `integrity` answers `ok` or the first problem (an open failure is reported the same way);
 * `tables` answers `{ table: rowCount }`.
 */
class SqliteCheckChild {
  /** @param {{ op: 'integrity'|'tables', path: string, readOnly: boolean }} m */
  static answer(m) {
    if (m.op === 'integrity') {
      let db;
      try {
        db = new DatabaseSync(m.path, { readOnly: m.readOnly });
        const rows = db.prepare('PRAGMA integrity_check').all();
        return String(rows[0]?.integrity_check ?? 'no result');
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      } finally {
        db?.close();
      }
    }
    const db = new DatabaseSync(m.path, { readOnly: true });
    try {
      /** @type {Record<string, number>} */ const out = {};
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
        out[String(t.name)] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${String(t.name).replace(/"/g, '""')}"`).get()?.n ?? 0);
      }
      return out;
    } finally {
      db.close();
    }
  }
}

process.once('message', (/** @type {any} */ m) => {
  /** @type {{ ok: boolean, result?: unknown, error?: string }} */ let reply;
  try { reply = { ok: true, result: SqliteCheckChild.answer(m) }; } catch (err) { reply = { ok: false, error: err instanceof Error ? err.message : String(err) }; }
  /** @type {NonNullable<typeof process.send>} */ (process.send)(reply, () => process.exit(0));
});
