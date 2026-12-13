import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { BackupError } from '../domain/errors.js';

/** @typedef {import('../types.js').ApiKey} ApiKey */

/**
 * Bearer API keys with the platform roles and optional source scoping. `read` lists sources and backups;
 * `write` (and `readwrite`) also runs, verifies and drills backups; `admin` alone downloads, restores and
 * deletes them: those hand out or replace the data itself. The guard runs as `preValidation`, so a key
 * without the role gets 403 before the body is validated.
 */
export class ApiKeyAuth {
  static GRANTS = CoreApiKeyAuth.GRANTS;

  /** @param {ApiKey[]} apiKeys */
  constructor(apiKeys) {
    this.core = new CoreApiKeyAuth(apiKeys.map((k) => ({ ...k, scopes: k.sources })));
  }

  get hook() {
    return this.core.hook;
  }

  /** @param {'read'|'write'|'admin'} need */
  static require(need) {
    return CoreApiKeyAuth.require(need, {
      roleOf: (request) => /** @type {any} */ (request).apiKey?.role,
      makeError: (n) => new BackupError('FORBIDDEN', `this API key has no ${n} access`),
      grants: ApiKeyAuth.GRANTS,
    });
  }

  /** A key scoped to some sources may not touch others. @param {any} key @param {string} source */
  static assertSource(key, source) {
    CoreApiKeyAuth.assertScope(key, source, (name) => new BackupError('FORBIDDEN', `this API key has no access to source "${name}"`));
  }
}
