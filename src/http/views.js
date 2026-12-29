/** Response shapes. */
export class Views {
  /** @param {number|null|undefined} t */
  static iso(t) {
    return t === null || t === undefined ? null : new Date(Number(t)).toISOString();
  }

  /** @param {import('../types.js').BackupRow} b */
  static backup(b) {
    return {
      id: b.id, source: b.source, status: b.status, trigger: b.trigger, format: b.format, encrypted: b.encrypted === 1, authenticated: b.authenticated === 1, file: b.file, size: b.size === null ? null : Number(b.size), sha256: b.sha256, pages: b.pages === null ? null : Number(b.pages),
      error: b.error, createdBy: b.created_by, startedAt: Views.iso(b.started_at), finishedAt: Views.iso(b.finished_at),
      durationMs: b.finished_at === null ? null : Number(b.finished_at) - Number(b.started_at),
      verifiedAt: Views.iso(b.verified_at), verified: b.verify_ok === null ? null : b.verify_ok === 1,
      drill: b.drill_at === null ? null : { at: Views.iso(b.drill_at), ok: b.drill_ok === 1, detail: JSON.parse(b.drill_detail ?? 'null') },
      media: b.media_id || b.media_error ? { fileId: b.media_id, error: b.media_error } : null,
      copy: b.copy_status ? { status: b.copy_status, attempts: Number(b.copy_attempts), lastError: b.media_error, mediaId: b.media_id, nextAttemptAt: b.copy_status === 'pending' ? Views.iso(b.copy_next_at) : null } : null,
      keyId: b.encrypted === 1 ? b.key_id : null,
    };
  }

  /** @param {import('../domain/wal-shipper.js').WalSegment} w */
  static walSegment(w) {
    return { seq: w.seq, file: w.file, size: w.size, frames: w.frames, pageSize: w.pageSize, checkpointSeq: w.checkpointSeq, salt1: w.salt1, salt2: w.salt2, sha256: w.sha256, shippedAt: Views.iso(w.shippedAt) };
  }

  /** @param {Awaited<ReturnType<import('../domain/backup-service.js').BackupService['sources']>>[number]} s */
  static source(s) {
    return { id: s.id, kind: s.kind, file: s.file, exists: s.exists, size: s.size, running: s.running, lastBackup: s.last ? Views.backup(s.last) : null, lastOkAt: Views.iso(s.lastOkAt), backups: s.okCount, bytes: s.bytes, lastDrill: s.lastDrill ? { at: Views.iso(s.lastDrill.at), ok: s.lastDrill.ok } : null, nextDueAt: Views.iso(s.nextDueAt), mediaCopy: s.mediaCopy };
  }
}
