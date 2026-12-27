import { createApp } from './app.js';
import { configureServiceScopes } from './oidc/serviceScopes.js';
import { loadClients, loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { ensureDefaultGroups } from './accounts.js';
import { ensureSigningKey } from './oidc/keys.js';
import { syncFromFile } from './clients/store.js';
import { removeUnreachableUnchosenOauthSettings } from './mcp/adminGrants.js';
import { createMailerFromConfig } from './mail.js';
import { startCleanupScheduler } from './jobs/scheduler.js';
import { startSubjectDeliveryScheduler } from './subjects/delivery.js';
import { errorFields, logger } from './logger.js';

const SHUTDOWN_GRACE_MS = 10_000;

const config = loadConfig();
configureServiceScopes(config.serviceScopes);
const pool = createPool(config.databaseUrl);
await migrate(pool);
await ensureDefaultGroups(pool, config.defaultGroups);
await ensureSigningKey(pool, config.keyEncryptionSecret);
await syncFromFile(pool, loadClients(config.clientsFile), config.keyEncryptionSecret, logger);
try {
  const removed = await removeUnreachableUnchosenOauthSettings(pool, config.mcp);
  if (removed > 0) logger.info({ removed }, 'removed never-chosen MCP identity settings');
} catch (err) {
  logger.error({ err: errorFields(err) }, 'could not clean up MCP identity settings');
}

const mailer = createMailerFromConfig(config, logger);
const { app, holder, metrics } = await createApp({
  config,
  pool,
  mailer,
});
holder.start();
const cleanup = startCleanupScheduler({
  config,
  pool,
  mailer,
  logger,
  metrics,
  getProvider: () => holder.current,
});
const subjectEvents = config.subjectEvents.enabled
  ? startSubjectDeliveryScheduler({
      pool,
      keyEncryptionSecret: config.keyEncryptionSecret,
      intervalMs: config.subjectEvents.intervalSeconds * 1000,
      logger,
    })
  : { stop: () => Promise.resolve() };
const server = app.listen(config.port, () =>
  logger.info({ issuer: config.issuer, port: config.port }, 'tunnus listening'),
);

/**
 * A failure outside a request is logged, then the process exits non-zero: its state is unknown,
 * and a supervisor restarts it.
 * @param {string} event
 * @param {unknown} err
 */
function fatal(event, err) {
  logger.fatal({ event, err: errorFields(err) }, 'fatal error, exiting');
  process.exit(1);
}
process.on('uncaughtException', (err) => fatal('uncaughtException', err));
process.on('unhandledRejection', (reason) => fatal('unhandledRejection', reason));

let shuttingDown = false;

/**
 * Stop background work, let open requests finish (at most SHUTDOWN_GRACE_MS), then close the
 * pool. A second signal exits at once.
 * @param {string} signal
 */
async function shutdown(signal) {
  if (shuttingDown) {
    logger.warn({ signal }, 'second signal, exiting now');
    process.exit(1);
  }
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  await holder.stop();
  const cleanupDone = cleanup.stop();
  const subjectEventsDone = subjectEvents.stop();

  const closed = new Promise((resolve) => server.close(resolve));
  const forced = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
  await closed;
  clearTimeout(forced);
  // A cleanup run in progress gets the same grace period before the pool closes.
  await Promise.race([
    Promise.all([cleanupDone, subjectEventsDone]),
    new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref()),
  ]);

  try {
    await pool.end();
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'pool shutdown failed');
    process.exit(1);
  }
}

for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
  process.on(signal, () => void shutdown(signal));
}
