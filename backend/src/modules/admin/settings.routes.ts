/**
 * Application settings (SRS §17 configuration management).
 *
 * Settings are database rows, not constants, so an administrator can change
 * company details, defaults and retention without a deployment.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody } from '../../core/http.js';
import { NotFoundError, ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { appCache, CACHE_NS, invalidateAllMasters } from '../../core/cache.js';

const router = Router();

/** Settings any signed-in user may read (branding shown in the shell and prints). */
const PUBLIC_KEYS = new Set([
  'company.name', 'company.brand', 'company.tagline', 'company.address', 'company.gst_no',
  'company.phone', 'company.fax', 'company.logo_data_uri',
  'defaults.currency', 'google_sync.enabled',
  // Read by the forms themselves to decide whether to render an optional field.
  'form_fields.indent.remarks_visible',
  'form_fields.indent.required_by_visible',
  'purchasing.indent_required',
  // Read by the PO form to show a line's GST before it is saved, as the server will save it.
  'tax.default_gst_pct',
  // Read by the requisition form to explain why a zero-stock line is refused.
  'requisition.restrict_zero_stock',
]);

/**
 * Inventory controls changed only through their own endpoint below, which requires a reason and
 * records it in the audit trail (owner, 2026-12-01). The generic editor refuses them.
 */
const REASONED_KEYS: Record<string, string> = {
  'requisition.restrict_zero_stock': 'PUT /settings/inventory-controls/requisition-zero-stock (a reason is required)',
};

/** Settings that must never be changed through this generic endpoint. */
const PROTECTED_KEYS = new Set(['google_sync.sheet_id']);

/**
 * Settings the schedulers read: a value outside these rules is refused when saved, so an
 * administrator is told at once instead of the scheduler silently falling back to its default.
 */
const VALUE_RULES: Record<string, { check: (v: unknown) => boolean; rule: string }> = {
  'purchasing.indent_required': { check: (v) => v === 'REQUIRED' || v === 'NOT_REQUIRED', rule: 'REQUIRED or NOT_REQUIRED' },
  'google_sync.enabled': { check: (v) => typeof v === 'boolean', rule: 'on or off (true or false)' },
  'inventory_sync.enabled': { check: (v) => typeof v === 'boolean', rule: 'on or off (true or false)' },
  'google_sync.interval_minutes': { check: (v) => Number.isInteger(v) && (v as number) >= 5 && (v as number) <= 120, rule: 'a whole number of minutes from 5 to 120' },
  'inventory_sync.interval_minutes': { check: (v) => Number.isInteger(v) && (v as number) >= 10 && (v as number) <= 240, rule: 'a whole number of minutes from 10 to 240' },
  // Read once per sync run by the GRN tab (migration 048).
  'google_sync.grn_mode': { check: (v) => v === 'INGEST' || v === 'RECONCILE', rule: 'INGEST or RECONCILE' },
  // Migration 080: the inventory sheet write-back's production switch and its per-workbook switches.
  'inventory_sheet_writeback.enabled': { check: (v) => typeof v === 'boolean', rule: 'on or off (true or false)' },
  'inventory_sheet_writeback.categories': {
    check: (v) => typeof v === 'object' && v !== null && !Array.isArray(v) &&
      Object.entries(v).every(([k, x]) => ['GENERAL', 'RM', 'TRADING', 'FG', 'WIP'].includes(k) && typeof x === 'boolean'),
    rule: 'an object of workbook switches, e.g. {"GENERAL": true, "RM": false}',
  },
  // Migration 112 (p7/inv): ERP GRNs of General/RM reach the sheets through the Store GRN writer.
  'inventory_sheet_writeback.store_grn_covers': { check: (v) => typeof v === 'boolean', rule: 'on or off (true or false)' },
  // p2-sec: the Item Master prune safety valve (google-sync/engine.ts).
  'google_sync.item_prune_max_pct': { check: (v) => typeof v === 'number' && v >= 0 && v <= 100, rule: 'a percent from 0 to 100' },
  'google_sync.item_prune_max_count': { check: (v) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100000, rule: 'a whole number of items from 0 to 100000' },
  // Migration 148: a new item needs its URS before the indent is submitted / the Direct PO is issued.
  'urs.required_for_new_items': { check: (v) => typeof v === 'boolean', rule: 'on or off (true or false)' },
};

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const canAdmin = req.user!.permissions.has('system.admin');
    const rows = await query<{ key: string; value: unknown; description: string; updated_at: string }>(
      'SELECT key, value, description, updated_at FROM app_settings ORDER BY key',
    );
    const visible = canAdmin ? rows : rows.filter((r) => PUBLIC_KEYS.has(r.key));
    sendOk(res, Object.fromEntries(visible.map((r) => [r.key, r.value])), {
      descriptions: Object.fromEntries(visible.map((r) => [r.key, r.description])),
      updatedAt: Object.fromEntries(visible.map((r) => [r.key, r.updated_at])),
      canEdit: canAdmin,
    });
  }),
);

router.put(
  '/',
  requirePermission('system.admin'),
  validateBody(z.record(z.string(), z.unknown())),
  asyncHandler(async (req, res) => {
    const updates = req.body as Record<string, unknown>;
    const keys = Object.keys(updates);
    if (keys.length === 0) throw ValidationError('No settings supplied.');

    const existing = await query<{ key: string; value: unknown }>(
      'SELECT key, value FROM app_settings WHERE key = ANY($1)', [keys],
    );
    const known = new Map(existing.map((e) => [e.key, e.value]));

    const unknownKeys = keys.filter((k) => !known.has(k));
    if (unknownKeys.length > 0) {
      throw ValidationError(`Unknown setting(s): ${unknownKeys.join(', ')}.`);
    }
    const reasoned = keys.filter((k) => REASONED_KEYS[k]);
    if (reasoned.length > 0) {
      throw ValidationError(
        `These settings need a reason and are changed under Settings → Inventory Controls: ${reasoned.join(', ')}.`,
      );
    }
    const blocked = keys.filter((k) => PROTECTED_KEYS.has(k));
    if (blocked.length > 0) {
      throw ValidationError(
        `These settings are managed through environment configuration and cannot be edited here: ${blocked.join(', ')}.`,
      );
    }
    const invalid = keys.filter((k) => VALUE_RULES[k] && !VALUE_RULES[k]!.check(updates[k]));
    if (invalid.length > 0) {
      throw ValidationError(invalid.map((k) => `${k} must be ${VALUE_RULES[k]!.rule}.`).join(' '));
    }

    await withTransaction(async (tx) => {
      for (const key of keys) {
        await tx.query(
          'UPDATE app_settings SET value = $2::jsonb, updated_at = now(), updated_by = $3 WHERE key = $1',
          [key, JSON.stringify(updates[key]), req.user!.id],
        );
        await auditIn(tx, {
          actor: actorFrom(req), action: 'SETTING_CHANGE', entity: 'app_setting',
          entityId: key, entityLabel: key,
          before: { value: known.get(key) }, after: { value: updates[key] },
        });
      }
    });

    invalidateAllMasters();
    const rows = await query<{ key: string; value: unknown }>('SELECT key, value FROM app_settings ORDER BY key');
    sendOk(res, Object.fromEntries(rows.map((r) => [r.key, r.value])), {
      message: `${keys.length} setting(s) updated.`,
    });
  }),
);

/* ── Cache management (Performance Optimization) ─────────────────────────── */

router.get(
  '/cache/stats',
  requirePermission('system.admin'),
  asyncHandler(async (_req, res) => {
    sendOk(res, appCache.getStats());
  }),
);

router.post(
  '/cache/clear',
  requirePermission('system.admin'),
  asyncHandler(async (req, res) => {
    appCache.clear();
    sendOk(res, { message: 'All in-memory caches cleared successfully.', stats: appCache.getStats() });
  }),
);

/* ── Inventory Controls: Restrict Requisition When Live Stock = 0 ────────────────────────────── */

const ZERO_STOCK_KEY = 'requisition.restrict_zero_stock';

router.get(
  '/inventory-controls',
  requirePermission('system.admin'),
  asyncHandler(async (_req, res) => {
    const row = await queryOne<{ value: unknown; updated_at: string }>(
      'SELECT value, updated_at FROM app_settings WHERE key = $1', [ZERO_STOCK_KEY],
    );
    const history = await query<{ created_at: string; actor_name: string | null; actor_employee_id: string | null; after_data: { value?: unknown; reason?: string } | null }>(
      `SELECT created_at, actor_name, actor_employee_id, after_data FROM audit_logs
        WHERE entity = 'app_setting' AND entity_id = $1 ORDER BY id DESC LIMIT 20`,
      [ZERO_STOCK_KEY],
    );
    sendOk(res, {
      requisitionZeroStock: {
        key: ZERO_STOCK_KEY,
        enabled: row?.value !== false && row?.value !== 'false',
        updatedAt: row?.updated_at ?? null,
        history: history.map((h) => ({
          at: h.created_at, by: h.actor_name, employeeId: h.actor_employee_id,
          enabled: h.after_data?.value !== false, reason: h.after_data?.reason ?? null,
        })),
      },
    });
  }),
);

const zeroStockBody = z.object({
  enabled: z.boolean(),
  reason: z.string().trim().max(500).optional().default(''),
});

router.put(
  '/inventory-controls/requisition-zero-stock',
  requirePermission('system.admin'),
  validateBody(zeroStockBody),
  asyncHandler(async (req, res) => {
    const { enabled, reason } = req.body as z.infer<typeof zeroStockBody>;
    const result = await withTransaction(async (tx) => {
      const before = await tx.query<{ value: unknown }>('SELECT value FROM app_settings WHERE key = $1 FOR UPDATE', [ZERO_STOCK_KEY]);
      const was = before.rows[0]?.value !== false && before.rows[0]?.value !== 'false';
      if (before.rows.length === 0) {
        await tx.query(
          `INSERT INTO app_settings (key, value, description, updated_by) VALUES ($1, $2::jsonb, $3, $4)`,
          [ZERO_STOCK_KEY, JSON.stringify(enabled), 'Restrict Requisition When Live Stock = 0', req.user!.id],
        );
      } else {
        await tx.query(
          'UPDATE app_settings SET value = $2::jsonb, updated_at = now(), updated_by = $3 WHERE key = $1',
          [ZERO_STOCK_KEY, JSON.stringify(enabled), req.user!.id],
        );
      }
      await auditIn(tx, {
        actor: actorFrom(req), action: 'SETTING_CHANGE', entity: 'app_setting',
        entityId: ZERO_STOCK_KEY, entityLabel: 'Restrict Requisition When Live Stock = 0',
        before: { value: was }, after: { value: enabled, reason },
        message: `Restrict Requisition When Live Stock = 0 switched ${enabled ? 'ON' : 'OFF'}${was === enabled ? ' (unchanged)' : ''}. Reason: ${reason}`,
      });
      return { was };
    });
    invalidateAllMasters();
    sendOk(res, { key: ZERO_STOCK_KEY, enabled, previous: result.was }, {
      message: `Restrict Requisition When Live Stock = 0 is now ${enabled ? 'ON' : 'OFF'}. It applies to the next requisition saved or submitted.`,
    });
  }),
);

router.get(
  '/:key',
  asyncHandler(async (req, res) => {
    const key = req.params.key ?? '';
    if (!PUBLIC_KEYS.has(key) && !req.user!.permissions.has('system.admin')) {
      throw NotFoundError('Setting');
    }
    const row = await queryOne('SELECT key, value, description, updated_at FROM app_settings WHERE key = $1', [key]);
    if (!row) throw NotFoundError('Setting');
    sendOk(res, row);
  }),
);

export default router;
