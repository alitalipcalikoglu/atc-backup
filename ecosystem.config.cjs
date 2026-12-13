// PM2 process file for this service. CommonJS on purpose: PM2 loads config files with require().
//   pm2 start ecosystem.config.cjs
//   pm2 save && pm2 startup     # persist across reboots
// Environment comes from ./.env via Node's --env-file, so secrets never sit in this file.
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'atc-backup',
      cwd: __dirname,
      script: 'src/index.js',
      node_args: ['--disable-warning=ExperimentalWarning', `--env-file=${path.join(__dirname, '.env')}`],
      exec_mode: 'fork',
      instances: 1,             // one process per SQLite file
      autorestart: true,
      exp_backoff_restart_delay: 200,
      max_restarts: 20,
      max_memory_restart: '300M',
      wait_ready: true,         // process.send('ready') after listen()
      listen_timeout: 10000,
      // SIGTERM: the scheduler stops, the running backup, restore or re-encryption stops at its next step or chunk, the WAL
      // shipper stops, HTTP drains, publisher and audit drain, close. Restores from media, rekey and WAL shipping (v1.41)
      // are interruptible and share the MEDIA_TIMEOUT_MS term, so the budget below is unchanged.
      // Must exceed the service's own force-exit (Config.forceExitMs = 10 000 copy step + MEDIA_TIMEOUT_MS (0 without media)
      // + WEBHOOK_OUT_TIMEOUT_MS (5000 when events are off) + AUDIT_DRAIN_MS + 5000 margin = 10 000 + 120 000 + 5 000 + 5 000
      // + 5 000 = 145 000 ms with media on and the default .env, 25 000 without media); raise it when you raise those.
      kill_timeout: 150000,
      merge_logs: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
