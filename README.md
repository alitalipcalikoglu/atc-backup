# atc-backup

Scheduled online backups of the platform's SQLite data files. Each backup is taken through SQLite's backup API from one snapshot while the owning service keeps running, stored as one self-contained file, checked with `PRAGMA integrity_check` and recorded with its SHA-256. Retention by count and age, download with checksum, re-verify, restore to a file, a guarded live restore with a safety backup, and optional second copies in atc-media (off this host only when that atc-media stores its files elsewhere). HTTP only.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `@atc-web/atc-service-core`. Storage and backups use `node:sqlite` (Node 22.13+).

## Run

```bash
cp .env.example .env        # set BACKUP_API_KEYS and BACKUP_SOURCES
npm ci
npm run dev
```

Production: `npm ci --omit=dev && pm2 start ecosystem.config.cjs`, or `docker build -t atc-backup .` and run it with the source volumes mounted under `/sources/<id>` (see [examples/operations.md](examples/operations.md)).

Tests and type check: `npm test`, `npm run typecheck`.

## Model

- **Source**: `id=path` from `BACKUP_SOURCES` (the live SQLite file of another service, copied online) or from `BACKUP_TREES` (a file or directory such as media blobs or key files, packed into a `.tar.gz` by the system `tar`). Paths come only from configuration.
- **Backup**: one attempt for one source, `status` `running`, `ok` or `failed`, `trigger` `schedule`, `manual` or `pre-restore`. An `ok` backup has a file in `BACKUP_DIR/<source>/`, its size, page count and SHA-256, and a manifest beside it (`<file>.json`).
- **Snapshot and deadline**: the copy holds one read transaction on a WAL database, so writers go on and never restart it (a source with a rollback journal is copied without it, because the reader would lock its owner out). One backup may take `BACKUP_TIMEOUT_MS`; then it fails and the queue goes on.
- **Import**: when this service lost its own database, `POST /v1/import` registers the files in `BACKUP_DIR` again from their manifests. Every field, name, size and checksum is checked, and existing records are never changed. With `BACKUP_KEYS` manifests are signed and only valid signatures are taken; without keys nobody can tell a forged file from a real one, so imported records are marked `authenticated: false` and a standby never pulls them. See [examples/import.md](examples/import.md).
- **Schedule**: every `BACKUP_INTERVAL_MIN` per source, counted from the newest attempt; a failed attempt is retried 5 min after it ended, doubling with each further failure up to the interval; `0` = manual only (copy retries and restore drills of those backups go on). Backups and restores run one at a time.
- **Retention**: after each successful backup, keep the newest `RETENTION_COUNT`, drop those older than `RETENTION_DAYS`; the newest is always kept. Safety copies (`pre-restore`) are kept apart: the newest 3 per source, so a restore never evicts scheduled backups.
- **Restore**: to `RESTORE_DIR/<target>` (a file, or a directory for a tree), or (databases only, with `ALLOW_LIVE_RESTORE=true` and `confirm`) over the live file after a safety backup. `from: "media"` restores the atc-media copy (downloaded to a temporary file, checked against the recorded size and SHA-256) when the local file is lost.
- **Live-restore guard**: a live restore is refused with `409 OWNER_RUNNING` while the owning service runs: its `/health` (`BACKUP_OWNER_URLS`) answers, or another connection holds the database write lock (a `BEGIN IMMEDIATE` probe with `busy_timeout = 0` that rolls back at once, so it never keeps the lock). `force: true` overrides it.
- **Encryption**: with an active key every new backup is stored AES-256-GCM encrypted (`*.enc`) and records its key id; verify, drill and restore decrypt on the fly with the key the record names; `npm run decrypt` opens a file outside the service. Keys: `BACKUP_KEYS=id:hex,…`, with `BACKUP_ACTIVE_KEY` when it lists more than one key; it is the only key setting.
- **Key rotation**: add the new key to `BACKUP_KEYS`, make it `BACKUP_ACTIVE_KEY`, keep the old one, call `POST /v1/rekey`: every backup on another key is re-encrypted with the active one (new file `….k-<id>.enc` read back and compared before it replaces the old one; a crash leaves at most a second file of the backup, removed at the next start). The atc-media copy written with the old key is deleted too; one that could not be is listed in `failed`. When `failed` is empty, the old key can go. See [examples/key-rotation.md](examples/key-rotation.md).
- **Copies in atc-media**: with `MEDIA_URL` each successful backup is copied to atc-media, except those of the sources in `MEDIA_COPY_EXCLUDE`. A copy is off this host only when that atc-media runs (or stores its files) on another one; an atc-media on this host protects against a deleted file, not against a lost disk or host. A failed copy stays `pending` and a worker retries it with doubling delays (60 s up to 1 h) until `COPY_RETRY_MAX` retries have failed (`failed`); `POST /v1/backups/:id/copy` retries on demand, `POST /v1/reconcile` re-queues copies missing in atc-media, adopts matching files no record names, reports orphans and deletes those named in `deleteOrphans`.
- **Trees that hold atc-media itself**: a tree with the storage of the atc-media behind `MEDIA_URL` must be in `MEDIA_COPY_EXCLUDE`; its copies would land inside the next archive and double it every time. The service finds that out by itself (a file it uploaded shows up in the tree), refuses the copy, logs it, publishes `ops.backup.failed` (stage `upload`) and sets `mediaCopy: "self-containing"` on the source. The local backups go on.
- **WAL shipping** (limited, for a standby): with `WAL_SHIP_DIR` every `WAL_SHIP_INTERVAL_SEC` the service runs `PRAGMA wal_checkpoint(PASSIVE)` on each shipped database and copies its `-wal` file, cut at the last whole frame, to `WAL_SHIP_DIR/<source>/<seq>.wal` with a `manifest.json`; an unchanged WAL ships nothing; the newest `WAL_SHIP_KEEP` are kept. See [examples/wal-shipping.md](examples/wal-shipping.md).
- **Warm standby**: `npm run standby -- <source> <target-file>` on a second host pulls the newest successful snapshot (never a `pre-restore` safety copy, nor one imported unauthenticated) from the primary (`PRIMARY_BACKUP_URL`, `PRIMARY_BACKUP_API_KEY`), checks its checksum and integrity and swaps it in; see [examples/standby.md](examples/standby.md).
- **Restore drill**: every `DRILL_INTERVAL_HOURS` (24) the newest backup of each source is restored into a scratch place and read back (row counts of every table, or every archive entry); a failure publishes `ops.backup.failed`.
- **Integrity checks off the event loop**: `PRAGMA integrity_check` (after every backup, on verify and drill) and the drill's row counts run in a short-lived child process. Shutdown kills it at once, so a huge database never holds the process past PM2's `kill_timeout`, and `CHECK_TIMEOUT_MS` (10 min) bounds one check: a database whose check takes longer fails that backup, verify or drill with a message naming the limit. Raise it for very large files.

## API

| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/health`, `/ready`, `/v1/info` | none | Probes, identity |
| GET | `/metrics` | read | Prometheus text (only the key's sources) |
| GET | `/v1/sources`, `/v1/sources/:id` | read | Sources with their newest backup and next due time |
| POST | `/v1/sources/:id/backups` | write | Back up now; waits, returns the record (`ok` or `failed`) |
| GET | `/v1/backups` | read | Newest first; `source`, `status`, `safety` (`true` only, `false` without `pre-restore` copies), `authenticated` (`true`/`false`), `limit`, `cursor` |
| GET / DELETE | `/v1/backups/:id` | read / admin | One backup; delete it and its file |
| GET | `/v1/backups/:id/download` | admin | The file, with `X-Checksum-SHA256`; one `Range: bytes=` range (`206`, `416`) |
| POST | `/v1/backups/:id/verify` | write | Re-hash and integrity check |
| POST | `/v1/backups/:id/drill` | write | Restore drill: unpack into a scratch place and read it back |
| POST | `/v1/backups/:id/restore` | admin | `{ target, overwrite }` or `{ live: true, confirm, force }`; `from: "local" \| "media"` |
| POST | `/v1/backups/:id/copy` | admin | Copy to atc-media now, with a fresh retry budget |
| POST | `/v1/reconcile` | admin (unscoped) | Compare records with atc-media: re-queue missing copies, adopt matching files, report orphans; `{ deleteOrphans: [ids] }` deletes the named ones |
| POST | `/v1/import` | admin (unscoped) | Register the backup files in `BACKUP_DIR` that have no record, from their signed manifests; `{ allowUnauthenticated: true }` also takes unsigned ones, marked `authenticated: false` |
| POST | `/v1/rekey` | admin (unscoped) | Re-encrypt every backup on another key with the active key: `{ keyId, reencrypted, skipped, failed, interrupted }` |
| GET | `/v1/sources/:id/wal` | read | Shipped WAL segments, newest first; `limit`, `cursor` |
| GET | `/v1/stats` | read | Totals, failing and stale sources |

Errors: `{ "error": { "code", "message" } }` — `VALIDATION_FAILED`, `INVALID_ARGUMENT`, `INVALID_CURSOR`, `KEY_UNKNOWN` (400); `UNAUTHORIZED` (401); `FORBIDDEN`, `LIVE_RESTORE_DISABLED` (403); `SOURCE_NOT_FOUND`, `BACKUP_NOT_FOUND`, `COPY_NOT_FOUND`, `NOT_FOUND` (404); `BUSY`, `SOURCE_MISSING`, `INVALID_STATE`, `TARGET_EXISTS`, `CHECKSUM_MISMATCH`, `INTEGRITY_FAILED`, `OWNER_RUNNING`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `RANGE_NOT_SATISFIABLE` (416); `RATE_LIMITED` (429); `MEDIA_ERROR` (502); `SHUTTING_DOWN` (503). Full contract: [openapi.yaml](openapi.yaml).

## Conventions

- Lists answer `{ items, nextCursor }`; pass `nextCursor` back as `cursor` (opaque; a bad one is `400 INVALID_CURSOR`). Sources are a complete list (`nextCursor: null`); backups page newest first. Backups have `bk_<time><random>` ids (the platform's one id format); source ids are natural keys.
- Backup, verify, drill and restore honour `Idempotency-Key`: a repeat with the same key (per API key and caller — the console's `X-Actor` counts — for 24 h) replays the first 2xx answer with `Idempotent-Replayed: true`; another body is `409 IDEMPOTENCY_MISMATCH`.

## Examples

Sources, backups, retention, download and verify, restore, media copies, scoped keys: [examples/README.md](examples/README.md).

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT`, `HOST` | `3017`, `0.0.0.0` | Listen address |
| `BACKUP_API_KEYS` | required | `id:secret[:role][:source+source]`; the platform roles `read`, `write`, `readwrite` (default), `admin`: `write` runs, verifies and drills, `admin` alone downloads, restores and deletes. A key without the role gets `403 FORBIDDEN` before the body is validated |
| `BACKUP_SOURCES` | empty | `id=path,…`; relative paths resolve against the working directory |
| `BACKUP_TREES` | empty | `id=path,…` for files and directories (packed as tar.gz; needs `tar` on the host) |
| `BACKUP_KEYS` | empty | `id:hex,…` (ids lowercase, up to 32 characters; 64 hex characters each). Backups are encrypted at rest when a key is active; empty stores them unencrypted. Keep keys outside the backup volume: without them the files cannot be opened |
| `BACKUP_ACTIVE_KEY` | the only key | Key id new backups and `POST /v1/rekey` use; required when more than one key is configured |
| `BACKUP_OWNER_URLS` | empty | `id=url,…` base URL of the service owning a database source; a live restore asks its `/health` (2 s) and refuses while it answers (`https` only, `http` with `ALLOW_INSECURE_URLS=true`) |
| `DRILL_INTERVAL_HOURS` | `24` | Restore drill of the newest backup per source; `0` = off |
| `CHECK_TIMEOUT_MS` | `600000` | Time limit of one integrity check or drill row count (ms, or `30s`/`10m`); 1 s to 24 h |
| `BACKUP_DIR`, `RESTORE_DIR` | `./data/backups`, `./data/restores` | Created 0700; files 0600 |
| `BACKUP_INTERVAL_MIN` | `360` | Minutes between scheduled backups; `0` = manual only |
| `BACKUP_TIMEOUT_MS` | `3600000` | Deadline of one backup: copy or `tar`, check, encryption and checksum together (ms, or `30m`/`2h`); 1 s to 24 h |
| `RETENTION_COUNT`, `RETENTION_DAYS` | `14`, `30` | Kept per source; `0` days = no age limit |
| `TICK_MS`, `PAGES_PER_STEP` | `60000`, `100000` | Scheduler check interval; SQLite pages per backup step |
| `ALLOW_LIVE_RESTORE` | `false` | Allow replacing a source's live file |
| `MEDIA_URL`, `MEDIA_API_KEY`, `MEDIA_TIMEOUT_MS` | empty, empty, `120000` | Copy each backup to atc-media (both or neither; `https` only, `http` with `ALLOW_INSECURE_URLS=true` for a local install). Give the service its own media key: reconcile treats every file of that key as either a copy or an orphan. The timeout bounds one whole upload or download |
| `MEDIA_COPY_EXCLUDE` | empty | `id,…` of `BACKUP_SOURCES` / `BACKUP_TREES` ids whose backups are never copied to atc-media; an unknown id stops the start. Required in effect for a tree that holds the storage of the atc-media behind `MEDIA_URL` |
| `BACKUP_TREE_EXCLUDE` | empty | `id=name\|name,…`: names directly under a tree's path that its archive leaves out, e.g. `media-files=tmp\|uploads\|trash` (what atc-media is still receiving or about to delete) |
| `COPY_RETRY_MAX` | `5` | Retries of a failed copy after the first attempt (0-50), 60 s apart doubling up to 1 h, checked every `TICK_MS` |
| `WAL_SHIP_DIR` | empty | WAL shipping on: segments go to `<dir>/<source>/`; must lie outside `BACKUP_DIR` and `RESTORE_DIR` |
| `WAL_SHIP_SOURCES` | every database source | Comma-separated `BACKUP_SOURCES` ids to ship (needs `WAL_SHIP_DIR`) |
| `WAL_SHIP_INTERVAL_SEC`, `WAL_SHIP_KEEP` | `300`, `288` | Seconds between rounds (5-86400); newest segments kept per source (1-100000) |
| `DB_PATH`, `DB_BACKUP_DIR`, `BODY_LIMIT`, `RATE_LIMIT_MAX` | `./data/backup.db`, –, `16384`, `600` | |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, comma separated, no host names. The client is the first unlisted address in `X-Forwarded-For`, from the right; any other peer's forwarding headers are ignored. Behind atc-gateway the address it connects from (`127.0.0.1,::1` on one host), never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start |
| `TLS_CERT_PATH`, `TLS_KEY_PATH`, `LOG_LEVEL` | | As in every service |
| `WEBHOOK_OUT_URL`, `WEBHOOK_OUT_API_KEY`, `WEBHOOK_OUT_TIMEOUT_MS` | empty, empty, `5000` | Publish events to atc-webhook-out (URL and key both or neither; a `publish` key) |
| `AUDIT_URL`, `AUDIT_API_KEY` | empty | Forward audit events (both or neither) |
| `AUDIT_DRAIN_MS` | `5000` | Shutdown budget for delivering the audit backlog (`30s` and the other duration forms are accepted). The force-exit budget is 10 000 (one copy step) + `MEDIA_TIMEOUT_MS` + `WEBHOOK_OUT_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000 (145 000 ms with media on, 25 000 without); PM2 `kill_timeout` (150 000) must exceed it, see [docs/READINESS.md](docs/READINESS.md) |

## Breaking changes

- 1.45: a tree that holds the storage of the receiving atc-media is no longer copied there; list it in `MEDIA_COPY_EXCLUDE`. Existing nested copies stay until retention removes their backups.
- 1.45: `POST /v1/reconcile` takes a body (`deleteOrphans`) and answers `adopted`, `orphansDeleted` and `orphansKept` as well; a file that matches a backup without a copy is adopted instead of reported as an orphan.
- 1.45: a failed scheduled backup is retried after minutes instead of a whole interval, so `nextDueAt` of a failing source is earlier; a backup that takes longer than `BACKUP_TIMEOUT_MS` (1 h) fails.
- 1.45: `POST /v1/rekey` lists a backup in `failed` when its old atc-media copy could not be replaced or deleted. Backups of sources that are no longer configured are not copied to atc-media.
- 1.45: `BACKUP_DIR` holds a `<file>.json` manifest beside every backup file.
- 1.34: API keys use the platform roles `read`, `write`, `readwrite` (default when the role is omitted; a key without a role was rejected before) and `admin`. Running, verifying and drilling a backup now need `write`; downloading, restoring and deleting still need `admin`. Existing `read` and `admin` keys keep working unchanged.
- 1.41: a live restore is refused with `409 OWNER_RUNNING` while the owner's `/health` (`BACKUP_OWNER_URLS`) answers or a connection holds the database write lock; pass `force: true` to restore anyway.
- 1.41: verify, restore and rekey of a backup whose key id is not configured answer `400 KEY_UNKNOWN` (verify used to record a failed check instead; a drill still records the failure).
- 1.41: failed copies to atc-media are retried with backoff up to `COPY_RETRY_MAX` (5) times instead of 3 times per process; the backup carries `copy` (`status`, `attempts`, `lastError`, `mediaId`, `nextAttemptAt`) next to the unchanged `media`.
- 1.41: operations started or cut off during shutdown answer `503 SHUTTING_DOWN`; a backup cut off at shutdown is recorded `failed` (`interrupted: the service is shutting down`).
- 1.34: `MEDIA_URL` and `WEBHOOK_OUT_URL` must be `https`; set `ALLOW_INSECURE_URLS=true` for a local `http` install. `PORT=0` is refused unless `ALLOW_EPHEMERAL_PORT=true` (tests only).

## Security notes

- Backups hold everything the sources store (password hashes, keys, sessions). Folders are 0700 and files 0600; downloads are admin only and audited.
- The API never takes a path. Restore targets are plain file names inside `RESTORE_DIR`; this service's own database and files inside its folders cannot be sources.
- A live restore needs the operator switch, a `confirm` of the source id, a stopped owner (or `force`), a verified checksum and a successful safety backup.
- Restores from media only ever ask `MEDIA_URL`: the path and signature of atc-media's signed URL are used, never its host. The download is size-capped while streaming and checked against the recorded SHA-256.
- `BACKUP_OWNER_URLS` hosts are the only other outbound targets; they come from configuration, never from a request.
- Every route checks the key's role and source scope; a scoped key gets `404` for other sources' backups.

## Code layout

```
src/
  application.js           composition root, scheduler, lifecycle
  config.js, db.js, types.js
  domain/backup-service.js online backup, integrity, checksums, retention, verify, restore, import, scheduling
  domain/backup-manifest.js     the checked `<file>.json` beside every backup file
  domain/media-storage-probe.js finds the receiving atc-media's storage inside a tree
  store/backup-store.js    SQLite statements for backup records
  domain/wal-shipper.js    WAL checkpoint and segment copies for a standby
  crypto/                  Cipher (AES-256-GCM files), KeyRing (key ids, active key)
  net/media-client.js      streamed upload, download, listing and delete in atc-media
  http/                    BackupApi routes, ApiKeyAuth (roles, source scopes), ByteRange, Schemas, Views
test/                      node:test suites
```

## Out of scope by design

- Databases other than SQLite, and files on other hosts (mount them; there is no agent). Trees are archived by the system `tar`, so a very large tree takes proportionally long and is a full copy each time.
- Removing an old key while backups still use it: `POST /v1/rekey` must report no `failed` entries first. Restart the service once with only the new key while its database is intact, so the manifests of unencrypted backups are signed again too.
- Incremental or deduplicated tree backups: every tree backup is a full archive.
- Point-in-time recovery between backups. WAL shipping copies WAL segments for a standby; nothing replays them, there is no target time, and segments roll a snapshot forward only when applied by hand, the newest segment of every WAL generation since the snapshot in `checkpointSeq` order; a skipped generation damages the copy instead of leaving it unchanged (see [examples/wal-shipping.md](examples/wal-shipping.md)).
- Stopping and starting the owning service around a live restore; the operator does that.

## Events

With `WEBHOOK_OUT_URL` set the service publishes `backup.completed`, `ops.backup.failed` (a failed copy (`stage: backup`), a failed first upload to atc-media (`upload`), a copy whose retries are spent (`copy`) or a failed drill (`drill`)) and `ops.backup.stale` (no successful backup of a source for two intervals; once per interval). Best effort, bounded queue; see [examples/events.md](examples/events.md).

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, `atc-backup.backup.create` (meta: source, status), `atc-backup.backup.download` (meta: source), `atc-backup.backup.verify` (meta: checksumOk, integrity), `atc-backup.backup.restore` (meta: live, target, safetyBackupId, and `from: media` / `force: true` when set), `atc-backup.backup.delete` (meta: source), `atc-backup.backup.copy` (meta: source, status), `atc-backup.copies.reconcile` (meta: requeued, adopted, orphans, and orphansDeleted when some were), `atc-backup.backups.import` (meta: files, imported, unauthenticated, skipped, interrupted) and `atc-backup.keys.rekey` (target: the active key id; meta: reencrypted, skipped, failed, interrupted) are forwarded with `success`, or `denied` on 403. Scheduled runs, retention, copy retries by the worker and WAL shipping are not audited. Details: [examples/audit-events.md](examples/audit-events.md).

## Scaling model

**B — single-node stateful.** One process per `DB_PATH`, on the host (or with the volumes) of its sources. See [docs/READINESS.md](docs/READINESS.md).

## Observability

Request logs with request id and trace context; `/metrics` (last success time, last outcome, stored count and bytes per source, `backup_media_copy_refused`); `/v1/stats` (failing, stale); `/ready`.

Event publishing is observable as `events_publish_enabled`, `events_publish_total{result="published|sent|dropped|failed"}` and `events_publish_pending`.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status`. A rising `dropped` means audit events are being lost; a `pending` that does not drain or a non-zero `refused_status` (the HTTP status with which atc-audit refuses this service) means they are held back. Alert on all three.

## Backup / restore

Of this service: `DB_PATH` holds only records; the data is the files in `BACKUP_DIR` with their manifests (and their atc-media copies). Copy `BACKUP_DIR` to another host: with it and `BACKUP_KEYS`, `POST /v1/import` rebuilds the records. Of the sources: [examples/restore.md](examples/restore.md).

## Verification

v1.44 failover drill on one host (a second instance shipping `atc-shortlink`'s WAL every 5 s, `npm run standby` against the primary, owner stopped): the snapshot rolled forward with the newest segment of every generation since it, in order, passed `PRAGMA integrity_check` and held every row written up to the last shipped round; rows written after that round (3.5 s of writes) were lost. Applying only the newest segment, as this README used to describe, damaged the copy, so the procedure in [examples/wal-shipping.md](examples/wal-shipping.md) now names every generation.

## License

MIT, see [LICENSE](LICENSE).
