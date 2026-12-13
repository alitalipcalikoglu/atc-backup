/**
 * One `Range: bytes=` request header against a file of `size` bytes (RFC 9110 §14). Single ranges
 * only: `start-end`, `start-` and the suffix form `-n`. A header that is not a single byte range
 * (another unit, several ranges, a malformed value) is ignored and the whole file is served, as the
 * RFC allows; a well-formed range that starts past the end is unsatisfiable (`416`).
 */
export class ByteRange {
  static PATTERN = /^bytes=(\d{0,15})-(\d{0,15})$/;

  /**
   * @param {string|undefined} header @param {number} size
   * @returns {{ start: number, end: number }|'unsatisfiable'|null} null = serve the whole file
   */
  static parse(header, size) {
    if (!header) return null;
    const m = ByteRange.PATTERN.exec(header.trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    if (m[1] === '') {
      const suffix = Number(m[2]);
      if (suffix === 0) return 'unsatisfiable';
      return { start: Math.max(0, size - suffix), end: size - 1 };
    }
    const start = Number(m[1]);
    const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (m[2] !== '' && Number(m[2]) < start) return null; // last < first: invalid, ignored
    if (start >= size) return 'unsatisfiable';
    return { start, end };
  }
}
