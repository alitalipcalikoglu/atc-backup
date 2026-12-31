# Restore

Every restore checks the stored file against its recorded SHA-256 first; a mismatch restores nothing (`409 CHECKSUM_MISMATCH`).

## To a file (default)

```bash
bk -X POST $BACKUP/v1/backups/bk_m1x2y3z4a1b2c3d4e5f60718/restore -d '{"target":"auth-check.db"}'
```

```json
{ "backup": { "...": "..." }, "live": false, "target": "auth-check.db", "size": 241664, "sha256": "9f2c…", "safetyBackupId": null, "damagedCopy": null }
```

The file is written to `RESTORE_DIR/auth-check.db` (0600). Inspect it with `sqlite3`, or point a stopped service's `DB_PATH` at it. An existing file answers `409 TARGET_EXISTS` unless you pass `"overwrite": true`. `target` is a plain file name: no slashes, no leading dot.

## Replacing the live database

Off unless the operator sets `ALLOW_LIVE_RESTORE=true` (otherwise `403 LIVE_RESTORE_DISABLED`).

1. Stop the owning service (`pm2 stop atc-auth`).
2. Restore, naming the source again in `confirm`:

```bash
bk -X POST $BACKUP/v1/backups/bk_m1x2y3z4a1b2c3d4e5f60718/restore -d '{"live":true,"confirm":"atc-auth"}'
```

```json
{ "live": true, "target": "atc-auth", "safetyBackupId": "bk_m1x3a0b1c2d3e4f5a6b7c8d9", "...": "..." }
```

3. Start the service again (`pm2 start atc-auth`).

While the service still runs the restore is refused:

```json
{ "error": { "code": "OWNER_RUNNING", "message": "the owner of \"atc-auth\" is running (its /health answered 200); stop it first, or pass force", "details": { "detectedBy": "its /health answered 200" } } }
```

Two checks, in order: the owner's `/health` from `BACKUP_OWNER_URLS=atc-auth=https://auth.internal:3001` (any answer within 2 s counts as running), then a lock probe on the database file: `BEGIN IMMEDIATE` with `busy_timeout = 0`, rolled back at once, so the probe never keeps the lock and never waits. `"force": true` skips both, for an owner you know is stopped but whose `/health` is answered by something else (a load balancer).

What happens: a `pre-restore` safety backup of the current file is taken first (if that fails, nothing is restored, except for a damaged file, below), the backup is copied next to the live file, checked again, the old `-wal`/`-shm` files are removed and the copy is renamed over the live file in one step.

When the live file is damaged (`integrity check failed`, `database disk image is malformed`, `file is not a database`) no safety backup of it can be made. It is then copied byte for byte into `RESTORE_DIR`, with its `-wal` or `-journal` file, and the restore goes on:

```json
{ "live": true, "target": "atc-auth", "safetyBackupId": null, "damagedCopy": "atc-auth-damaged-20261231T101500Z-3f9a1c.db", "...": "..." }
```

`sqlite3 <copy> .recover` may still get rows out of it. Nothing deletes these copies: remove them when you are done. The failed safety backup stays in the list with its error, and raises `ops.backup.failed`.

Pitfalls:
- `confirm` must equal the backup's source id, and `target` cannot be combined with `live` (`400 INVALID_ARGUMENT`).
- Restoring while the service runs leaves it writing to the replaced file. Always stop it first; the guard catches a running owner only through its `/health` or a write in progress, so an idle owner without `BACKUP_OWNER_URLS` is not detected.
- To undo a live restore, restore the safety backup the same way.

## From the atc-media copy

When the local file is lost (disk failure, a deleted `BACKUP_DIR`), restore the copy in atc-media:

```bash
bk -X POST $BACKUP/v1/backups/bk_m1x2y3z4a1b2c3d4e5f60718/restore -d '{"target":"auth-from-media.db","from":"media"}'
```

```json
{ "live": false, "target": "auth-from-media.db", "from": "media", "size": 241664, "sha256": "9f2c…", "...": "..." }
```

The copy is streamed to a temporary file next to the backups, its size is capped at the recorded size while it arrives, and its SHA-256 must equal the record; then it is decrypted (when encrypted) and written out exactly like a local restore, live included. `404 COPY_NOT_FOUND` when the backup has no stored copy (`copy.status` is not `stored`), media is off, or atc-media no longer has the file; `409 CHECKSUM_MISMATCH` when the copy differs; `502 MEDIA_ERROR` when atc-media fails.
