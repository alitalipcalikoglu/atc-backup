import { Config } from './config.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { EventPublisher } from '@atc-web/atc-service-core/events';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Database } from './db.js';
import { BackupService } from './domain/backup-service.js';
import { WalShipper } from './domain/wal-shipper.js';
import { BackupApi } from './http/backup-api.js';
import { MediaClient } from './net/media-client.js';
import { BackupStore } from './store/backup-store.js';

/** Composition root: wires configuration, storage, domain and HTTP, runs the scheduler, owns the lifecycle. */
export class Application {
  /** @param {Config} config */
  constructor(config) {
    this.config = config;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.publisher = new EventPublisher({ source: 'atc-backup', target: config.webhookOut });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.store = new BackupStore(this.db);
    this.service = new BackupService({ config, store: this.store, media: config.media ? new MediaClient(config.media) : null, publisher: this.publisher });
    this.walShipper = config.walShip ? new WalShipper({ walShip: config.walShip, sources: config.sources, service: this.service }) : null;
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {NodeJS.Timeout|null} */
    this.timer = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /** Build from `process.env`; exits with a readable message on bad configuration. */
  static fromEnv() {
    try {
      return new Application(Config.fromEnv());
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config } = this;
    const app = await new BackupApi({ config, audit: this.audit, service: this.service, db: this.db, version: this.version, walShipper: this.walShipper }).build();
    this.app = app;
    this.service.logger = app.log;
    if (this.walShipper) this.walShipper.logger = app.log;
    await this.service.recover();
    await this.service.probeTrees();
    let ticking = false;
    const tick = () => {
      if (ticking) return;
      ticking = true;
      this.service.tick().finally(() => { ticking = false; });
    };
    const { shutdown } = Lifecycle.install({
      // Order and budget: core README "Shutdown order"; forceExitMs is derived in Config, kill_timeout in ecosystem.config.cjs exceeds it.
      forceExitMs: config.forceExitMs,
      log: app.log,
      steps: [
        () => { if (this.timer) clearInterval(this.timer); this.service.stopping.abort(); },
        () => this.app?.close(),
        () => this.walShipper?.stop(),
        () => this.service.idle(),
        () => this.publisher.close(config.publisherCloseMs),
        async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) app.log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); },
        () => this.audit.close(),
        () => this.db.close(),
      ],
    });
    this.shutdown = shutdown;
    this.audit.logger = app.log;
    this.publisher.logger = app.log;
    this.audit.start();
    await app.listen({ port: config.port, host: config.host });
    app.log.info({ tls: config.tls !== null, sources: config.sources.map((s) => s.id), intervalMin: config.schedule.intervalMin }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    if (process.send) process.send('ready'); // PM2 wait_ready
    // Scheduling starts after listen so a long first backup never delays readiness.
    this.timer = setInterval(tick, config.schedule.tickMs);
    this.timer.unref();
    setImmediate(tick);
    await this.walShipper?.start();
  }
}
