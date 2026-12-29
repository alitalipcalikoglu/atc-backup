# Registering backups after the service lost its database

`DB_PATH` holds only records; the backups are the files in `BACKUP_DIR`. Beside every file lies its manifest, `<file>.json`:

```json
{
  "version": 1, "id": "bk_m1x2y3z4a1b2c3d4e5f60718", "source": "atc-auth", "trigger": "schedule", "createdBy": "scheduler",
  "startedAt": "2026-10-14T06:00:00.000Z", "finishedAt": "2026-10-14T06:00:01.214Z",
  "file": "atc-auth-20261014T060000Z-e5f60718.db", "size": 241664, "sha256": "9f2c…", "pages": 59, "format": "sqlite", "encrypted": false, "keyId": null,
  "macKeyId": "k1", "mac": "5d1e…"
}
```

It holds no key material and no path. It follows the file through retention, deletion and `POST /v1/rekey`; a backup recorded before manifests existed gets one at the next start.

`mac` is there when `BACKUP_KEYS` is set: an HMAC-SHA256 over every other field, with a key derived from the active one. At a start, manifests without a valid signature are signed again from the service's own records.

## Scenario

The disk with `data/backup.db` is gone, `BACKUP_DIR` survived (or was copied back). Start the service with the same `BACKUP_SOURCES`, `BACKUP_TREES` and `BACKUP_KEYS`; it begins with an empty database and leaves the files alone. Then, with an admin key without a source scope:

```bash
bk -X POST $BACKUP/v1/import
```

```json
{ "files": 42, "registered": 1, "imported": 40, "importedIds": ["bk_…"], "unauthenticated": 0, "skipped": 1,
  "skippedFiles": [{ "source": "atc-geo", "file": "atc-geo-20261001T000000Z-1a2b3c4d.db", "reason": "the file does not match the checksum in its manifest" }],
  "interrupted": false }
```

The backups are back under their old ids, with their trigger, times and key id: list, verify, drill, restore and retention treat them as before. Find their atc-media copies again without uploading anything twice:

```bash
bk -X POST $BACKUP/v1/reconcile     # "adopted": 40
```

## What is checked

Everything read from disk is untrusted. A file is registered only when it is a regular file (no link) named like a backup of the folder's source, its manifest is valid in every field and names the same id, source, start time, format and encryption as the file name, and the file has the recorded size and SHA-256. An encrypted file is also opened with its key. Existing records are never changed, and no file is moved or deleted, so the call can be repeated.

## Who wrote the file?

Checks that agree with each other do not prove origin: whoever can write to `BACKUP_DIR` can write a file and a manifest that match. The signature does.

| Service | Manifest | Result |
|---|---|---|
| with `BACKUP_KEYS` | valid signature | registered, `authenticated: true` |
| with `BACKUP_KEYS` | signature that does not hold | always refused |
| any | signed or encrypted with a key that is not configured | refused; add the key to `BACKUP_KEYS` |
| with `BACKUP_KEYS` | no signature | refused |
| without keys | no signature | registered, `authenticated: false` |

To take the refused files without a usable signature anyway (backups made before the keys were set, on a host you trust):

```bash
bk -X POST $BACKUP/v1/import -d '{"allowUnauthenticated":true}'
```

They are registered with `authenticated: false`. That mark never goes away: `GET /v1/backups?authenticated=false` lists them, a standby does not pull them, and re-encryption or a restart does not sign them. Check such a backup before you restore it. Without `BACKUP_KEYS` no authenticity is possible; set a key.

## Pitfalls

- Every file is hashed again; with many large backups the call takes minutes. Files are done one at a time in the backup queue, so scheduled backups run in between. A second call meanwhile answers `409 BUSY`.
- After an import without keys a standby waits for the next backup the service makes itself; take one right away.
- `verified` is `null` on an imported backup: the checksum matched, the content was not checked. Run `POST /v1/backups/:id/verify`, or wait for the next drill.
- Only folders of configured sources are read. Add a renamed or removed source back first.
- Keep `BACKUP_KEYS` apart from `BACKUP_DIR`: whoever has both can sign.
- Id lists are cut at 100; the counts are complete.
