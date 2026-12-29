import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Finds out whether a tree source holds the storage of an atc-media instance. atc-media keeps every upload
 * under its content hash (`<data dir>/objects/ab/cd/<sha256>`), so a file this service uploaded and then
 * finds inside a tree proves that the tree is the storage behind `MEDIA_URL`: backups of that tree would
 * contain every earlier copy.
 */
export class MediaStorageProbe {
  /** Directory levels below the tree's root that are searched for a storage. */
  static MAX_DEPTH = 4;
  /** Directories looked at per search; a tree of keys or anchors has a handful. */
  static MAX_DIRS = 2_000;

  /**
   * Data directories of atc-media instances inside `path` (the path itself included). Links are not followed, as `tar` does not either.
   * @param {string} path @returns {Promise<string[]>}
   */
  static async storages(path) {
    /** @type {string[]} */ const found = [];
    let level = [path];
    let seen = 0;
    for (let depth = 0; depth <= MediaStorageProbe.MAX_DEPTH && level.length; depth++) {
      /** @type {string[]} */ const next = [];
      for (const dir of level) {
        if (++seen > MediaStorageProbe.MAX_DIRS) return found;
        const names = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
        if (['objects', 'variants', 'uploads', 'trash'].every((n) => names.includes(n))) found.push(dir);
        else next.push(...names.map((n) => join(dir, n)));
      }
      level = next;
    }
    return found;
  }

  /** True when one of the storages holds content with one of these hashes. @param {string[]} storages @param {string[]} hashes */
  static async holds(storages, hashes) {
    for (const dir of storages) {
      for (const sha of hashes) {
        if (await lstat(join(dir, 'objects', sha.slice(0, 2), sha.slice(2, 4), sha)).then((s) => s.isFile(), () => false)) return true;
      }
    }
    return false;
  }
}
