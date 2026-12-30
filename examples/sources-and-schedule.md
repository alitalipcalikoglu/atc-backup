# Sources and schedule

Sources are the live SQLite files this service may read. They come from configuration only; no API call can add a path.

```bash
BACKUP_SOURCES=atc-auth=../atc-auth/data/auth.db,atc-content=../atc-content/data/content.db
BACKUP_INTERVAL_MIN=360   # every 6 hours; 0 = no scheduled backups; copy retries and restore drills go on
```

Relative paths resolve against this service's working directory. Each id must be unique and lowercase; usually it is the owning service id.

```bash
bk $BACKUP/v1/sources
```

```json
{ "items": [
  { "id": "atc-auth", "file": "auth.db", "exists": true, "size": 245760, "running": false,
    "lastBackup": { "id": "bk_m1x2y3z4a1b2c3d4e5f60718", "status": "ok", "trigger": "schedule", "size": 241664, "...": "..." },
    "lastOkAt": "2026-10-14T06:00:00.000Z", "backups": 9, "bytes": 2174976, "nextDueAt": "2026-10-14T12:00:00.000Z", "mediaCopy": "on" }
] }
```

What to expect:
- The scheduler looks for due sources every `TICK_MS` (60 s) and once right after start, so a source never backed up is backed up at once.
- `nextDueAt` is one interval after the start of the newest attempt. When that attempt failed, it is 5 min after it ended, then 10, 20 … up to the interval, until one succeeds.
- A backup that takes longer than `BACKUP_TIMEOUT_MS` (1 h) fails with `the backup took longer than … ms (BACKUP_TIMEOUT_MS)`; the others go on. Raise it for very large trees.
- `mediaCopy` says whether the source's backups are copied to atc-media: `off`, `on`, `excluded` or `self-containing` (see [media-copies.md](media-copies.md#sources-that-are-not-copied)).
- `file` is only the base name. Full paths are never returned.

Pitfalls:
- A missing source file is not a configuration error: the service starts and each attempt fails with `does not exist`, visible in `/v1/stats` as `failing`.
- Listing this service's own `DB_PATH`, or a file inside `BACKUP_DIR`/`RESTORE_DIR`, is refused at start.
