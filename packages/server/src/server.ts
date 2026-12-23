import app from './app.js';
import { config } from './config/index.js';
import logger from './lib/logger.js';
import { buildPoolConfig, pool } from './lib/db.js';
import { startScriptWatchdog } from './lib/script-watchdog.js';
import { startQueue, stopQueue } from './lib/queue.js';
import { initializeSocketIO, shutdownSocketIO } from './lib/socket.js';
import { setLogCaptureStream } from './lib/logger.js';
import { LogStreamService } from './services/log-stream.service.js';
import { PrunerSchedulerService } from './services/pruner-scheduler.service.js';
import { DeploymentService } from './services/deployment.service.js';
import { SettingsService } from './services/settings.service.js';
import { createShutdownHandler, undeployAll } from './lib/shutdown.js';
import { dataSourcePoolManager } from './services/data-source-pool-manager.js';
import { warnIfDefaultAdminPassword } from './lib/security-checks.js';
import { installFatalHandlers } from './lib/fatal-handlers.js';
import { rerunStep, runStartupSteps, startupStatus, STARTUP_STEP } from './lib/startup-steps.js';
import { emitEvent } from './lib/event-emitter.js';
import { PartitionManagerService } from './services/partition-manager.service.js';
import { AlertDeliveryService } from './services/alert-delivery.service.js';
import { GrantService } from './services/grant.service.js';
import { deleteExpiredRecords } from './services/expired-records.js';
import { startImageRemoval, stopImageRemoval } from './services/image-removal.service.js';
import { serverTimeZone } from '@galvanigraph/core-util';
import { tryCatch, type Result } from 'stderr-lib';

const PORT = config.PORT;
const DAILY_MS = 24 * 60 * 60 * 1000;

const server = app.listen(PORT, () => {
  logger.info(
    { nodeVersion: process.version, environment: config.NODE_ENV, port: PORT, timeZone: serverTimeZone() },
    'GalvaniGraph server started'
  );
});

initializeSocketIO(server);

setLogCaptureStream(LogStreamService.createWritableStream());

const ensureAuditPartitions = (): Promise<Result<void>> =>
  tryCatch(async () => {
    const made = await PartitionManagerService.ensureAuditPartitions();
    if (!made.ok) throw made.error;
    // After the partitions, so the row lands in this month's: each month the
    // retention keeps needs a grant baseline for the access replay (D-319).
    if (await GrantService.ensureMonthlyBaseline() === 'deferred') {
      logger.warn('This month\'s grant baseline waited too long on grant changes; the daily run retries it');
    }
  });
const deleteExpired = async (): Promise<Result<void>> => {
  const run = await deleteExpiredRecords();
  return run.ok ? { ok: true, value: undefined, error: null } : run;
};
const startupDeps = {
  logger,
  emitEvent,
  status: startupStatus,
  startQueue: () => tryCatch(async () => { await startQueue(); }),
  startPrunerScheduler: () => PrunerSchedulerService.start(),
  applySettings: () => SettingsService.applied(),
  recordCutShortAlerts: () => AlertDeliveryService.recordCutShort(),
  redeployChannels: async () => {
    const deployed = await DeploymentService.autoDeployChannels();
    const { getEngine } = await import('./engine.js');
    getEngine().watchCertificates();
    return deployed;
  },
  ensureAuditPartitions,
  deleteExpiredRecords: deleteExpired,
};
// Before any channel can run a script.
startScriptWatchdog({ logger, db: buildPoolConfig() });
void runStartupSteps(startupDeps);
// At start, then daily: audit partitions are kept three months ahead (D-312), expired records deleted (D-499).
setInterval(() => {
  void rerunStep(startupDeps, STARTUP_STEP.AUDIT_PARTITIONS, ensureAuditPartitions);
  void rerunStep(startupDeps, STARTUP_STEP.EXPIRED_RECORDS, deleteExpired);
}, DAILY_MS).unref();
startImageRemoval();
void warnIfDefaultAdminPassword();

const shutdown = createShutdownHandler({
  logger,
  serverStops: async (asked) => {
    const { getEngine } = await import('./engine.js');
    await getEngine().serverStops(asked);
  },
  stopAccepting: () => new Promise<void>((resolve, reject) => {
    server.close((err) => {
      // Socket.IO shutdown may already have closed the shared HTTP server: success.
      if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
        reject(err);
        return;
      }
      resolve();
    });
  }),
  stopEngine: async () => {
    const { getEngine } = await import('./engine.js');
    const engine = getEngine();
    // Flushes global maps and runs undeploy scripts before dispose.
    await undeployAll(engine, logger);
    await engine.dispose();
  },
  haltQueues: async () => {
    const { getEngine } = await import('./engine.js');
    await Promise.all([...getEngine().getAll().values()].flatMap((c) => c.queueConsumers.map((q) => q.halt())));
  },
  stopSocketIO: shutdownSocketIO,
  stopPrunerScheduler: async () => {
    await PrunerSchedulerService.stop();
    await stopImageRemoval();
  },
  stopQueue,
  stopDataSourcePools: () => dataSourcePoolManager.shutdown(),
  closePool: () => pool.end(),
});

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
installFatalHandlers({ proc: process, logger, shutdown });
