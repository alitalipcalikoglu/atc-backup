# `atc-backup` readiness contract

## Purpose
Scheduled online backups of the platform's SQLite data files: consistent copies taken while the
owning service runs, integrity-checked and checksummed, with retention, download, verify, restore to
a file, guarded live restore and optional second copies in atc-media (off this host only when that atc-media
stores its files elsewhere).

## Dependencies
Read access to the source files (same host or mounted volumes). `atc-media` (optional, second
copies), `atc-audit` (optional, audit events), `atc-webhook-out` (optional, `ops.backup.failed`,
`ops.backup.stale` and `backup.completed` events through a publish-role key, best effort from a
bounded in-memory queue), the owners' `/health` from `BACKUP_OWNER_URLS` (optional, asked before a live
restore, 2 s). None is needed for a backup to succeed. A warm standby pulls snapshots
the other way round: `npm run standby -- <source> <target>` on the standby host reads this
service's newest verified snapshot (atc-stack README, "High availability").

## Persistence
Own records in SQLite at `DB_PATH` (`./data/backup.db`; Docker `/data/backup.db`), WAL, one table
`backups`. Backup files in `BACKUP_DIR/<source>/` (0700 folders, 0600 files), each with its manifest
`<file>.json` from which `POST /v1/import` rebuilds a lost record, restores in
`RESTORE_DIR`, shipped WAL segments in `WAL_SHIP_DIR/<source>/` with `manifest.json` (optional).
Migrations: three (3: `authenticated`, 0 for a record imported without a valid signature; 1: the `backups` table; 2: copy state `copy_status`/`copy_attempts`/`copy_next_at` and
`key_id`, filled from the old media columns, encrypted rows get key id `default`), by `user_version`,
snapshot before upgrading, no down migrations.

## Health / readiness
`/health` no I/O. `/ready` database ping and a writable `BACKUP_DIR`, cached 10 s; the body names
the schedule and whether media upload and live restores are enabled. A failure answers `503 { status:
'unavailable', error: 'a dependency is not ready' }` and logs the cause (never returned: the route needs no
credentials).

## Graceful shutdown
`SIGTERM`: the scheduler stops and `stopping` fires, HTTP drains, the WAL shipper's timer stops and its
round in progress is awaited, the backup, restore, drill, verify or re-encryption in progress stops at its
next chunk (the SQLite copy between two steps of `PAGES_PER_STEP` pages; encrypt, decrypt, hashing, restore
copies and WAL segment copies between two stream chunks; `tar` is killed) and a media upload, download or
listing in progress is aborted; nothing new starts (`503 SHUTTING_DOWN`),
`publisher.close(publisherCloseMs)` drains the webhook-out events for at most one delivery timeout,
`audit.drain({ timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the buffered audit events with backoff until the buffer is empty or the budget is spent) → `audit.close()` (one last request per pending batch, no backoff; what still fails is lost and logged once), database closes. The force-exit budget is derived, not fixed: `Config.forceExitMs` = 10 000 (one
copy step) + `MEDIA_TIMEOUT_MS` (120 000 with media on, 0 without) + `WEBHOOK_OUT_TIMEOUT_MS` (5 000, also
the bound when events are off) + `AUDIT_DRAIN_MS` (5 000) + 5 000 margin = 145 000 ms with media on and
25 000 ms without; PM2 `kill_timeout` is 150 s and must stay above the media-on figure
(`test/shutdown.test.js` checks both, and that a backup stops within one copy step). Restores from media,
re-encryption and WAL shipping (v1.41) add no term: every one of their long steps stops on `stopping`, and
their media transfers share the `MEDIA_TIMEOUT_MS` term. Synchronous SQLite work (`PRAGMA integrity_check`,
a drill's row counts, a WAL checkpoint) cannot be cut off; on a very large database it can outlast the
budget, and PM2's SIGKILL then ends the process; the next start marks the backup `failed` and sweeps its
scratch files. An unhandled rejection runs the same steps and exits 1. A backup
cut off by a crash is marked `failed` (`interrupted by a restart`) on the next start and its partial
file is removed.

## Resource limits
One backup or restore at a time. `PAGES_PER_STEP` 100 000 pages per backup step, `BODY_LIMIT`
16 KiB, `RATE_LIMIT_MAX` 600/min per key, last 50 failed attempts kept per source.

## Timeouts
`MEDIA_TIMEOUT_MS` 120 s per upload, download or listing page. Owner `/health` probe 2 s. One backup
(copy or `tar`, check, encryption, checksum) ends after `BACKUP_TIMEOUT_MS` (1 h) as `failed`, so no source
can hold the serial queue for good.

## Retry policy
None inside a run. A failed scheduled backup is retried 5 min after it ended, doubling with
each further failure up to the interval. A failed copy to atc-media
stays `pending` and the worker (every `TICK_MS`) retries it after 60 s, doubling up to 1 h, until
`COPY_RETRY_MAX` (5) retries have failed (`failed`, `ops.backup.failed` stage `copy`); `POST
/v1/backups/:id/copy` retries on demand, `POST /v1/reconcile` re-queues copies missing in atc-media.
Copies of sources in `MEDIA_COPY_EXCLUDE`, and of a tree found to hold the receiving atc-media's own
storage, are never attempted.

## Idempotency
A source runs one backup at a time (`409 BUSY`). Backup, verify, drill and restore honour
`Idempotency-Key` (core `Idempotency`, 24 h, per API key and caller): a repeat replays the first 2xx
answer instead of running again. Restores to a file never replace an existing file
without `overwrite`. Deletes of missing backups answer 404.

## Backup / restore
Of itself: its own `DB_PATH` holds only records; the backup files are the data. Of its sources: see
the README.

## Metrics
`backup_last_success_timestamp_seconds{source}`, `backup_last_ok{source}`, `backup_stored{source}`,
`backup_stored_bytes{source}`, `backup_last_drill_ok{source}`, `backup_media_copy_refused{source}`,
`backup_process_uptime_seconds`, `events_publish_*`, `audit_forward_*` (with `audit_forward_refused_status`). Scoped keys see only their sources.

## Logging / tracing

Request lines name the route (`req.url` is its pattern, with generated ids filled in), never the URL: no query string,
address, search term or token. Error texts lose credentials, path and query of URLs, e-mail addresses and quoted JSON
input (service-core `LogFields`).

Fastify request logs with request id and trace context, `authorization` redacted; database contents
never logged.

## Security model
Bearer keys with `read`/`admin` and optional source scopes on every route, list, stats and metrics.
Downloads, verifies, restores and deletes are admin only and audited. Source paths come only from
configuration; the API never takes a path. Restore targets are plain file names inside
`RESTORE_DIR`. Live restore needs `ALLOW_LIVE_RESTORE=true`, a `confirm` of the source id, an owner that
is not running (its `/health` does not answer and a `BEGIN IMMEDIATE` probe with `busy_timeout = 0`, rolled
back at once, finds no writer; `force` overrides) and takes a safety backup first. Encryption keys are
picked by the key id on each record; `POST /v1/rekey` (unscoped admin) re-encrypts crash-safely. Media
downloads only ever contact `MEDIA_URL`. An import trusts nothing on disk: names, folders, links, every
manifest field, size and SHA-256 are checked, and existing records are never changed. With `BACKUP_KEYS` manifests carry
an HMAC (key derived by HKDF from the active one) and only valid ones are registered; the rest need
`allowUnauthenticated`, stay marked `authenticated: false` and are never pulled by a standby. Without keys
authenticity cannot be established and every import is marked so.

## Scaling model
**B — single-node stateful.** One process per `DB_PATH` and per host whose files it reads.

## Known failure modes
- A WAL source written to constantly: the copy reads one snapshot and is not disturbed; the owner's WAL
  cannot be reset until the copy ends, so it grows for that time. A source with a rollback journal has no such
  snapshot: the copy restarts with every commit and ends at `BACKUP_TIMEOUT_MS`.
- The service's own database lost: backups go on into an empty one, old files stay; `POST /v1/import`
  registers them from their manifests, `POST /v1/reconcile` then adopts their copies.
- A tree that holds the storage of the receiving atc-media: its copies are refused (log, `ops.backup.failed`,
  `mediaCopy: self-containing`); add it to `MEDIA_COPY_EXCLUDE`.
- Disk full: the backup fails, its partial file is removed, earlier backups stay.
- A live restore while the owning service still runs: that service keeps its old file open and its
  writes go to the replaced file. The guard catches it through `/health` (`BACKUP_OWNER_URLS`) or a write
  in progress; an idle owner without `BACKUP_OWNER_URLS` is not detected. Stop it first.
- A key removed while backups still use it: those backups answer `400 KEY_UNKNOWN`; keep old keys until
  `POST /v1/rekey` reports no failures.
- atc-media losing a copy: found by `POST /v1/reconcile`, re-queued; orphans are reported and
  deleted only when named in `deleteOrphans`.
