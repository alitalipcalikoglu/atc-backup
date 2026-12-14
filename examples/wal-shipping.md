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
- Nothing replays segments. To roll a snapshot forward by hand, with the service stopped: restore the newest snapshot (`npm run standby`) and keep a copy of it; then take the segments shipped after the snapshot's `finishedAt` and, generation by generation in `checkpointSeq` order, place the **newest segment of each generation** as `<db>-wal` and open the database once (`sqlite3 <db> 'PRAGMA wal_checkpoint(TRUNCATE)'`); finally run `PRAGMA integrity_check`. Every generation counts: SQLite applies whatever frames it finds and cannot tell that a segment does not follow the file, so skipping a generation (applying only the newest segment when the WAL was reset after the snapshot) leaves a damaged database (`database disk image is malformed`), not an unchanged one. `checkpointSeq` grows by one per WAL reset: a gap between two shipped segments means a generation was never shipped, and nothing past the gap can be applied. If the check is not `ok`, go back to the copy of the snapshot.
- A rolled-forward copy is best effort. A generation's newest segment misses its last frames when the WAL was reset before the next round copied it (the owner's own automatic checkpoint, or a write landing between a round's checkpoint and its copy); the manifest cannot show that loss. Writes after the newest segment are always lost (the RPO is at most `WAL_SHIP_INTERVAL_SEC`, when nothing else reset the WAL). Check the copy (`PRAGMA integrity_check`, and the application's own newest records) before promoting it.
- Drill (v1.44, one host, `atc-shortlink`, `WAL_SHIP_INTERVAL_SEC=5`): snapshot, then 40 + 40 + 40 rows each in its own round, then 25 rows and the owner stopped. Every round started a new generation (`checkpointSeq` 4, 5, 6). Snapshot + segments of generations 4, 5, 6 in order: `integrity_check` ok, all 120 shipped rows present; the 25 rows written after the last round (3.5 s earlier) were missing. Snapshot + only the newest segment: `database disk image is malformed`. Pull and roll-forward of the 380 KB database took 0.4 s.
- The owner's checkpoints decide how much history a segment holds; a busy database with frequent automatic checkpoints resets its WAL often.
- Only database sources in WAL mode can be shipped; trees cannot.
