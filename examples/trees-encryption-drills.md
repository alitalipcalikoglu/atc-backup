# Trees, encryption and restore drills

## Backing up files and directories

`BACKUP_SOURCES` copies live databases. Everything else a service needs to be restored (media blobs, signing keys, configuration) is a **tree**:

```bash
BACKUP_TREES=media-files=../atc-media/data/files,auth-keys=../atc-auth/keys,audit-keys=../atc-audit/keys
BACKUP_TREE_EXCLUDE=media-files=tmp|uploads|trash   # atc-media's scratch directories
MEDIA_COPY_EXCLUDE=media-files   # when MEDIA_URL is that same atc-media
```

Each tree is packed into one `.tar.gz` by the system `tar` (no shell, fixed arguments), checked by reading it back, checksummed and then handled like any backup: retention, download, verify, media copy (not for a tree that holds the receiving atc-media itself, see [media-copies.md](media-copies.md#sources-that-are-not-copied)). `GET /v1/sources` shows `kind: "tree"`. A tree backup is a full archive each time; a very large directory takes time and space accordingly.

A tree in use changes while it is packed. A file that is written, cut short or deleted at that moment does not fail the backup: the archive holds all others, and is read back in full before it counts. Leave directories that only hold unfinished work out with `BACKUP_TREE_EXCLUDE`.

```bash
bk -X POST $BACKUP/v1/sources/auth-keys/backups
bk -X POST $BACKUP/v1/backups/bk_.../restore -d '{"target":"auth-keys-restored"}'   # a directory under RESTORE_DIR
```

A tree is never restored live: put the restored files in place yourself, with the owning service stopped. Backups of signing keys are as sensitive as the keys: enable encryption.

## Encryption at rest

```bash
BACKUP_KEYS=k1:$(openssl rand -hex 32)      # keep it OUTSIDE the backup volume
```

New backups are stored AES-256-GCM encrypted (`app-20261014T020000Z-ab12cd34.db.enc`, `"encrypted": true`). Verify, drill and restore decrypt on the fly; a wrong key or a changed byte fails at the authentication tag. Downloads and the media copy are the encrypted file. Outside the service:

```bash
BACKUP_KEYS=k1:... npm run decrypt -- app-....db.enc app.db
# several keys: every one is tried; BACKUP_KEY_ID=<the backup's keyId> picks one
```

The output appears under its name only once it is complete and authenticated. A wrong key leaves an existing output file alone; naming the backup itself as output is refused.

Pitfalls:
- The integrity check and the drill's row counts run in a child process, never on the service's event loop; shutdown kills it at once. One check is limited to `CHECK_TIMEOUT_MS` (10 min): a database whose check takes longer fails the backup, verify or drill with `the check took longer than … ms (CHECK_TIMEOUT_MS)`. Raise the limit for very large files.
- Without the key an encrypted backup is unreadable. The stack does not generate a key for you for that reason: store it in your secret manager first.
- Older, unencrypted backups stay as they are; a new key does not re-encrypt them, and a key rotation keeps old files on their old key until `POST /v1/rekey` (see [key-rotation.md](key-rotation.md)).
- The key protects files at rest and in their atc-media copies; someone with the key and the backup volume reads everything.

## Restore drills

A backup that has never been restored is a hope. `DRILL_INTERVAL_HOURS` (default 24) restores the newest backup of each source into a scratch directory under `RESTORE_DIR`, as a real restore would (decrypt, copy, open), reads it back and removes the scratch copy:

```bash
bk -X POST $BACKUP/v1/backups/bk_.../drill
```

```json
{ "ok": true, "detail": { "integrity": "ok", "tables": { "users": 1204, "sessions": 311 }, "ms": 84 }, "backup": { "drill": { "at": "2026-10-14T02:10:00.000Z", "ok": true, "detail": { "...": "..." } } } }
```

For a tree, `detail` holds `entries`. A failed drill records the error, publishes `ops.backup.failed` (stage `drill`) and shows in `GET /v1/stats` as `drillFailing`; `/metrics` has `backup_last_drill_ok{source}`. A drill proves the file opens and holds data; it does not start the owning service on it.
