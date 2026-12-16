/**
 * Express application factory (SRS §21, §25).
 *
 * Security middleware, the versioned API surface, and centralised error handling.
 * Exported as a factory so integration tests can mount the app without binding a port.
 */
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import crypto from 'node:crypto';

import { env } from './config/env.js';
import { logger } from './core/logger.js';
import { AppError, ServerError, NotFoundError, AuthorizationError, translateDatabaseError } from './core/errors.js';
import { requireAuth, blockIfPasswordChangeRequired } from './auth/middleware.js';

import authRoutes from './auth/routes.js';
import lookupRoutes from './modules/masters/lookup.routes.js';
import supplierRoutes from './modules/masters/supplier.routes.js';
import itemRoutes from './modules/masters/item.routes.js';
import itemHistoryRoutes from './modules/masters/item-history.routes.js';
import termsRoutes from './modules/terms/routes.js'; // Terms & Conditions master (migration 078)
import indentRoutes from './modules/indent/routes.js';
import poRoutes from './modules/purchase-order/routes.js';
import followUpsRoutes from './modules/follow-ups/routes.js';
import ursRoutes from './modules/urs/routes.js';
import grnRoutes from './modules/grn/routes.js';
import grnDueRoutes from './modules/grn/due-report.js'; // p3-items: GRN due & pending receipt report
import requisitionRoutes from './modules/requisition/routes.js';
import analyticsRoutes from './modules/analytics/routes.js';
import searchRoutes from './modules/search/routes.js';
import userRoutes from './modules/admin/user.routes.js';
import roleRoutes from './modules/admin/role.routes.js';
// p2-rbac: User-wise Rights & Access (per-user grants/restrictions, role assignment, exports)
import userRightsRoutes from './modules/admin/user-rights.routes.js';
import auditRoutes from './modules/admin/audit.routes.js';
import historyRoutes from './modules/history/routes.js';
import settingsRoutes from './modules/admin/settings.routes.js';
import currencyRatesRoutes from './modules/admin/currency-rates.routes.js'; // migration 150: Settings > Exchange Rates
import backupRoutes from './modules/admin/backup.routes.js';
import ioRoutes from './modules/io/routes.js';
import syncRoutes from './modules/google-sync/routes.js';
import writebackRoutes from './modules/sheet-writeback/routes.js';
import inventoryWritebackRoutes from './modules/inventory-writeback/routes.js';
import fmsWritebackRoutes from './modules/fms-writeback/routes.js';
import poDataWritebackRoutes from './modules/po-data-writeback/routes.js';
import fmsCloseRoutes from './modules/fms-close/routes.js'; // p7/close: Purchase FMS column BE = CLOSE
import googleDbRoutes from './modules/google-db/routes.js';
// p3-invsheet: ERP-owned Inventory Database spreadsheet (status sync.view; actions sync.admin)
import inventoryDbRoutes from './modules/inventory-db/routes.js';
import qcRoutes from './modules/qc/routes.js';
import inventoryRoutes from './modules/inventory/routes.js';
import nrgpRoutes from './modules/nrgp/routes.js';
import rackRoutes from './modules/rack/routes.js';
import lossDestructionRoutes from './modules/loss-destruction/routes.js';
import importedItemsRoutes from './modules/imported-items/routes.js';
// p2-fmsrecon: read-only Inventory FMS Reconciliation (inventory.view; export inventory.export)
import fmsReconRoutes from './modules/inventory/fms-recon.routes.js';
import dataManagementRoutes from './modules/admin/data-management.routes.js';
import permanentDeleteRoutes from './modules/admin/permanent-delete.js'; // p7-del: Admin permanent delete of documents
import integrityRoutes from './modules/admin/integrity.routes.js';
import gstinRoutes from './modules/gstin/routes.js';
import systemHealthRoutes from './modules/system-health/routes.js';
import meRoutes from './modules/me/routes.js';
import jobWorkRoutes from './modules/job-work/routes.js';
// p2-auth: the signed-in user's two-factor authentication, and the administrators' Security screen.
import twoFactorRoutes from './auth/two-factor.routes.js';
import authSecurityRoutes from './modules/admin/auth-security.routes.js';
import documentRoutes from './modules/documents/routes.js'; // p2-docs
import notificationsRoutes from './modules/notifications/routes.js';
import reportsRoutes from './modules/reports/routes.js';
import { getDatabase } from './db/index.js';

/** Routes that parse their own JSON body (both mounts of data-management; Express matches paths case-insensitively). */
const OWN_BODY_PARSER = /^\/api\/v1\/(?:admin\/)?data-management\/repair\/stock-alignment\/?$/i;

export function createApp(): Express {
  const app = express();

  // Who may name the client's address in X-Forwarded-For, which the sign-in rate
  // limit and the audit trail key on: loopback (the vite proxy on this machine)
  // in every environment, unless TRUST_PROXY names the deployment's proxies —
  // config/env.ts says when it must.
  app.set('trust proxy', env.TRUST_PROXY);
  app.disable('x-powered-by');

  /* ── Request identity & timing ───────────────────────────────────────────── */
  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = req.get('x-request-id') ?? crypto.randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('x-request-id', requestId);
    const started = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - started;
      if (req.path.startsWith('/api')) {
        // An expected refusal answered 5xx (an integration that is not configured, or
        // failed with a message of its own) is a warning, not an error (S6-D1).
        const level = res.statusCode >= 500 && res.locals.expectedError !== true ? 'error'
          : res.statusCode >= 400 ? 'warn' : 'debug';
        logger[level](`${req.method} ${req.originalUrl} ${res.statusCode} ${ms}ms`, {
          requestId,
          userId: req.user?.id ?? null,
        });
      }
    });
    next();
  });

  /* ── Security headers (SRS §25) ──────────────────────────────────────────── */
  app.use(
    helmet({
      contentSecurityPolicy: false, // API only serves JSON; the SPA sets its own CSP
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      hsts: env.isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    }),
  );

  // FRONTEND_URL pins ONE way of reaching this server (e.g. the LAN IP), but the
  // same machine is also legitimately reached as localhost/127.0.0.1 on that same
  // port — from the server itself, or from a browser profile that resolves the
  // hostname differently. Rejecting those was the actual cause of intermittent
  // login failures: identical credentials, different origin string, one CORS
  // allow-list entry. Same physical port, so no broadening of what's reachable —
  // only of how this one machine may be addressed.
  const allowedOrigins = new Set(
    [
      env.FRONTEND_URL,
      ...(() => {
        try {
          const port = new URL(env.FRONTEND_URL).port;
          return port ? [`http://localhost:${port}`, `http://127.0.0.1:${port}`] : [];
        } catch {
          return [];
        }
      })(),
      ...(env.isProd ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173']),
    ].filter(Boolean),
  );
  app.use(
    cors({
      origin(origin, cb) {
        // Same-origin/tools requests carry no Origin header.
        if (!origin || allowedOrigins.has(origin)) return cb(null, true);
        // A real AppError (not a raw Error) so a rejected origin reaches the
        // browser as a clear 403 instead of falling into the generic 500
        // "unexpected error" path — that swallowed message was the actual
        // cause of unexplained login failures from an unlisted origin.
        cb(AuthorizationError(`This app is not permitted to load from ${origin}.`));
      },
      credentials: true,
      // idempotent-replay: the answer is the one a first, identical request got (core/idempotency.ts).
      exposedHeaders: ['x-request-id', 'content-disposition', 'idempotent-replay'],
    }),
  );

  // The one-time stock alignment posts ~7,000 ledger entries in one request; that
  // route reads its own body with a larger limit, and only after its Super Admin
  // check (data-management.routes.ts). Every other request keeps 2 MB.
  const json = express.json({ limit: '2mb' });
  app.use((req, res, next) => (OWN_BODY_PARSER.test(req.path) ? next() : json(req, res, next)));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());

  /* ── Rate limiting (SRS §21) ─────────────────────────────────────────────── */
  const windowMs = env.RATE_LIMIT_WINDOW_MINUTES * 60 * 1000;
  const generalLimiter = rateLimit({
    windowMs,
    max: env.RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' } },
  });
  // Sign-in is limited tightly — it is the brute-force surface. Only FAILED
  // attempts count, so a legitimate user is never penalised for signing in often.
  const loginLimiter = rateLimit({
    windowMs,
    max: env.AUTH_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many sign-in attempts. Please try again later.' } },
  });

  // The remaining auth routes (refresh, logout, me, change-password) are NOT a
  // credential-guessing surface, and an expired session naturally produces a burst
  // of failed refreshes. Counting those against the sign-in budget would lock a
  // user out of the very screen that fixes the problem.
  const authLimiter = rateLimit({
    windowMs,
    max: Math.max(env.AUTH_RATE_LIMIT_MAX * 10, 200),
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' } },
  });

  /* ── Health (SRS §21, §57) ───────────────────────────────────────────────── */
  app.get('/api/v1/health', async (_req, res) => {
    const started = Date.now();
    try {
      const db = await getDatabase();
      await db.query('SELECT 1');
      res.json({
        success: true,
        data: {
          status: 'ok',
          service: 'zolex-erp-backend',
          version: '1.0.0',
          environment: env.NODE_ENV,
          database: { driver: db.driver, reachable: true, latencyMs: Date.now() - started },
          time: new Date().toISOString(),
        },
      });
    } catch (err) {
      res.status(503).json({
        success: false,
        error: {
          code: 'SERVER_ERROR',
          message: 'Database is not reachable.',
          requestId: res.locals.requestId,
        },
        data: { status: 'degraded', database: { reachable: false } },
      });
      logger.error('Health check failed', { error: err instanceof Error ? err.message : String(err) });
    }
  });

  /* ── API surface (SRS §21: versioned, domain-organised) ──────────────────── */
  const api = express.Router();

  api.use('/auth/login', loginLimiter);
  api.use('/auth', authLimiter, authRoutes);

  // Everything below requires a session, and refuses users who owe a password rotation.
  const guarded = express.Router();
  guarded.use(generalLimiter, requireAuth, blockIfPasswordChangeRequired);

  guarded.use('/lookups', lookupRoutes);
  guarded.use('/suppliers', supplierRoutes);
  guarded.use('/items', itemHistoryRoutes); // GET /items/:id/history (WP-UI1); GET /items/:id is unchanged
  guarded.use('/items', itemRoutes);
  guarded.use('/terms', termsRoutes);
  guarded.use('/indents', indentRoutes);
  guarded.use('/purchase-orders', poRoutes);
  // URS of indent / Direct-PO lines and the machine list for line machine selection (migration 148).
  guarded.use('/urs', ursRoutes);
  // p3-items: before the GRN router, whose '/:id' would otherwise take '/grn/due'.
  guarded.use('/grn/due', grnDueRoutes);
  guarded.use('/grn', grnRoutes);
  guarded.use('/requisitions', requisitionRoutes);
  guarded.use('/analytics', analyticsRoutes);
  guarded.use('/search', searchRoutes);
  guarded.use('/users', userRoutes);
  guarded.use('/roles', roleRoutes);
  // p2-rbac: User-wise Rights & Access (user.view to read, user.edit to change)
  guarded.use('/admin/user-rights', userRightsRoutes);
  guarded.use('/audit', auditRoutes);
  guarded.use('/admin/audit', auditRoutes);
  guarded.use('/settings', settingsRoutes);
  guarded.use('/admin/currency-rates', currencyRatesRoutes);
  guarded.use('/backup', backupRoutes);
  guarded.use('/io', ioRoutes);
  guarded.use('/google-sync/writeback', writebackRoutes); // p4-writeback: ERP -> business sheet
  guarded.use('/google-sync/inventory-writeback', inventoryWritebackRoutes); // migration 080: ERP stock movements -> inventory workbooks
  guarded.use('/fms-writeback', fmsWritebackRoutes); // migration 105: ERP Indent/PO/GRN -> Purchase FMS / Store GRN
  guarded.use('/po-data-writeback', poDataWritebackRoutes); // migration 145: ERP GRN lines -> P.O Data register
  guarded.use('/google-sync/fms-close', fmsCloseRoutes); // p7/close (migrations 115-116)
  guarded.use('/google-sync', syncRoutes);
  guarded.use('/google-db', googleDbRoutes);
  guarded.use('/inventory-db', inventoryDbRoutes);
  guarded.use('/qc', qcRoutes);
  // p2-fmsrecon: before the inventory router so its paths never reach that router's handlers.
  guarded.use('/inventory/fms-reconciliation', fmsReconRoutes);
  guarded.use('/inventory', inventoryRoutes);
  guarded.use('/nrgp', nrgpRoutes);
  guarded.use('/racks', rackRoutes);
  guarded.use('/loss-destruction', lossDestructionRoutes);
  guarded.use('/imported-items', importedItemsRoutes);
  // Read-only integrity report (system.admin): before the data-management router so its
  // paths never reach that router's handlers.
  // p7-del (owner directive 3-Dec, item 7): Admin-only permanent delete of documents, with dependency guard,
  // stock rule, audit snapshot and tombstone (modules/admin/permanent-delete.ts).
  guarded.use('/admin/permanent-delete', permanentDeleteRoutes);
  guarded.use('/admin/data-management/integrity', integrityRoutes);
  guarded.use('/admin/data-management', dataManagementRoutes);
  guarded.use('/data-management', dataManagementRoutes);
  guarded.use('/gstin', gstinRoutes);
  guarded.use('/system-health', systemHealthRoutes);
  // The signed-in user's own table layouts (WP-COLS, migration 051): scoped to req.user.id, no permission code.
  guarded.use('/me', meRoutes);
  guarded.use('/job-work', jobWorkRoutes);
  // p2-auth: own 2FA (scoped to req.user.id, no permission code) and Security administration (user.view / user.edit).
  guarded.use('/me/2fa', twoFactorRoutes);
  guarded.use('/admin/security', authSecurityRoutes);
  // p2-docs: Document Management (document search + print register); the documents are served by their modules.
  guarded.use('/documents', documentRoutes);
  // end p2-docs
  guarded.use('/notifications', notificationsRoutes);
  guarded.use('/purchase-followups', followUpsRoutes);
  guarded.use('/reports', reportsRoutes);
  // p3-invsync: Document History (migration 069), read-only; access follows the documents' view rights.
  guarded.use('/history', historyRoutes);

  api.use(guarded);
  app.use('/api/v1', api);

  /* ── 404 for unmatched API routes ────────────────────────────────────────── */
  app.use('/api', (req, _res, next) => {
    next(NotFoundError(`Endpoint ${req.method} ${req.originalUrl}`));
  });

  /* ── Centralised error handler (SRS §21, §37) ────────────────────────────── */
  // Stack traces are logged, never serialised to the client.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = (res.locals.requestId as string | undefined) ?? null;

    let appErr: AppError;
    if (err instanceof AppError) {
      appErr = err;
    } else {
      // A request body the JSON / form parser could not read is the caller's
      // mistake, not a server fault: answer 400 (or 413 when it is simply too
      // big) instead of a logged 500 "unexpected error".
      const parser = err as { type?: string; status?: number; statusCode?: number };
      const parserStatus = parser?.status ?? parser?.statusCode;
      if (typeof parser?.type === 'string' && parser.type.startsWith('entity.') && parserStatus === 413) {
        appErr = new AppError('PAYLOAD_TOO_LARGE', 413, 'The request is too large.');
      } else if (typeof parser?.type === 'string' && (parser.type.startsWith('entity.') || parser.type.endsWith('.unsupported'))
                 && typeof parserStatus === 'number' && parserStatus >= 400 && parserStatus < 500) {
        appErr = new AppError('VALIDATION_ERROR', 400, 'The request could not be read. Check that it is valid JSON.');
      } else {
        const translated = translateDatabaseError(err);
        appErr = translated ?? ServerError();
      }
    }

    // A stack only for what nobody raised on purpose. An AppError the code threw knowingly
    // (Google not configured, an upstream refusal) says everything in its message; its
    // stack only names the line that raised it. Every not-configured refusal used to be
    // logged twice at error level, as "Unhandled error" with the stack (S6-D1).
    if (!appErr.expected) {
      logger.error(`Unhandled error on ${req.method} ${req.originalUrl}`, {
        requestId,
        userId: req.user?.id ?? null,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack?.split('\n').slice(0, 6).join(' | ') : undefined,
      });
    } else if (appErr.status >= 500) {
      logger.warn(`${appErr.code} on ${req.method} ${req.originalUrl}: ${appErr.message}`, {
        requestId,
        userId: req.user?.id ?? null,
      });
    }
    res.locals.expectedError = appErr.expected;

    if (res.headersSent) return;

    res.status(appErr.status).json({
      success: false,
      error: {
        code: appErr.code,
        message: appErr.message,
        ...(appErr.issues ? { issues: appErr.issues } : {}),
        ...(appErr.details ? { details: appErr.details } : {}),
        requestId,
      },
    });
  });

  return app;
}
