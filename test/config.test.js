import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { testEnv } from './helpers.js';

test('Config: defaults, sources, roles and source scopes', () => {
  const c = Config.fromEnv(testEnv('/w', { PORT: '' }));
  assert.equal(c.port, 3017);
  assert.deepEqual(c.sources.map((s) => [s.id, s.path]), [['app', '/w/app.db'], ['logs', '/w/logs.db'], ['gone', '/w/missing.db']]);
  assert.deepEqual(c.apiKeys.map((k) => [k.id, k.role, k.sources]), [['console', 'admin', null], ['dash', 'read', null], ['ops', 'admin', ['app']]]);
  assert.deepEqual([c.schedule.intervalMin, c.schedule.retentionCount, c.schedule.retentionDays, c.allowLiveRestore, c.media], [360, 14, 30, false, null]);
  assert.equal(c.schedule.timeoutMs, 3_600_000);
  assert.deepEqual(Config.fromEnv(testEnv('/w', { MEDIA_URL: 'http://media', MEDIA_API_KEY: 'k', MEDIA_COPY_EXCLUDE: 'logs, app,logs' })).media?.exclude, ['logs', 'app']);
  const rel = Config.fromEnv(testEnv('/w', { BACKUP_SOURCES: 'atc-auth=../atc-auth/data/auth.db', BACKUP_API_KEYS: `a:${'a'.repeat(40)}:admin` }));
  assert.equal(rel.sources[0].path, resolve('../atc-auth/data/auth.db'));
  assert.equal(Config.fromEnv(testEnv('/w', { BACKUP_SOURCES: '', BACKUP_API_KEYS: `a:${'a'.repeat(40)}:read` })).sources.length, 0);
});

test('Config: rejects bad input', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv('/w', o)), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ BACKUP_API_KEYS: '' }, /BACKUP_API_KEYS is required/);
  bad({ BACKUP_API_KEYS: `a:${'a'.repeat(40)}:owner` }, /must be one of/);
  assert.equal(Config.fromEnv(testEnv('/tmp/x', { BACKUP_API_KEYS: `a:${'a'.repeat(40)}` })).apiKeys[0].role, 'readwrite', 'the platform default role');
  bad({ PORT: '0', ALLOW_EPHEMERAL_PORT: '' }, /ALLOW_EPHEMERAL_PORT/);
  bad({ MEDIA_URL: 'http://media', MEDIA_API_KEY: 'k'.repeat(40), ALLOW_INSECURE_URLS: '' }, /ALLOW_INSECURE_URLS/);
  bad({ BACKUP_API_KEYS: `a:${'a'.repeat(40)}:admin:nope` }, /unknown source "nope"/);
  bad({ BACKUP_SOURCES: 'App=/x.db' }, /lowercase id/);
  bad({ BACKUP_SOURCES: 'a=/x.db,b=/x.db' }, /listed twice/);
  bad({ BACKUP_SOURCES: 'a=/x.db,a=/y.db' }, /listed twice/);
  bad({ BACKUP_SOURCES: 'a=:memory:' }, /needs a file path/);
  bad({ BACKUP_SOURCES: 'a=/w/backups/x.db' }, /inside BACKUP_DIR/);
  bad({ DB_PATH: '/w/app.db' }, /own database/);
  bad({ MEDIA_URL: 'http://media' }, /must be set together/);
  bad({ TLS_KEY_PATH: '/k.pem' }, /must be set together/);
  bad({ BACKUP_TREES: 'files=/f', BACKUP_TREE_EXCLUDE: 'app=tmp' }, /BACKUP_TREE_EXCLUDE entry "app=tmp"/);
  for (const name of ['../x', '*', '.', 'a/b', '']) bad({ BACKUP_TREES: 'files=/f', BACKUP_TREE_EXCLUDE: `files=tmp|${name}` }, /not a plain file or directory name/);
  bad({ MEDIA_COPY_EXCLUDE: 'nope' }, /MEDIA_COPY_EXCLUDE "nope" is not a BACKUP_SOURCES or BACKUP_TREES id/);
  bad({ BACKUP_TIMEOUT_MS: '10' }, /BACKUP_TIMEOUT_MS/);
});

test('Config: WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY come together', () => {
  assert.equal(Config.fromEnv(testEnv('/tmp/x')).webhookOut, null);
  assert.equal(Config.fromEnv(testEnv('/tmp/x', { WEBHOOK_OUT_URL: 'http://h:3009/', WEBHOOK_OUT_API_KEY: 'k' })).webhookOut?.url, 'http://h:3009');
  assert.throws(() => Config.fromEnv(testEnv('/tmp/x', { WEBHOOK_OUT_URL: 'http://h' })), ConfigError);
});

test('Config: BACKUP_TREES, the encryption key and the drill interval', () => {
  const keys = { BACKUP_API_KEYS: `a:${'a'.repeat(40)}:admin` };
  const c = Config.fromEnv(testEnv('/w', { ...keys, BACKUP_SOURCES: 'a=/w/a.db', BACKUP_TREES: 'media=/data/media/objects', BACKUP_KEYS: `default:${'AB'.repeat(32)}`, DRILL_INTERVAL_HOURS: '12' }));
  assert.deepEqual(c.sources.map((s) => [s.id, s.kind]), [['a', 'sqlite'], ['media', 'tree']]);
  assert.deepEqual([c.encryptionKey, c.drillIntervalHours], ['ab'.repeat(32), 12]);
  const plain = Config.fromEnv(testEnv('/w', keys));
  assert.deepEqual([plain.encryptionKey, plain.drillIntervalHours], [null, 24]);
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => Config.fromEnv(testEnv('/w', { ...keys, ...o })), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ BACKUP_KEYS: 'default:short' }, /64 hex/);
  bad({ BACKUP_KEYS: 'default:' }, /64 hex/);
  bad({ BACKUP_SOURCES: 'a=/w/a.db', BACKUP_TREES: 'a=/w/dir' }, /also a BACKUP_SOURCES id/);
  bad({ BACKUP_SOURCES: 'a=/w/a.db', BACKUP_TREES: 'b=/w/a.db' }, /also a BACKUP_SOURCES path/);
  bad({ BACKUP_TREES: 'b=/w' }, /contains BACKUP_DIR or RESTORE_DIR/);
  bad({ BACKUP_TREES: 'b=/w/backups/x' }, /inside BACKUP_DIR/);
});

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv('/w', o));
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});
