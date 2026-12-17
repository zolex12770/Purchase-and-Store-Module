/**
 * Server entry point.
 *
 * Boot order matters: storage directories → database → migrations → system seed →
 * background jobs → listen. The server never starts serving traffic against an
 * un-migrated database.
 */
import { env, ensureStorageDirs, paths } from './config/env.js';
import { logger } from './core/logger.js';
import { createApp } from './app.js';
import { getDatabase, closeDatabase, databaseLabel, withTransaction } from './db/index.js';
import { runMigrations } from './db/migrate.js';
import { ensurePlannerStatistics } from './db/statistics.js';
import { seedSystem, seedDemoData } from './db/seed.js';
import { reconcileAndCorrectQcStock } from './domain/stock-integrity.js';
import { startSyncScheduler, stopSyncScheduler } from './modules/google-sync/scheduler.js';
import { startReplicaScheduler, stopReplicaScheduler } from './modules/google-db/scheduler.js';
import { startBackupScheduler, stopBackupScheduler } from './modules/admin/backup-scheduler.js';
import { startInventoryScheduler, stopInventoryScheduler } from './modules/inventory/scheduler.js';
import { startInventoryDbScheduler, stopInventoryDbScheduler } from './modules/inventory-db/scheduler.js';
import { startWritebackScheduler, stopWritebackScheduler } from './modules/sheet-writeback/worker.js';
import { startInventoryWritebackScheduler, stopInventoryWritebackScheduler } from './modules/inventory-writeback/worker.js';
import { startFmsWritebackScheduler, stopFmsWritebackScheduler } from './modules/fms-writeback/worker.js';
import { startPoDataScheduler, stopPoDataScheduler } from './modules/po-data-writeback/worker.js';
import { startVendorSelectionScheduler, stopVendorSelectionScheduler } from './modules/vendor-selection-writeback/worker.js';
import { startFmsCloseScheduler, stopFmsCloseScheduler } from './modules/fms-close/scheduler.js';
import { startJobWorkScheduler, stopJobWorkScheduler } from './modules/job-work/scheduler.js';
import { startImportedItemsScheduler, stopImportedItemsScheduler } from './modules/imported-items/sync.js';
import { startFollowUpScheduler, stopFollowUpScheduler } from './modules/follow-ups/sync.js';
import { startLossDestroySheetScheduler, stopLossDestroySheetScheduler } from './modules/loss-destruction/sheet-sync.js';
import { startReorderIndentScheduler, stopReorderIndentScheduler } from './domain/reorder-indent.js';
import { ensureHistoricalQcImported } from './modules/qc/logbook-fms-sync.js';

const BANNER = `
  ███████╗ ██████╗ ██╗     ███████╗██╗  ██╗
  ╚══███╔╝██╔═══██╗██║     ██╔════╝╚██╗██╔╝
    ███╔╝ ██║   ██║██║     █████╗   ╚███╔╝
   ███╔╝  ██║   ██║██║     ██╔══╝   ██╔██╗
  ███████╗╚██████╔╝███████╗███████╗██╔╝ ██╗
  ╚══════╝ ╚═════╝ ╚══════╝╚══════╝╚═╝  ╚═╝
  Purchase-to-Store Enterprise ERP · Zeeta Electrical Engineering Pvt. Ltd.
`;

async function bootstrap(): Promise<void> {
  // eslint-disable-next-line no-console
  console.log(BANNER);

  ensureStorageDirs();
  logger.info(`Storage root : ${paths.root}`);
  logger.info(`Database     : ${databaseLabel()}`);

  await getDatabase();

  const { applied } = await runMigrations({ silent: true });
  logger.info(
    applied.length > 0
      ? `Migrations   : applied ${applied.length} (${applied.join(', ')})`
      : 'Migrations   : up to date',
  );

  await seedSystem();
  if (env.SEED_DEMO_DATA && !env.isProd) {
    await seedDemoData();
  }

  // A database whose rows came in without an ANALYZE (a data folder restored by other
  // means, a staging rebuild) is planned as if empty; see db/statistics.ts.
  const stats = await ensurePlannerStatistics();
  if (stats.tables.length > 0) {
    logger.info(`Statistics   : ${stats.tables.join(', ')} had none; ${stats.analysed ? 'database analysed' : 'ANALYZE failed'}`);
  }

  try {
    const qcRecon = await withTransaction((tx) =>
      reconcileAndCorrectQcStock(tx, { reason: 'Startup QC stock integrity reconciliation' }),
    );
    logger.info(
      `QC Stock Integrity: txns=${qcRecon.updatedTxnAnnotations}, invItems=${qcRecon.updatedInventoryItems}, corrected=${qcRecon.correctedItemsCount}` +
      (qcRecon.corrections.length > 0 ? ` (${qcRecon.corrections.map((c) => `${c.itemCode}: ${c.beforeLiveStock}->${c.afterLiveStock}`).join(', ')})` : ''),
    );
  } catch (err) {
    logger.warn('Startup QC stock integrity check skipped/failed', { error: err instanceof Error ? err.message : String(err) });
  }

  const app = createApp();
  // p2-sec: HOST binds one address (an isolated bench: 127.0.0.1); unset, every interface as before.
  const onListening = () => {
    logger.info(`API ready    : http://${env.HOST ?? 'localhost'}:${env.PORT}/api/v1${env.HOST ? '' : ' (all interfaces)'}`);
    logger.info(`Health       : http://localhost:${env.PORT}/api/v1/health`);
    logger.info(`Frontend     : ${env.FRONTEND_URL}`);
    // A wrong value here is otherwise silent: every user keyed on one proxy address.
    logger.info(`Trust proxy  : ${String(env.TRUST_PROXY)}`);
    // No password or bootstrap secret is ever logged: logs are copied and read far
    // more widely than the data root. This line used to print the bootstrap
    // password on every non-production start. A newly created bootstrap account's
    // first password is BOOTSTRAP_ADMIN_PASSWORD, or the generated one in
    // <data root>/bootstrap-admin-password.txt (seed.ts bootstrapPassword).
  };
  const server = env.HOST ? app.listen(env.PORT, env.HOST, onListening) : app.listen(env.PORT, onListening);
  // Allow heavy Excel / PDF exports and backup downloads to complete reliably without premature socket closes.
  server.requestTimeout = 300_000;
  server.headersTimeout = 65_000;

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logger.error(`Port ${env.PORT} is already in use. Set PORT in backend/.env to a free port.`);
      process.exit(1);
    }
    throw err;
  });

  await startSyncScheduler();
  startReplicaScheduler();
  startBackupScheduler();
  // After the business-sheet scheduler: its runs are timed from the same start.
  await startInventoryScheduler();
  // p3-invsheet: off unless GOOGLE_INV_DB_SPREADSHEET_ID + GOOGLE_INV_DB_SYNC_ENABLED=true (config.ts).
  startInventoryDbScheduler();
  // p4-writeback: ERP changes -> business sheet (Requisition, Item Master, Supplier Master, Cost Center).
  await startWritebackScheduler();
  // Migration 080: ERP stock movements -> inventory workbooks (writes only once switched on by the owner).
  await startInventoryWritebackScheduler();
  // Migration 105: ERP Indent/PO/GRN -> Purchase FMS / Store GRN (writes nothing until fms_writeback.enabled).
  startFmsWritebackScheduler();
  startPoDataScheduler();
  startVendorSelectionScheduler();
  // p7/close (migration 115): Purchase FMS column BE = CLOSE -> indent line closed; only while fms_close.enabled.
  startFmsCloseScheduler();
  // Spreadsheets [9, 11, 12, 13]: periodic Job Work 3-sheet ingest + replica spreadsheet mirror while Live Sync is ON.
  startJobWorkScheduler();
  startImportedItemsScheduler();
  startFollowUpScheduler();
  startLossDestroySheetScheduler();
  startReorderIndentScheduler();

  if (env.NODE_ENV !== 'test') {
    setTimeout(() => {
      void ensureHistoricalQcImported().then((res) => {
        if (res && (res.logbookInserted > 0 || res.fmsInserted > 0)) {
          logger.info(`QC Sheet Init: imported Logbook (+${res.logbookInserted} rows, +${res.logbookTripsInserted} trips), FMS (+${res.fmsInserted} rows)`);
        }
      }).catch((err) => logger.warn(`QC Sheet Init skipped/failed: ${err instanceof Error ? err.message : String(err)}`));
    }, 5000);
  }

  /* ── Graceful shutdown ─────────────────────────────────────────────────── */
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received — shutting down.`);
    stopSyncScheduler();
    stopWritebackScheduler();
    stopInventoryWritebackScheduler();
    stopFmsWritebackScheduler();
    stopPoDataScheduler();
    stopVendorSelectionScheduler();
    stopFmsCloseScheduler();
    stopJobWorkScheduler();
    stopImportedItemsScheduler();
    stopFollowUpScheduler();
    stopLossDestroySheetScheduler();
    stopReorderIndentScheduler();
  stopReplicaScheduler();
    stopBackupScheduler();
    stopInventoryScheduler();
    stopInventoryDbScheduler();
    server.close(() => logger.info('HTTP server closed.'));
    // Let in-flight requests drain before the database goes away.
    setTimeout(() => {
      void closeDatabase()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    }, 400);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // Windows delivers no POSIX signals, so a process manager's stop is a hard
  // kill there — exactly the unclean exit the embedded database tolerates
  // worst. PM2 can instead ask politely over IPC (`shutdown_with_message: true`
  // in the ecosystem file); honouring that message makes a clean stop possible.
  process.on('message', (msg) => {
    if (msg === 'shutdown') void shutdown('shutdown message');
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
  });
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception — terminating', { error: err.message, stack: err.stack });
    process.exit(1);
  });
}

bootstrap().catch((err) => {
  logger.error('Fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
