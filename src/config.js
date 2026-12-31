import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { resolve } from 'node:path';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustedProxies } from '@atc-web/atc-service-core/config';
import { WebhookOutClient } from '@atc-web/atc-service-core/events';

import { KeyRing } from './crypto/key-ring.js';
import { SqliteCheck } from './domain/sqlite-check.js';

/** @typedef {import('./types.js').ApiKey} ApiKey */
/** @typedef {import('./types.js').KeyRole} KeyRole */
/** @typedef {import('./types.js').Source} Source */

export { ConfigError };

/** Validated service configuration. Build with {@link Config.fromEnv}. */
export class Config {
  static MIN_SECRET_LENGTH = 32;
  static SOURCE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

  /** @param {import('./types.js').ConfigValues} v */
  constructor(v) {
    this.port = v.port;
    this.host = v.host;
    this.logLevel = v.logLevel;
    this.trustedProxies = v.trustedProxies;
    this.tls = v.tls;
    this.audit = v.audit;
    this.auditDrainMs = v.auditDrainMs;
    this.bodyLimit = v.bodyLimit;
    this.dbPath = v.dbPath;
    this.dbBackupDir = v.dbBackupDir;
    this.backupDir = v.backupDir;
    this.restoreDir = v.restoreDir;
    this.sources = Object.freeze(v.sources.map((s) => Object.freeze({ ...s })));
    this.apiKeys = v.apiKeys;
    this.rateLimitMax = v.rateLimitMax;
    this.media = v.media ? Object.freeze({ ...v.media, exclude: Object.freeze([...v.media.exclude]) }) : null;
    this.webhookOut = v.webhookOut;
    this.schedule = Object.freeze({ ...v.schedule });
    this.allowLiveRestore = v.allowLiveRestore;
    this.encryptionKeys = Object.freeze({ ...v.encryptionKeys });
    this.activeKeyId = v.activeKeyId;
    this.drillIntervalHours = v.drillIntervalHours;
    this.checkTimeoutMs = v.checkTimeoutMs;
    this.copyRetryMax = v.copyRetryMax;
    this.walShip = v.walShip ? Object.freeze({ ...v.walShip, sources: Object.freeze([...v.walShip.sources]) }) : null;
    Object.freeze(this);
  }

  /** Bound on one copy step of `PAGES_PER_STEP` pages: the backup or restore in progress stops between steps once `stopping` fires. */
  static COPY_STEP_MS = 10_000;
  /** Room for the close calls (server, database) after the drains. */
  static SHUTDOWN_MARGIN_MS = 5_000;
  /** How long the event publisher may keep delivering at shutdown when no webhook-out target sets its own timeout. */
  static PUBLISHER_CLOSE_MS = 5_000;

  /** 64 hex characters of the active encryption key, or null when backups are stored unencrypted. */
  get encryptionKey() { return this.activeKeyId === null ? null : this.encryptionKeys[this.activeKeyId] ?? null; }

  /** Bound on the event publisher's drain at shutdown: one delivery timeout. */
  get publisherCloseMs() { return this.webhookOut?.timeoutMs ?? Config.PUBLISHER_CLOSE_MS; }

  /**
   * Force-exit budget of a graceful shutdown: the copy step in progress, the media transfer in progress
   * (`MEDIA_TIMEOUT_MS`: an upload, a restore's download or a reconcile listing, aborted by `stopping`
   * but waited for up to its timeout), the event publisher's drain, the audit drain budget and a margin
   * for the close calls. Every long file operation (SQLite copy, encrypt, decrypt, hash, tar, restore
   * copy, re-encryption, WAL segment copy) stops at its next chunk once `stopping` fires, so none of them
   * adds to the budget. PM2's `kill_timeout` in `ecosystem.config.cjs` must exceed it with media on.
   */
  get forceExitMs() { return Config.COPY_STEP_MS + (this.media?.timeoutMs ?? 0) + this.publisherCloseMs + this.auditDrainMs + Config.SHUTDOWN_MARGIN_MS; }

  /** @param {NodeJS.ProcessEnv} [env] @returns {Config} */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);
    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');
    const dbPath = r.optional('DB_PATH') || './data/backup.db';
    /** @type {Source[]} */
    const sources = [...Config.#parseSources(r.optional('BACKUP_SOURCES'), 'sqlite', 'BACKUP_SOURCES')];
    for (const t of Config.#parseSources(r.optional('BACKUP_TREES'), 'tree', 'BACKUP_TREES')) {
      if (sources.some((s) => s.id === t.id)) throw new ConfigError(`BACKUP_TREES id "${t.id}" is also a BACKUP_SOURCES id`);
      if (sources.some((s) => s.path === t.path)) throw new ConfigError(`BACKUP_TREES path "${t.path}" is also a BACKUP_SOURCES path`);
      sources.push(t);
    }
    Config.#parseTreeExclude(r, sources);
    const backupDir = resolve(r.optional('BACKUP_DIR') || './data/backups');
    const restoreDir = resolve(r.optional('RESTORE_DIR') || './data/restores');
    for (const s of sources) {
      const name = s.kind === 'tree' ? 'BACKUP_TREES' : 'BACKUP_SOURCES';
      if (dbPath !== ':memory:' && s.path === resolve(dbPath)) throw new ConfigError(`${name} "${s.id}" is this service's own database`);
      if (s.path.startsWith(`${backupDir}/`) || s.path.startsWith(`${restoreDir}/`)) throw new ConfigError(`${name} "${s.id}" lies inside BACKUP_DIR or RESTORE_DIR`);
      if (s.kind === 'tree' && [backupDir, restoreDir].some((d) => d === s.path || d.startsWith(`${s.path}/`))) throw new ConfigError(`${name} "${s.id}" contains BACKUP_DIR or RESTORE_DIR`);
    }
    Config.#parseOwnerUrls(r, sources);
    const keys = Config.#parseKeys(r);
    return new Config({
      port: r.port('PORT', 3017),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustedProxies: parseTrustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      bodyLimit: r.integer('BODY_LIMIT', 16_384, { min: 1_024 }),
      dbPath,
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      backupDir,
      restoreDir,
      sources,
      apiKeys: Config.#parseApiKeys(r.required('BACKUP_API_KEYS'), sources),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      media: Config.#parseMedia(r, sources),
      webhookOut: WebhookOutClient.parseEnv(r),
      schedule: {
        intervalMin: r.integer('BACKUP_INTERVAL_MIN', 360, { min: 0, max: 525_600 }),
        retentionCount: r.integer('RETENTION_COUNT', 14, { min: 1, max: 10_000 }),
        retentionDays: r.integer('RETENTION_DAYS', 30, { min: 0, max: 36_500 }),
        tickMs: r.integer('TICK_MS', 60_000, { min: 1_000 }),
        pagesPerStep: r.integer('PAGES_PER_STEP', 100_000, { min: 1 }),
        timeoutMs: r.duration('BACKUP_TIMEOUT_MS', 3_600_000, { min: 1_000, max: 86_400_000 }),
      },
      allowLiveRestore: r.boolean('ALLOW_LIVE_RESTORE', false),
      encryptionKeys: keys.keys,
      activeKeyId: keys.activeId,
      drillIntervalHours: r.integer('DRILL_INTERVAL_HOURS', 24, { min: 0, max: 8_760 }),
      checkTimeoutMs: r.duration('CHECK_TIMEOUT_MS', SqliteCheck.TIMEOUT_MS, { min: 1_000, max: 86_400_000 }),
      copyRetryMax: r.integer('COPY_RETRY_MAX', 5, { min: 0, max: 50 }),
      walShip: Config.#parseWalShip(r, sources, backupDir, restoreDir),
    });
  }

  /**
   * `BACKUP_OWNER_URLS=id=url,...`: the base URL of the service that owns a database source. A live
   * restore asks its `/health` first and refuses while it answers. https only (http with ALLOW_INSECURE_URLS).
   * @param {EnvReader} r @param {Source[]} sources
   */
  static #parseOwnerUrls(r, sources) {
    for (const s of sources) s.ownerUrl = null;
    const raw = r.optional('BACKUP_OWNER_URLS');
    for (const entry of raw.split(',').map((x) => x.trim()).filter(Boolean)) {
      const at = entry.indexOf('=');
      const id = at > 0 ? entry.slice(0, at).trim() : '';
      const source = sources.find((s) => s.id === id);
      if (!source) throw new ConfigError(`BACKUP_OWNER_URLS entry "${entry}" needs id=url with a BACKUP_SOURCES id`);
      if (source.kind !== 'sqlite') throw new ConfigError(`BACKUP_OWNER_URLS "${id}" is a tree source; only database sources are restored live`);
      if (source.ownerUrl) throw new ConfigError(`BACKUP_OWNER_URLS id "${id}" is listed twice`);
      // The reader's URL rule (https only, no credentials) applied to one entry.
      source.ownerUrl = new EnvReader({ OWNER_URL: entry.slice(at + 1).trim(), ALLOW_INSECURE_URLS: r.optional('ALLOW_INSECURE_URLS') }).url('OWNER_URL', { required: true });
    }
  }

  /**
   * Encryption keys: `BACKUP_KEYS=id:hex,...`, with `BACKUP_ACTIVE_KEY` naming the key new backups use
   * (required when more than one key is listed). No keys means backups are stored unencrypted.
   * @param {EnvReader} r @returns {{ keys: Record<string, string>, activeId: string|null }}
   */
  static #parseKeys(r) {
    /** @type {Record<string, string>} */
    let keys;
    try { keys = KeyRing.parse(r.optional('BACKUP_KEYS')); } catch (err) { throw new ConfigError(/** @type {Error} */ (err).message); }
    const ids = Object.keys(keys);
    const active = r.optional('BACKUP_ACTIVE_KEY');
    if (active) {
      if (!ids.includes(active)) throw new ConfigError(`BACKUP_ACTIVE_KEY "${active}" is not a configured key id (${ids.join(', ') || 'no keys set'})`);
      return { keys, activeId: active };
    }
    if (ids.length > 1) throw new ConfigError('BACKUP_ACTIVE_KEY is required when more than one encryption key is configured');
    return { keys, activeId: ids[0] ?? null };
  }

  /**
   * WAL shipping for a standby: `WAL_SHIP_DIR` turns it on for every database source, or only for those
   * in `WAL_SHIP_SOURCES`.
   * @param {EnvReader} r @param {Source[]} sources @param {string} backupDir @param {string} restoreDir
   */
  static #parseWalShip(r, sources, backupDir, restoreDir) {
    const raw = r.optional('WAL_SHIP_DIR');
    const listed = r.optional('WAL_SHIP_SOURCES').split(',').map((x) => x.trim()).filter(Boolean);
    if (!raw) {
      if (listed.length) throw new ConfigError('WAL_SHIP_SOURCES needs WAL_SHIP_DIR');
      return null;
    }
    const dir = resolve(raw);
    for (const d of [backupDir, restoreDir]) {
      if (dir === d || dir.startsWith(`${d}/`) || d.startsWith(`${dir}/`)) throw new ConfigError('WAL_SHIP_DIR must lie outside BACKUP_DIR and RESTORE_DIR');
    }
    for (const id of listed) {
      const s = sources.find((x) => x.id === id);
      if (!s || s.kind !== 'sqlite') throw new ConfigError(`WAL_SHIP_SOURCES "${id}" is not a BACKUP_SOURCES id`);
    }
    const ids = listed.length ? [...new Set(listed)] : sources.filter((s) => s.kind === 'sqlite').map((s) => s.id);
    return {
      dir,
      sources: ids,
      intervalSec: r.integer('WAL_SHIP_INTERVAL_SEC', 300, { min: 5, max: 86_400 }),
      keep: r.integer('WAL_SHIP_KEEP', 288, { min: 1, max: 100_000 }),
    };
  }

  /**
   * `id=path,id=path`. Paths resolve against the working directory; ids and paths are unique.
   * @param {string} raw @param {'sqlite'|'tree'} kind @param {string} name @returns {Source[]}
   */
  static #parseSources(raw, kind, name) {
    /** @type {Source[]} */
    const out = [];
    for (const entry of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
      const at = entry.indexOf('=');
      const id = at > 0 ? entry.slice(0, at).trim() : '';
      const path = at > 0 ? entry.slice(at + 1).trim() : '';
      if (!Config.SOURCE_PATTERN.test(id)) throw new ConfigError(`${name} entry "${entry}" needs id=path with a lowercase id`);
      if (!path || path === ':memory:') throw new ConfigError(`${name} "${id}" needs a ${kind === 'tree' ? 'path' : 'file path'}`);
      const abs = resolve(path);
      if (out.some((s) => s.id === id)) throw new ConfigError(`${name} id "${id}" is listed twice`);
      if (out.some((s) => s.path === abs)) throw new ConfigError(`${name} path "${path}" is listed twice`);
      out.push({ id, path: abs, kind, exclude: [], ownerUrl: null });
    }
    return out;
  }

  /**
   * `BACKUP_TREE_EXCLUDE=id=name|name,...`: scratch directories (or files) directly under a tree's path that
   * its archive leaves out. Plain names only, so none of them means a pattern to `tar`.
   * @param {EnvReader} r @param {Source[]} sources
   */
  static #parseTreeExclude(r, sources) {
    for (const entry of r.optional('BACKUP_TREE_EXCLUDE').split(',').map((x) => x.trim()).filter(Boolean)) {
      const [, id, list] = /^([^=]+)=(.+)$/.exec(entry) ?? [];
      const source = sources.find((s) => s.id === id && s.kind === 'tree');
      if (!source) throw new ConfigError(`BACKUP_TREE_EXCLUDE entry "${entry}" needs id=name|name with a BACKUP_TREES id`);
      const names = list.split('|').map((x) => x.trim());
      for (const name of names) if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(name)) throw new ConfigError(`BACKUP_TREE_EXCLUDE "${id}": "${name}" is not a plain file or directory name`);
      source.exclude = Object.freeze([...new Set([...source.exclude, ...names])]);
    }
  }

  /**
   * Copies to atc-media. `MEDIA_COPY_EXCLUDE=id,...` names the sources whose backups stay local; an id
   * that is not configured is refused even with media off, so a renamed source cannot lose its exclusion.
   * @param {EnvReader} r @param {Source[]} sources
   */
  static #parseMedia(r, sources) {
    const exclude = [...new Set(r.optional('MEDIA_COPY_EXCLUDE').split(',').map((x) => x.trim()).filter(Boolean))];
    for (const id of exclude) if (!sources.some((s) => s.id === id)) throw new ConfigError(`MEDIA_COPY_EXCLUDE "${id}" is not a BACKUP_SOURCES or BACKUP_TREES id`);
    const url = r.url('MEDIA_URL'); // https only, http with ALLOW_INSECURE_URLS=true (a local install)
    const apiKey = r.optional('MEDIA_API_KEY');
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError('MEDIA_URL and MEDIA_API_KEY must be set together');
    return { url, apiKey, timeoutMs: r.integer('MEDIA_TIMEOUT_MS', 120_000, { min: 1_000 }), exclude };
  }

  /**
   * `id:secret[:role][:source+source]`. The platform roles (`read`, `write`, `readwrite` by default, `admin`);
   * sources default to all.
   * @param {string} raw @param {Source[]} sources @returns {ApiKey[]}
   */
  static #parseApiKeys(raw, sources) {
    return parseApiKeys(raw, 'BACKUP_API_KEYS', {
      roles: [...CoreApiKeyAuth.ROLES],
      scopePattern: Config.SOURCE_PATTERN,
      scopeValidate: (s) => sources.some((x) => x.id === s),
      scopeNoun: 'source',
      minSecretLength: Config.MIN_SECRET_LENGTH,
    }).map(({ id, secret, role, scopes }) => ({ id, secret, role: /** @type {KeyRole} */ (role), sources: scopes }));
  }
}
