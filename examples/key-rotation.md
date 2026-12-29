# Key rotation and re-encryption

Backups record the id of the key they were encrypted with (`keyId` on the backup). Keys live in one place, `BACKUP_KEYS=id:hex,…`.

## Rotating

1. Generate the new key: `openssl rand -hex 32`.
2. Keep the old key and add the new one, making it active:

```bash
BACKUP_KEYS=k2025:<old 64 hex>,k2026:<new 64 hex>
BACKUP_ACTIVE_KEY=k2026
```

3. Restart. New backups use `k2026`; old ones are still read with `k2025`.
4. Re-encrypt the old ones (admin key without a source scope):

```bash
bk -X POST $BACKUP/v1/rekey
```

```json
{ "keyId": "k2026", "reencrypted": 14, "skipped": 3, "failed": [], "interrupted": false }
```

`skipped` counts plain backups and those already on the active key. Each backup is re-encrypted on its own, between other backups and restores: decrypted with its key, encrypted with the active key into a new file `….db.k-k2026.enc`, read back with the new key and compared with the plaintext hash, renamed into place; then the record points at it and only then the old file is removed. With media on, a new copy is uploaded and the old copy (encrypted with the old key) is deleted once the new one is stored.
5. When `failed` is empty and `interrupted` is false, remove the old key and restart.

## Errors

- `400 KEY_UNKNOWN`: some backups name a key id that is not configured; nothing is changed. The message lists the ids (`details.keyIds`). Restores and verifies of such a backup answer the same; a drill records it as a failed drill.
- `409 INVALID_STATE`: no key is active.
- `409 BUSY`: a re-encryption is already running.

Pitfalls:
- Keep every old key until rekey reports no failures: a backup whose key is gone cannot be opened by anyone.
- The atc-media copy written with the old key is replaced, or just deleted when the source is not copied any more. One that stays (atc-media down, the new copy not stored yet) puts the backup in `failed` although its local file is re-encrypted; delete it with `POST /v1/reconcile` and `deleteOrphans`.
- Unencrypted backups keep their file, but their manifest is signed with the active key. Start the service once with only the new key while its database is intact: it signs those manifests again.
- A crash during rekey leaves at most a second file of that backup; the next start removes whichever one the record does not name. The backup itself stays readable with its old key.
- Any other `failed` entry keeps its old key (a missing file, a checksum mismatch). Check them with `POST /v1/backups/:id/verify`.
- A warm standby reads snapshots by key id too: give it `BACKUP_KEYS` as well (see [standby.md](standby.md)).
