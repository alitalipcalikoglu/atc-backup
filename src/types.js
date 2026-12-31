/**
 * Shared JSDoc typedefs for the backup service. No runtime exports.
 */

/** @typedef {'read'|'write'|'readwrite'|'admin'} KeyRole */

/**
 * @typedef {object} ApiKey
 * @property {string} id
 * @property {string} secret
 * @property {KeyRole} role
 * @property {string[]|null} sources   Sources the key may touch; null = all.
 */

/**
 * @typedef {object} Source
 * @property {string} id     Stable name, usually the owning service id (`atc-auth`).
 * @property {string} path   Absolute path of the live SQLite file, or of the file or directory of a tree source.
 * @property {'sqlite'|'tree'} kind  `sqlite`: online backup of a database. `tree`: a file or directory packed into a `.tar.gz`.
 * @property {readonly string[]} exclude  Trees: names directly under the path that are not packed (`BACKUP_TREE_EXCLUDE`).
 * @property {string|null} ownerUrl  Base URL of the owning service (`BACKUP_OWNER_URLS`); a live restore asks its `/health` first.
 */

/**
 * @typedef {object} WalShip
 * @property {string} dir          Segments go to `<dir>/<source>/<seq>.wal`, with `manifest.json` beside them.
 * @property {readonly string[]} sources    Database sources whose WAL is shipped.
 * @property {number} intervalSec  Seconds between shipping rounds.
 * @property {number} keep         Newest segments kept per source.
 */

/**
 * @typedef {object} Schedule
 * @property {number} intervalMin     Minutes between scheduled backups of a source; 0 = manual only.
 * @property {number} retentionCount  Newest successful backups kept per source.
 * @property {number} retentionDays   Successful backups older than this are deleted; 0 = no age limit.
 * @property {number} tickMs          How often the scheduler looks for due sources.
 * @property {number} pagesPerStep    SQLite pages copied per backup step (other work runs between steps).
 * @property {number} timeoutMs       Deadline of one backup (`BACKUP_TIMEOUT_MS`): copy, check, encryption and checksum together.
 */

/**
 * @typedef {object} MediaTarget
 * @property {string} url
 * @property {string} apiKey
 * @property {number} timeoutMs
 * @property {readonly string[]} exclude  Source ids whose backups are never copied to atc-media (`MEDIA_COPY_EXCLUDE`).
 */

/**
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string|undefined} dbBackupDir
 * @property {string} backupDir
 * @property {string} restoreDir
 * @property {Source[]} sources
 * @property {ApiKey[]} apiKeys
 * @property {number} rateLimitMax
 * @property {MediaTarget|null} media
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut  atc-webhook-out target for operational events (null = off).
 * @property {Schedule} schedule
 * @property {boolean} allowLiveRestore
 * @property {Record<string, string>} encryptionKeys  Key id -> 64 hex characters (`BACKUP_KEYS`).
 * @property {string|null} activeKeyId  Key new backups are encrypted with; null = stored unencrypted.
 * @property {number} drillIntervalHours  Hours between automatic restore drills of the newest backup per source; 0 = off.
 * @property {number} checkTimeoutMs  Time limit of one integrity check or drill row count (`CHECK_TIMEOUT_MS`); the check runs in a child process that is killed at the limit or at shutdown.
 * @property {number} copyRetryMax  Retries of a failed copy to atc-media after the first attempt (`COPY_RETRY_MAX`).
 * @property {WalShip|null} walShip  WAL shipping for a standby; null = off.
 */

/** @typedef {'running'|'ok'|'failed'} BackupStatus */
/** @typedef {'schedule'|'manual'|'pre-restore'} BackupTrigger */

/**
 * @typedef {object} BackupRow
 * @property {string} id
 * @property {string} source
 * @property {BackupStatus} status
 * @property {BackupTrigger} trigger
 * @property {string|null} file          Name inside BACKUP_DIR/<source>/.
 * @property {number|null} size
 * @property {string|null} sha256
 * @property {number|null} pages
 * @property {'sqlite'|'tar.gz'} format
 * @property {number} encrypted          1 when the stored file is AES-256-GCM encrypted.
 * @property {number|null} drill_at
 * @property {number|null} drill_ok
 * @property {string|null} drill_detail  JSON: what the last restore drill found.
 * @property {string|null} error
 * @property {string} created_by
 * @property {number} started_at
 * @property {number|null} finished_at
 * @property {number|null} verified_at
 * @property {number|null} verify_ok
 * @property {string|null} media_id
 * @property {string|null} media_error
 * @property {'pending'|'stored'|'failed'|null} copy_status  Copy to atc-media; null when none was ever attempted.
 * @property {number} copy_attempts      Upload attempts made for the current copy.
 * @property {number|null} copy_next_at  When the retry worker tries a pending copy again.
 * @property {string|null} key_id        Encryption key id of an encrypted file.
 * @property {number} authenticated      0 when the record was imported from a manifest nobody vouches for.
 */

/**
 * Whether backups of a source are copied to atc-media: `off` (no MEDIA_URL), `on`, `excluded`
 * (MEDIA_COPY_EXCLUDE) or `self-containing` (the tree was found to hold the storage of the atc-media
 * instance behind MEDIA_URL, so its copies are refused).
 * @typedef {'off'|'on'|'excluded'|'self-containing'} MediaCopyState
 */

/**
 * A record rebuilt from the manifest beside a backup file.
 * @typedef {object} ImportRow
 * @property {string} id
 * @property {string} source
 * @property {BackupTrigger} trigger
 * @property {string} created_by
 * @property {number} started_at
 * @property {number} finished_at
 * @property {string} file
 * @property {number} size
 * @property {string} sha256
 * @property {number|null} pages
 * @property {'sqlite'|'tar.gz'} format
 * @property {string|null} key_id
 * @property {string|null} unauthenticated  Why nobody vouches for the manifest; null when its signature holds.
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
