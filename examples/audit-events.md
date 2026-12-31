# Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every write and every download is forwarded, with outcome `success`, or `denied` on 403:

| Action | Target | Meta |
|---|---|---|
| `atc-backup.backup.create` | backup | `source`, `status` (`ok` or `failed`) |
| `atc-backup.backup.download` | backup | `source` |
| `atc-backup.backup.verify` | backup | `checksumOk`, `integrity` |
| `atc-backup.backup.drill` | backup | `ok` |
| `atc-backup.backup.restore` | backup | `live`, `target`, `safetyBackupId`; `damagedCopy` when the live file was too damaged for one; `from: "media"` and `force: true` when set |
| `atc-backup.backup.delete` | backup | `source` |
| `atc-backup.backup.copy` | backup | `source`, `status` (the copy state after the attempt) |
| `atc-backup.copies.reconcile` | `copies` / `atc-media` | `requeued`, `adopted`, `orphans` (counts); `orphansDeleted` (file ids) when some were |
| `atc-backup.backups.import` | `backups` / `backup-dir` | `files`, `imported`, `unauthenticated`, `skipped` (counts), `interrupted` |
| `atc-backup.keys.rekey` | `key` / the active key id | `reencrypted`, `skipped`, `failed` (count), `interrupted` |

The actor is the API key id. Scheduled backups, retention deletes, copy retries by the worker and WAL shipping are not audited (no caller); they are visible in the backup list with `createdBy: "scheduler"`. Reads are not audited.
