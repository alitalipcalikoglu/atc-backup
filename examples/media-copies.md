# Copies in atc-media

A copy is off this host only when that atc-media runs (or stores its files) on another one. An atc-media on the same host is a second copy against a deleted or damaged file, not against losing the disk or the host.

```bash
MEDIA_URL=http://media.internal:3003
MEDIA_API_KEY=<a media key>
```

atc-media must accept the types: add `application/vnd.sqlite3` (databases), `application/gzip` (trees) and `application/vnd.atc-backup` (encrypted backups) to its `ALLOWED_TYPES`.

After every successful backup (and its retention run), the file is streamed to atc-media as a private file named like the backup, except for the ending: atc-media names a file after its content, so `.db` is listed there as `.sqlite` and `.enc` as `.atcbk`. The backup records the result:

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
{ "checked": 42, "mediaFiles": 43, "stored": 40, "requeued": 2, "requeuedIds": ["bk_…", "bk_…"], "orphans": 1, "orphanFiles": [{ "id": "f_01J…", "name": "atc-auth-20261001T000000Z-1a2b3c4d.sqlite", "size": 241664 }] }
```

Every file of the service's media key is listed and compared with the records. A backup without a stored copy adopts a file with its name, size and SHA-256 that no record names (`adopted`); otherwise a `stored` copy atc-media no longer has (or has with another size) and a `failed` copy are queued again (the worker uploads them). A file no record names is an orphan. Reconcile needs an admin key without a source scope.

### Deleting orphans

When retention or a delete removes a backup, its atc-media file is deleted too, best effort: with atc-media down the copy stays behind and shows up as an orphan. Reconcile deletes the ones you name, up to 100 per call:

```bash
bk -X POST $BACKUP/v1/reconcile -d '{"deleteOrphans":["fil_…","fil_…"]}'
```

```json
{ "...": "...", "orphans": 0, "orphanFiles": [], "orphansDeleted": ["fil_…"], "orphansKept": [{ "id": "fil_…", "reason": "its backup lies unregistered in BACKUP_DIR; run POST /v1/import first" }] }
```

A file is kept, with the reason, when it is not named like a backup, a record names it by then, or its backup lies in `BACKUP_DIR` without a record. After losing the service's database every copy looks like an orphan: [import](import.md) first, then reconcile.

## Sources that are not copied

```bash
MEDIA_COPY_EXCLUDE=atc-media-files        # comma-separated source ids
```

Their backups stay in `BACKUP_DIR` only (`copy: null`, `"mediaCopy": "excluded"` in `GET /v1/sources`). This is needed for a tree that holds the storage of the atc-media the copies go to: every copy would lie inside the tree, so each archive would contain all earlier ones and double in size.

Forgetting it does not bring that back. atc-media stores files under their SHA-256, so the service looks for its own uploads inside each tree, at start and at every copy. When it finds one, it refuses the copy (the very first is deleted again) and says so until the source is excluded: `"mediaCopy": "self-containing"`, the reason in the backup's `media.error`, `mediaCopyRefused` in `/v1/stats`, `backup_media_copy_refused{source}` 1, an `ops.backup.failed` event (stage `upload`) per backup and an error in the log. The local backups go on. Copies stored earlier go with their backups' retention.

To protect the media files against losing the host, copy `BACKUP_DIR` elsewhere or send the copies to an atc-media on another host.

Pitfalls:
- Give atc-backup its own media key: reconcile counts every file of that key as a copy or an orphan.
- A copy cut off by shutdown is not counted as an attempt; it stays due.
- Restoring from the copy: see [restore.md](restore.md#from-the-atc-media-copy).
- `/ready` says `"media": "enabled"` only when both variables are set.
