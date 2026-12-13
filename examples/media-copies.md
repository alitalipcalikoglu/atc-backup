# Off-host copies in atc-media

```bash
MEDIA_URL=http://media.internal:3003
MEDIA_API_KEY=<a media key>
```

atc-media must accept the types: add `application/vnd.sqlite3` (databases), `application/gzip` (trees) and `application/vnd.atc-backup` (encrypted backups) to its `ALLOWED_TYPES`.

After every successful backup (and its retention run), the file is streamed to atc-media as a private file named like the backup. The backup records the result:

```json
{ "media": { "fileId": "f_01J…", "error": null } }
```

Each backup also carries the copy state:

```json
{ "copy": { "status": "stored", "attempts": 1, "lastError": null, "mediaId": "f_01J…", "nextAttemptAt": null } }
```

A failed upload does not fail the backup. The copy stays `pending` and the worker (every `TICK_MS`) tries again after 60 s, 120 s, 240 s … up to 1 h between tries, until `COPY_RETRY_MAX` (5) retries have failed; then it is `failed` and `ops.backup.failed` (stage `copy`) is published:

```json
{ "status": "ok", "copy": { "status": "pending", "attempts": 1, "lastError": "atc-media responded 503", "mediaId": null, "nextAttemptAt": "2026-10-14T11:01:00.000Z" } }
```

Retry one now, with a fresh retry budget (admin):

```bash
bk -X POST $BACKUP/v1/backups/bk_m1x2y3z4a1b2c3d4e5f60718/copy
```

The answer is the backup with its new `copy` state; a copy that is already `stored` answers `409 INVALID_STATE`.

## Reconcile

```bash
bk -X POST $BACKUP/v1/reconcile
```

```json
{ "checked": 42, "mediaFiles": 43, "stored": 40, "requeued": 2, "requeuedIds": ["bk_…", "bk_…"], "orphans": 1, "orphanFiles": [{ "id": "f_01J…", "name": "atc-auth-20261001T000000Z-1a2b3c4d.db", "size": 241664 }] }
```

Every file of the service's media key is listed and compared with the records: a `stored` copy atc-media no longer has (or has with another size) and a `failed` copy are queued again (the worker uploads them); a file no record names is an orphan, reported and never deleted. Remove orphans in atc-media yourself once you know where they came from (a copy replaced by `POST /v1/rekey` whose new upload failed, for example). Reconcile needs an admin key without a source scope.

When retention or a delete removes a backup, its atc-media file is deleted too (best effort; a failure is logged).

Pitfalls:
- Give atc-backup its own media key: reconcile counts every file of that key as a copy or an orphan.
- A copy cut off by shutdown is not counted as an attempt; it stays due.
- Restoring from the copy: see [restore.md](restore.md#from-the-atc-media-copy).
- `/ready` says `"media": "enabled"` only when both variables are set.
