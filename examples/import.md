# Registering backups after the service lost its database

`DB_PATH` holds only records; the backups are the files in `BACKUP_DIR`. Beside every file lies its manifest, `<file>.json`:

```json
{
  "version": 1, "id": "bk_m1x2y3z4a1b2c3d4e5f60718", "source": "atc-auth", "trigger": "schedule", "createdBy": "scheduler",
  "startedAt": "2026-10-14T06:00:00.000Z", "finishedAt": "2026-10-14T06:00:01.214Z",
  "file": "atc-auth-20261014T060000Z-e5f60718.db", "size": 241664, "sha256": "9f2c…", "pages": 59, "format": "sqlite", "encrypted": false, "keyId": null
}
```

It holds no key material and no path. It follows the file through retention, deletion and `POST /v1/rekey`; a backup recorded before manifests existed gets one at the next start.

## Scenario

The disk with `data/backup.db` is gone, `BACKUP_DIR` survived (or was copied back). Start the service with the same `BACKUP_SOURCES`, `BACKUP_TREES` and `BACKUP_KEYS`; it begins with an empty database and leaves the files alone. Then, with an admin key without a source scope:

```bash
bk -X POST $BACKUP/v1/import
```

```json
{ "files": 42, "registered": 1, "imported": 40, "importedIds": ["bk_…"], "skipped": 1,
  "skippedFiles": [{ "source": "atc-geo", "file": "atc-geo-20261001T000000Z-1a2b3c4d.db", "reason": "the file does not match the checksum in its manifest" }],
  "interrupted": false }
```

The backups are back under their old ids, with their trigger, times and key id: list, verify, drill, restore and retention treat them as before. Find their atc-media copies again without uploading anything twice:

```bash
bk -X POST $BACKUP/v1/reconcile     # "adopted": 40
```

## What is checked

Everything read from disk is untrusted. A file is registered only when it is a regular file (no link) named like a backup of the folder's source, its manifest is valid in every field and names the same id, source, start time, format and encryption as the file name, and the file has the recorded size and SHA-256. Existing records are never changed, and no file is moved or deleted, so the call can be repeated.

## Pitfalls

- Every file is hashed again; with many large backups the call takes minutes. Files are done one at a time in the backup queue, so scheduled backups run in between. A second call meanwhile answers `409 BUSY`.
- `verified` is `null` on an imported backup: the checksum matched, nobody opened the content. Run `POST /v1/backups/:id/verify`, or wait for the next drill.
- Only folders of configured sources are read. Add a renamed or removed source back first.
- Someone who can write to `BACKUP_DIR` can write a file and a matching manifest. Protect the folder (0700, as created), and use encryption: a forged file fails to decrypt.
- Id lists are cut at 100; the counts are complete.
