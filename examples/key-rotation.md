# Key rotation and re-encryption

Backups record the id of the key they were encrypted with (`keyId` on the backup). The single `BACKUP_ENCRYPTION_KEY` is the key id `default`; every backup encrypted before key ids existed carries it.

## Rotating

1. Generate the new key: `openssl rand -hex 32`.
2. Keep the old key and add the new one, making it active:

```bash
BACKUP_ENCRYPTION_KEY=<old 64 hex>        # stays: key id "default"
BACKUP_KEYS=k2026:<new 64 hex>
BACKUP_ACTIVE_KEY=k2026
```

   (Or move the old key into the ring: `BACKUP_KEYS=default:<old>,k2026:<new>` without `BACKUP_ENCRYPTION_KEY`.)
3. Restart. New backups use `k2026`; old ones are still read with `default`.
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
- A crash during rekey leaves at most a second file of that backup; the next start removes whichever one the record does not name. The backup itself stays readable with its old key.
- `failed` entries keep their old key (a missing file, a checksum mismatch). Check them with `POST /v1/backups/:id/verify`.
- A warm standby reads snapshots by key id too: give it `BACKUP_KEYS` as well (see [standby.md](standby.md)).
