# WAL shipping for a standby

Limited WAL shipping: copies of each database's write-ahead log between two backups, for a standby that wants more than the newest snapshot. It is not point-in-time recovery.

```bash
WAL_SHIP_DIR=/srv/wal-ship          # outside BACKUP_DIR and RESTORE_DIR; mount it on the standby or sync it
WAL_SHIP_SOURCES=atc-auth           # empty = every database source
WAL_SHIP_INTERVAL_SEC=300
WAL_SHIP_KEEP=288                   # 24 h at 5 min
```

Every interval, for each shipped source: `PRAGMA wal_checkpoint(PASSIVE)` (never waits for, nor blocks, the owner), then the `-wal` file is copied, cut at its last whole frame, into `WAL_SHIP_DIR/atc-auth/000000000042.wal` (0600, folders 0700), and `manifest.json` beside it lists every kept segment. A WAL unchanged since the newest segment ships nothing. Rounds run between backups and restores, never during them.

```bash
bk $BACKUP/v1/sources/atc-auth/wal?limit=2
```

```json
{
  "items": [
    { "seq": 42, "file": "000000000042.wal", "size": 4120032, "frames": 1000, "pageSize": 4096, "checkpointSeq": 7, "salt1": 2904410731, "salt2": 1520093122, "sha256": "4b1d…", "shippedAt": "2026-12-14T10:05:00.000Z" },
    { "seq": 41, "file": "000000000041.wal", "...": "..." }
  ],
  "nextCursor": "eyJzZXEiOjQxfQ",
  "lastShippedAt": "2026-12-14T10:05:00.000Z",
  "lastCheckedAt": "2026-12-14T10:05:00.000Z",
  "lastError": null
}
```

`lastError` says why the last round failed for the source (a missing file, a database not in WAL mode); it clears on the next good round. A source without shipping answers `409 INVALID_STATE`; a bad `cursor` `400 INVALID_CURSOR`.

## What a segment is

A byte copy of the live WAL: the header and the frames written since the WAL was last reset. `checkpointSeq` and the salts name the WAL generation; segments of the same generation grow, a new generation starts over. Frames are valid up to the first one whose checksum fails (SQLite's own rule), so a segment copied while the owner writes is still usable up to that frame.

Pitfalls:
- Nothing replays segments: restore the newest snapshot (`npm run standby`), then, with the service stopped, place the newest segment of the matching generation as `<db>-wal` and open the database once; SQLite applies the valid frames. Getting the generation wrong loses nothing but applies nothing.
- The owner's checkpoints decide how much history a segment holds; a busy database with frequent automatic checkpoints resets its WAL often.
- Only database sources in WAL mode can be shipped; trees cannot.
