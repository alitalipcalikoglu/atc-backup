import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    -- One row per backup attempt. The file lives at BACKUP_DIR/<source>/<file>; failed rows keep no file.
    CREATE TABLE backups (
      id          TEXT PRIMARY KEY,
      source      TEXT NOT NULL,
      status      TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed')),
      trigger     TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual', 'pre-restore')),
      file        TEXT,
      size        INTEGER,
      sha256      TEXT,
      pages       INTEGER,
      format      TEXT NOT NULL DEFAULT 'sqlite' CHECK (format IN ('sqlite', 'tar.gz')),
      encrypted   INTEGER NOT NULL DEFAULT 0,
      drill_at    INTEGER,
      drill_ok    INTEGER,
      drill_detail TEXT,
      error       TEXT,
      created_by  TEXT NOT NULL,
      started_at  INTEGER NOT NULL,
      finished_at INTEGER,
      verified_at INTEGER,
      verify_ok   INTEGER,
      media_id    TEXT,
      media_error TEXT
    );
    CREATE INDEX backups_source ON backups (source, started_at DESC);
    CREATE INDEX backups_started ON backups (started_at DESC);
    `,
    `
    -- v1.41: copy state for the retry worker, and the key id of an encrypted file.
    ALTER TABLE backups ADD COLUMN copy_status TEXT CHECK (copy_status IN ('pending', 'stored', 'failed'));
    ALTER TABLE backups ADD COLUMN copy_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE backups ADD COLUMN copy_next_at INTEGER;
    ALTER TABLE backups ADD COLUMN key_id TEXT;
    UPDATE backups SET copy_status = 'stored', copy_attempts = 1 WHERE media_id IS NOT NULL;
    UPDATE backups SET copy_status = 'pending', copy_attempts = 1, copy_next_at = 0 WHERE media_id IS NULL AND media_error IS NOT NULL AND status = 'ok';
    UPDATE backups SET key_id = 'default' WHERE encrypted = 1;
    CREATE INDEX backups_copy_due ON backups (copy_status, copy_next_at) WHERE copy_status = 'pending';
    `,
    `
    -- v1.45: 0 for a record that came from a manifest nobody vouches for (POST /v1/import without a valid signature).
    ALTER TABLE backups ADD COLUMN authenticated INTEGER NOT NULL DEFAULT 1;
    `,
  ];
}
