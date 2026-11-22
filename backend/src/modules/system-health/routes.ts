/**
 * System health API (see service.ts).
 *
 * The status is for every signed-in user. The diagnostics, the sync issue log and the
 * inventory quarantine are for those who hold sync.admin or system.admin, and each
 * decision taken here is audited with the note its author gave.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam,
} from '../../core/http.js';
import { NotFoundError, ConflictError } from '../../core/errors.js';
import { requireAnyPermission, hasPermission } from '../../auth/middleware.js';
import { actorFrom, auditIn } from '../../core/audit.js';
import { INVENTORY_CATEGORIES } from '../../domain/inventory.js';
import { healthStatus, healthDiagnostics } from './service.js';

const router = Router();

/** The rights that open the detail: running the Google sync, or administering the system. */
const DETAIL_RIGHTS = ['sync.admin', 'system.admin'];
const canViewDetails = (req: Request): boolean => DETAIL_RIGHTS.some((code) => hasPermission(req, code));
const requireDetailRights = requireAnyPermission(...DETAIL_RIGHTS);

const iso = (value: unknown): string | null =>
  value === null || value === undefined ? null : new Date(value as string | number | Date).toISOString();

/** An optional choice: blank means "any", and the case the caller used does not matter. */
function choice<T extends Readonly<[string, ...string[]]>>(values: T, normalise: (v: string) => string) {
  return z.preprocess(
    (v) => (typeof v === 'string' ? (v.trim() === '' ? undefined : normalise(v.trim())) : v),
    z.enum(values).optional(),
  );
}
const upper = (v: string) => v.toUpperCase();
const lower = (v: string) => v.toLowerCase();

const noteBody = z.object({
  note: z.string().trim()
    .min(3, 'Write a short note (at least 3 characters) saying why.')
    .max(500, 'Keep the note to 500 characters or fewer.'),
});

/* ── GET /system-health/status — any signed-in user ─────────────────────────── */

router.get(
  '/status',
  asyncHandler(async (req, res) => {
    sendOk(res, await healthStatus(canViewDetails(req)));
  }),
);

/* ── GET /system-health/diagnostics ─────────────────────────────────────────── */

router.get(
  '/diagnostics',
  requireDetailRights,
  asyncHandler(async (_req, res) => {
    sendOk(res, await healthDiagnostics());
  }),
);

/* ── GET /system-health/issues — the business sync's issue log ──────────────── */

const issueQuery = listQuerySchema.extend({
  sheet: z.string().trim().max(120).optional(),
  severity: choice(['ERROR', 'WARNING', 'CONFLICT'], upper),
  code: z.string().trim().max(60).optional(),
  state: choice(['open', 'resolved', 'all'], lower),
});

interface IssueRow {
  id: number; sheet_name: string; row_number: number | null; column_name: string | null;
  business_key: string | null; severity: string; error_code: string; error_message: string;
  raw_value: string | null; existing_value: unknown; incoming_value: unknown;
  created_at: string; resolved_at: string | null; resolution: string | null;
}

router.get(
  '/issues',
  requireDetailRights,
  validateQuery(issueQuery),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof issueQuery>>(res);
    const b = new SqlBuilder();
    const state = q.state ?? 'open';
    if (state === 'open') b.addRaw('resolved_at IS NULL');
    if (state === 'resolved') b.addRaw('resolved_at IS NOT NULL');
    b.add('sheet_name = ?', q.sheet);
    b.add('severity = ?', q.severity);
    b.add('error_code = ?', q.code?.toUpperCase());
    if (q.search) {
      const s = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(error_message) LIKE ${s} OR lower(COALESCE(business_key, '')) LIKE ${s})`);
    }
    const where = b.where();

    const total = await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM google_sync_errors ${where}`, b.params);
    const rows = await query<IssueRow>(
      `SELECT id, sheet_name, row_number, column_name, business_key, severity, error_code, error_message,
              raw_value, existing_value, incoming_value, created_at, resolved_at, resolution
         FROM google_sync_errors
         ${where}
        ORDER BY created_at DESC, id DESC
        LIMIT ${b.push(q.pageSize)} OFFSET ${b.push(offsetOf(q))}`,
      b.params,
    );

    sendPage(res, rows.map((r) => ({
      id: Number(r.id),
      sheet: r.sheet_name,
      row: r.row_number,
      column: r.column_name,
      businessKey: r.business_key,
      severity: r.severity,
      code: r.error_code,
      message: r.error_message,
      rawValue: r.raw_value,
      existingValue: r.existing_value,
      incomingValue: r.incoming_value,
      firstSeen: iso(r.created_at),
      resolvedAt: iso(r.resolved_at),
      resolution: r.resolution,
    })), Number(total?.n ?? 0), q.page, q.pageSize);
  }),
);

/* ── POST /system-health/issues/:id/resolve ─────────────────────────────────── */

router.post(
  '/issues/:id/resolve',
  requireDetailRights,
  validateBody(noteBody),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { note } = req.body as z.infer<typeof noteBody>;

    // As POST /google-sync/issues/:id/resolve, except that an issue already resolved keeps
    // the resolution it was given rather than having it overwritten.
    await withTransaction(async (tx) => {
      const issue = await txQueryOne<{ business_key: string | null; resolved_at: string | null }>(
        tx, 'SELECT business_key, resolved_at FROM google_sync_errors WHERE id = $1 FOR UPDATE', [id],
      );
      if (!issue) throw NotFoundError('Sync issue');
      if (issue.resolved_at) throw ConflictError('This issue is already resolved.');
      await tx.query(
        'UPDATE google_sync_errors SET resolved_at = now(), resolved_by = $2, resolution = $3 WHERE id = $1',
        [id, req.user!.id, note],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'SYNC', entity: 'google_sync_error', entityId: id,
        entityLabel: issue.business_key ?? `Issue #${id}`,
        message: `Sync issue marked resolved: ${note}`,
      });
    });

    sendOk(res, { resolved: true, message: 'Issue marked as resolved.' });
  }),
);

/* ── GET /system-health/quarantine — inventory sheet rows held out of stock ─── */

const quarantineQuery = listQuerySchema.extend({
  category: choice(INVENTORY_CATEGORIES, upper),
  reason: z.string().trim().max(60).optional(),
  state: choice(['pending', 'ignored', 'resolved', 'all'], lower),
});

interface QuarantineRow {
  id: number; category: string; source_tab: string; source_row_index: number; reason_code: string | null;
  quarantine_reason: string; resolution_status: string; created_at: string; last_seen_at: string | null;
  raw_data: unknown;
}

const cellText = (c: unknown): string =>
  c === null || c === undefined ? '' : typeof c === 'object' ? JSON.stringify(c) : String(c);

/** The sheet row's cells as stored (an array; entries from early syncs may hold an object). */
function cellsOf(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(cellText);
  if (raw !== null && typeof raw === 'object') return Object.values(raw).map(cellText);
  return raw === null || raw === undefined ? [] : [cellText(raw)];
}

router.get(
  '/quarantine',
  requireDetailRights,
  validateQuery(quarantineQuery),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof quarantineQuery>>(res);
    const b = new SqlBuilder();
    const state = q.state ?? 'pending';
    if (state !== 'all') b.add('resolution_status = ?', state.toUpperCase());
    b.add('category = ?', q.category);
    b.add('reason_code = ?', q.reason?.toUpperCase());
    if (q.search) {
      const s = b.push(`%${q.search}%`);
      b.addRaw(`(quarantine_reason ILIKE ${s} OR raw_data::text ILIKE ${s})`);
    }
    const where = b.where();

    const total = await queryOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM inventory_quarantine ${where}`, b.params);
    const rows = await query<QuarantineRow>(
      `SELECT id, category, source_tab, source_row_index, reason_code, quarantine_reason, resolution_status,
              created_at, last_seen_at, raw_data
         FROM inventory_quarantine
         ${where}
        ORDER BY category, source_tab, source_row_index, id
        LIMIT ${b.push(q.pageSize)} OFFSET ${b.push(offsetOf(q))}`,
      b.params,
    );

    sendPage(res, rows.map((r) => ({
      id: Number(r.id),
      category: r.category,
      sourceTab: r.source_tab.trim(),
      sourceRow: Number(r.source_row_index),
      reasonCode: r.reason_code,
      reason: r.quarantine_reason,
      status: r.resolution_status,
      firstSeen: iso(r.created_at),
      lastSeen: iso(r.last_seen_at ?? r.created_at),
      cells: cellsOf(r.raw_data),
    })), Number(total?.n ?? 0), q.page, q.pageSize);
  }),
);

/* ── POST /system-health/quarantine/:id/ignore and /reopen ──────────────────── */

/**
 * IGNORED takes a row off the open list: the inventory sync never quarantines the same
 * row content again while it is ignored (inventory/sync-engine.ts applyQuarantine), and
 * the row stays out of stock either way. Reopening puts it back on the open list.
 */
async function decideQuarantine(req: Request, to: 'IGNORED' | 'PENDING', note: string): Promise<void> {
  const id = idParam(req);
  await withTransaction(async (tx) => {
    const row = await txQueryOne<{
      category: string; source_tab: string; source_row_index: number; source_key: string | null; resolution_status: string;
    }>(
      tx,
      `SELECT category, source_tab, source_row_index, source_key, resolution_status
         FROM inventory_quarantine WHERE id = $1 FOR UPDATE`,
      [id],
    );
    if (!row) throw NotFoundError('Quarantined row');
    const label = `${row.category} ${row.source_tab.trim()} row ${row.source_row_index}`;

    if (to === 'IGNORED' && row.resolution_status !== 'PENDING') {
      throw ConflictError(row.resolution_status === 'IGNORED'
        ? 'This row is already ignored.'
        : 'This row is already resolved, so there is nothing to ignore.');
    }
    if (to === 'PENDING') {
      if (row.resolution_status !== 'IGNORED') {
        throw ConflictError(row.resolution_status === 'PENDING'
          ? 'This row is already open.'
          : 'Only an ignored row can be reopened; this one is resolved.');
      }
      // One open entry per sheet row (migration 025): a later sync may have opened it again.
      const open = row.source_key ? await txQueryOne<{ id: number }>(
        tx,
        `SELECT id FROM inventory_quarantine
          WHERE category = $1 AND source_tab = $2 AND source_key = $3 AND resolution_status = 'PENDING' AND id <> $4`,
        [row.category, row.source_tab, row.source_key, id],
      ) : null;
      if (open) throw ConflictError(`The same sheet row is already open as entry #${Number(open.id)}.`);
    }

    await tx.query(
      `UPDATE inventory_quarantine
          SET resolution_status = $2,
              resolved_at = CASE WHEN $2 = 'IGNORED' THEN now() ELSE NULL END,
              resolution_note = $3
        WHERE id = $1`,
      [id, to, note],
    );
    await auditIn(tx, {
      actor: actorFrom(req), action: to === 'IGNORED' ? 'UPDATE' : 'REOPEN', entity: 'inventory_quarantine',
      entityId: id, entityLabel: label,
      before: { status: row.resolution_status }, after: { status: to, note },
      message: to === 'IGNORED'
        ? `Quarantined inventory sheet row ${label} ignored: ${note}`
        : `Quarantined inventory sheet row ${label} reopened: ${note}`,
    });
  });
}

router.post(
  '/quarantine/:id/ignore',
  requireDetailRights,
  validateBody(noteBody),
  asyncHandler(async (req, res) => {
    await decideQuarantine(req, 'IGNORED', (req.body as z.infer<typeof noteBody>).note);
    sendOk(res, { status: 'IGNORED', message: 'The row is ignored.' });
  }),
);

router.post(
  '/quarantine/:id/reopen',
  requireDetailRights,
  validateBody(noteBody),
  asyncHandler(async (req, res) => {
    await decideQuarantine(req, 'PENDING', (req.body as z.infer<typeof noteBody>).note);
    sendOk(res, { status: 'PENDING', message: 'The row is open again.' });
  }),
);

export default router;
