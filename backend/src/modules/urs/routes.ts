/**
 * /api/v1/urs - URS (User Requirement Specification) of indent lines and Direct-PO lines, and the machine list
 * for line machine selection (owner directive 5-Dec-2026, migration 148). No new permission codes: the indent and
 * purchase-order rights decide (service.ts mayEditIndentUrs / mayEditPoUrs).
 *
 * Owner 8-Dec-2026: the URS applies to the Maintenance department only (department.ts). GET /new-items and
 * GET /register name those departments (departmentIds) for the forms and pages; a URS of another department's
 * line is refused (422) and an existing one is read-only.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import {
  asyncHandler, csvIdArray, idParam, parsedQuery, sendCreated, sendOk, validateBody, validateQuery,
} from '../../core/http.js';
import { requireAnyPermission } from '../../auth/middleware.js';
import { txQuery, txQueryOne, withSnapshot, withTransaction } from '../../db/index.js';
import { actorFrom } from '../../core/audit.js';
import { AuthorizationError, NotFoundError, ValidationError } from '../../core/errors.js';
import { expectedUpdatedAtSchema } from '../../domain/edit-version.js';
import { sendDocumentHtml, sendDocumentPdf, sendDocumentXlsx } from '../documents/routes.js';
import { kickVendorSelectionWriteback } from '../vendor-selection-writeback/worker.js';
import { listAllowedMachines, machineScope } from './machines.js';
import { machineCost } from './cost.js';
import { ursRequiredForNewItems } from './new-item.js';
import { ursDepartments, ursItemSql, ursOutsideMaintenanceError } from './department.js';
import {
  assertUrsChangeable, loadPendingUrsLines, loadUrsView, loadUrsViews, mayEditIndentUrs, mayEditPoUrs, updateUrsById,
  upsertIndentLineUrs, upsertPoLineUrs, ursInputSchema, type UrsView,
} from './service.js';

const router = Router();

/** Rights of anyone who fills indent / PO lines (and so picks machines, suppliers in a URS). */
const LINE_EDIT_RIGHTS = ['indent.create', 'indent.edit', 'indent.adjust', 'po.create', 'po.edit', 'po.adjust'] as const;

const has = (req: Request, code: string) => Boolean(req.user && (req.user.isSuperAdmin || req.user.permissions.has(code)));

/** View (and print) rights follow the document the URS belongs to. */
function assertMayView(req: Request, view: Pick<UrsView, 'linkType'>, print = false): void {
  const base = view.linkType === 'INDENT' ? 'indent' : 'po';
  if (!has(req, `${base}.view`)) throw AuthorizationError(`You do not have permission to view this URS (${base}.view).`);
  if (print && !has(req, `${base}.print`)) {
    throw AuthorizationError(`You do not have permission to print or download this URS (${base}.print).`);
  }
}

/* ── Machines the caller may pick ─────────────────────────────────────────────────────────────────────── */

router.get(
  '/machines',
  requireAnyPermission(...LINE_EDIT_RIGHTS),
  asyncHandler(async (req, res) => {
    const result = await withSnapshot(async (tx) => {
      const scope = await machineScope(tx, req.user!);
      return { scope, machines: await listAllowedMachines(tx, scope) };
    });
    sendOk(res, result.machines, { all: result.scope.all, departmentIds: result.scope.departmentIds });
  }),
);

/* ── Supplier choice for the URS (indent raisers do not hold supplier.view: names only) ───────────────── */

const supplierQuery = z.object({
  q: z.string().trim().max(100).optional().default(''),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

router.get(
  '/suppliers',
  requireAnyPermission(...LINE_EDIT_RIGHTS, 'supplier.view'),
  validateQuery(supplierQuery),
  asyncHandler(async (_req, res) => {
    const { q, limit } = parsedQuery<z.infer<typeof supplierQuery>>(res);
    const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await withSnapshot((tx) => txQuery<{
      id: string; supplier_code: string; supplier_name: string; city: string | null; verification_status: string | null;
    }>(
      tx,
      `SELECT id, supplier_code, supplier_name, city, verification_status
         FROM suppliers
        WHERE deleted_at IS NULL AND is_active = TRUE AND verification_status IS DISTINCT FROM 'MERGED'
          AND ($1::text = '' OR supplier_name ILIKE $2 OR supplier_code ILIKE $2)
        ORDER BY (verification_status = 'VERIFIED') DESC NULLS LAST, supplier_name
        LIMIT $3`,
      [q, pattern, limit],
    ));
    sendOk(res, rows.map((r) => ({
      id: Number(r.id), supplierCode: r.supplier_code, supplierName: r.supplier_name, city: r.city,
      verificationStatus: r.verification_status,
    })));
  }),
);

/* ── Which items are new (need a URS), and the departments the URS applies to ─────────────────────────── */

const newItemsQuery = z.object({
  itemIds: csvIdArray,
  indentId: z.coerce.number().int().positive().optional(),
  poId: z.coerce.number().int().positive().optional(),
});

/**
 * The URS rule: `required` (setting urs.required_for_new_items), which of `itemIds` are new, and (owner 8-Dec-2026)
 * the departments the URS applies to: `departmentIds` / `departments` (the Maintenance department, department.ts).
 * Without itemIds it is the rule alone, which the forms read when they open.
 */
router.get(
  '/new-items',
  requireAnyPermission(...LINE_EDIT_RIGHTS, 'indent.view', 'po.view'),
  validateQuery(newItemsQuery),
  asyncHandler(async (_req, res) => {
    const query = parsedQuery<z.infer<typeof newItemsQuery>>(res);
    const ids = [...new Set((query.itemIds ?? []).slice(0, 500))];
    const rows = ids.length > 0
      ? await withSnapshot((tx) => txQuery<{ id: string | number; urs_require: boolean }>(
        tx,
        'SELECT id, COALESCE(urs_require, FALSE) AS urs_require FROM items WHERE id = ANY($1::bigint[]) AND deleted_at IS NULL',
        [ids],
      ))
      : [];
    const ursSet = new Set(rows.filter((r) => r.urs_require === true).map((r) => Number(r.id)));
    const items: Record<string, { isNew: boolean; ursRequire: boolean }> = {};
    for (const id of ids) {
      const req = ursSet.has(id);
      items[String(id)] = { isNew: req, ursRequire: req };
    }
    sendOk(res, {
      required: true,
      items,
      departmentIds: [],
      departments: [],
    });
  }),
);

/* ── URS register: every saved URS (real records) and the lines that still need one ───────────────────── */

router.get(
  '/register',
  requireAnyPermission('indent.view', 'po.view'),
  asyncHandler(async (req, res) => {
    const canIndent = has(req, 'indent.view');
    const canPo = has(req, 'po.view');
    const result = await withSnapshot(async (tx) => ({
      records: await loadUrsViews(tx, { all: true, limit: 1000 }, req.user),
      pending: await loadPendingUrsLines(tx, 500),
      required: await ursRequiredForNewItems(tx),
      departments: await ursDepartments(tx),
    }));
    const visible = <T extends { linkType: 'INDENT' | 'PO' }>(r: T) => (r.linkType === 'INDENT' ? canIndent : canPo);
    const records = result.records.filter(visible);
    const pending = result.pending.filter(visible);
    sendOk(res, { records, pending }, {
      ruleOn: result.required,
      // Owner 8-Dec-2026: the departments the URS applies to (records of others are kept, read-only).
      departmentIds: result.departments.map((d) => d.id),
      departments: result.departments,
      counts: {
        implemented: records.filter((r) => r.registerStatus === 'IMPLEMENTED').length,
        failed: records.filter((r) => r.registerStatus === 'FAILED').length,
        pending: pending.length,
      },
    });
  }),
);

/* ── Machine-wise / department-wise purchase cost (cost.ts) ───────────────────────────────────────────── */

const costQuery = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  departmentId: z.coerce.number().int().positive().optional(),
  machineId: z.coerce.number().int().positive().optional(),
  groupBy: z.enum(['machine', 'department']).default('machine'),
});

router.get(
  '/cost-analysis',
  requireAnyPermission('po.view', 'dashboard.analyze'),
  validateQuery(costQuery),
  asyncHandler(async (_req, res) => {
    const f = parsedQuery<z.infer<typeof costQuery>>(res);
    const result = await withSnapshot((tx) => machineCost(tx, f));
    sendOk(res, result.rows, {
      totals: result.totals,
      groupBy: f.groupBy,
      basis: 'Issued purchase orders (not draft / cancelled): line amount before GST and charges; received = received qty x final rate. '
        + 'Indent-sourced lines are split by consumed quantity to each indent line\'s machine; purpose columns come from the URS and may overlap.',
    });
  }),
);

/* ── URS of a document ────────────────────────────────────────────────────────────────────────────────── */

const listQuery = z.object({
  indentId: z.coerce.number().int().positive().optional(),
  poId: z.coerce.number().int().positive().optional(),
});

router.get(
  '/',
  requireAnyPermission('indent.view', 'po.view'),
  validateQuery(listQuery),
  asyncHandler(async (req, res) => {
    const query = parsedQuery<z.infer<typeof listQuery>>(res);
    if ((query.indentId == null) === (query.poId == null)) {
      throw ValidationError('Give either indentId or poId.', [{ field: 'indentId', message: 'Give either indentId or poId.' }]);
    }
    if (query.indentId != null && !has(req, 'indent.view')) throw AuthorizationError('You do not have permission to view indents (indent.view).');
    if (query.poId != null && !has(req, 'po.view')) throw AuthorizationError('You do not have permission to view purchase orders (po.view).');
    const views = await withSnapshot((tx) => loadUrsViews(tx, { indentId: query.indentId, poId: query.poId }, req.user));
    sendOk(res, views);
  }),
);

const createBody = ursInputSchema.extend({
  indentLineId: z.coerce.number().int().positive().optional(),
  poLineId: z.coerce.number().int().positive().optional(),
});

router.post(
  '/',
  requireAnyPermission(...LINE_EDIT_RIGHTS, 'indent.approve'),
  validateBody(createBody),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof createBody>;
    if ((body.indentLineId == null) === (body.poLineId == null)) {
      throw ValidationError('Give the indent line or the purchase order line the URS belongs to.', [
        { field: 'indentLineId', message: 'Give either indentLineId or poLineId.' },
      ]);
    }
    const { indentLineId, poLineId, ...input } = body;
    const id = await withTransaction(async (tx) => {
      const scope = await machineScope(tx, req.user!);
      if (indentLineId != null) {
        const h = await txQueryOne<{
          status: string; created_by: string | null; requested_by_user_id: string | null; requester_user_id: string | null;
          department_id: string | null; line_approval_status: string | null;
          indent_no: string; line_no: number; item_code: string; urs_applies: boolean; department_name: string | null;
        }>(
          tx,
          `SELECT h.status, h.created_by, h.requested_by_user_id, h.requester_user_id,
                  COALESCE(l.department_id, h.department_id) AS department_id, l.approval_status AS line_approval_status,
                  h.indent_no, l.line_no, l.item_code, ${ursItemSql('i')} AS urs_applies, d.name AS department_name
             FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
             LEFT JOIN items i ON i.id = l.item_id
             LEFT JOIN lookups d ON d.id = COALESCE(l.department_id, h.department_id)
            WHERE l.id = $1`,
          [indentLineId],
        );
        if (!h) throw NotFoundError('Indent line');
        // Owner 8-Dec-2026: said before the rights, whoever asks (department.ts).
        if (!h.urs_applies) {
          throw ursOutsideMaintenanceError({
            what: `Line ${h.line_no} (${h.item_code}) of indent ${h.indent_no}`, department: h.department_name, field: 'indentLineId',
          });
        }
        if (!mayEditIndentUrs(req.user, h, scope)) throw AuthorizationError('You may not fill the URS of this indent.');
        return (await upsertIndentLineUrs(tx, indentLineId, { input, actor: actorFrom(req), scope, mode: 'create' })).id;
      }
      const p = await txQueryOne<{
        status: string; sourced: boolean; po_no: string; line_no: number; item_code: string; urs_applies: boolean; department_name: string | null;
      }>(
        tx,
        `SELECT h.status, EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = l.id) AS sourced,
                h.po_no, l.line_no, l.item_code, ${ursItemSql('i')} AS urs_applies, d.name AS department_name
           FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id
           LEFT JOIN items i ON i.id = l.item_id
           LEFT JOIN users ru ON ru.id = h.requester_user_id
           LEFT JOIN lookups d ON d.id = COALESCE(l.machine_department_id, ru.department_id)
          WHERE l.id = $1`,
        [poLineId],
      );
      if (!p) throw NotFoundError('Purchase order line');
      if (p.sourced) {
        throw ValidationError('This purchase order line comes from an indent: fill the URS on the indent line.', [
          { field: 'poLineId', message: 'Line comes from an indent.' },
        ]);
      }
      if (!p.urs_applies) {
        throw ursOutsideMaintenanceError({
          what: `Line ${p.line_no} (${p.item_code}) of purchase order ${p.po_no}`, department: p.department_name, field: 'poLineId',
          directPo: true,
        });
      }
      if (!mayEditPoUrs(req.user, p)) throw AuthorizationError('You may not fill the URS of this purchase order.');
      return (await upsertPoLineUrs(tx, poLineId!, { input, actor: actorFrom(req), scope, mode: 'create' })).id;
    });
    kickVendorSelectionWriteback();
    sendCreated(res, await withSnapshot((tx) => loadUrsView(tx, id, req.user)));
  }),
);

/* ── One URS ──────────────────────────────────────────────────────────────────────────────────────────── */

router.get(
  '/:id',
  requireAnyPermission('indent.view', 'po.view'),
  asyncHandler(async (req, res) => {
    const view = await withSnapshot((tx) => loadUrsView(tx, idParam(req), req.user));
    assertMayView(req, view);
    sendOk(res, view);
  }),
);

const updateBody = ursInputSchema.extend({ expectedUpdatedAt: expectedUpdatedAtSchema });

router.put(
  '/:id',
  requireAnyPermission(...LINE_EDIT_RIGHTS, 'indent.approve'),
  validateBody(updateBody),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const { expectedUpdatedAt, ...input } = req.body as z.infer<typeof updateBody>;
    await withTransaction(async (tx) => {
      const view = await loadUrsView(tx, id, req.user);
      // Owner 8-Dec-2026: another department's URS is a record, never changed (422, department.ts).
      await assertUrsChangeable(tx, id);
      if (!view.mayEdit) throw AuthorizationError(`You may not change URS ${view.ursNo}.`);
      const scope = await machineScope(tx, req.user!);
      await updateUrsById(tx, id, { input, actor: actorFrom(req), scope, expectedUpdatedAt });
    });
    kickVendorSelectionWriteback();
    sendOk(res, await withSnapshot((tx) => loadUrsView(tx, id, req.user)));
  }),
);

/* ── Printable URS (document kind 'urs') ──────────────────────────────────────────────────────────────── */

async function viewFor(req: Request, print: boolean): Promise<UrsView> {
  const view = await withSnapshot((tx) => loadUrsView(tx, idParam(req), req.user));
  assertMayView(req, view, print);
  return view;
}

router.get(
  '/:id/print-view',
  requireAnyPermission('indent.view', 'po.view'),
  asyncHandler(async (req, res) => {
    const view = await viewFor(req, false);
    await sendDocumentHtml(res, 'urs', view.id);
  }),
);

router.get(
  '/:id/pdf',
  requireAnyPermission('indent.print', 'po.print'),
  asyncHandler(async (req, res) => {
    const view = await viewFor(req, true);
    await sendDocumentPdf(req, res, 'urs', view.id);
  }),
);

router.get(
  '/:id/xlsx',
  requireAnyPermission('indent.print', 'po.print'),
  asyncHandler(async (req, res) => {
    const view = await viewFor(req, true);
    await sendDocumentXlsx(req, res, 'urs', view.id);
  }),
);

export default router;
