/**
 * Supporting masters — PO Type, Indent Type, Cost Centre, Department, Item Type,
 * Main Group, Sub Main Group, UOM, Currency, Payment Terms (SRS §7.3, ADR-014).
 *
 * One table with a `category` discriminator backs every master-driven dropdown in
 * the product, so there is one CRUD implementation rather than ten copies.
 *
 * NOTHING in the frontend hard-codes these values (build brief §53) — every select
 * in the UI is populated from `GET /lookups/:category` or `GET /lookups/options`.
 *
 * Document types (owner directive, 2026-12-01 evening):
 *  - INDENT_TYPE comes from Item Master column L (domain/item-master-indent-types.ts). The sync
 *    switches its entries on and off; here it cannot be created, switched on/off, renamed or
 *    deleted (409) — its description and sort order stay editable.
 *  - A PO's type is its indents' Indent Type (purchase_order_headers.indent_type_id). PO_TYPE is
 *    retired: hidden from Supporting Masters (categories: retired), never created (409), but its
 *    rows stay readable for the legacy po_type_id of older POs.
 *  - GRN_TYPE stays: it names the store's GRN series; a PO-based GRN's type is derived from its
 *    POs' Indent Type.
 */
import { Router } from 'express';
import { z } from 'zod';
import { toShortUom } from '../../domain/uom.js';
import { query, queryOne, execute, withTransaction, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam,
} from '../../core/http.js';
import { NotFoundError, ConflictError, ValidationError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { appCache, CACHE_NS, invalidateLookupCache } from '../../core/cache.js';
import { listItemMasterIndentTypes } from '../../domain/item-master-indent-types.js';
import { itemTypeRule } from '../../domain/indent-item-type.js';
import { listEmployees } from '../../domain/employees.js';

const router = Router();

export const LOOKUP_CATEGORIES = [
  'DEPARTMENT', 'COST_CENTRE', 'ITEM_TYPE', 'MAIN_GROUP', 'SUB_MAIN_GROUP',
  'UOM', 'INDENT_TYPE', 'PO_TYPE', 'CURRENCY', 'PAYMENT_TERMS', 'STATE', 'CITY',
  'GRN_TYPE', 'PACKING_TYPE', 'LOCATION', 'MACHINE',
] as const;
export type LookupCategory = (typeof LOOKUP_CATEGORIES)[number];

const CATEGORY_LABELS: Record<LookupCategory, { singular: string; plural: string }> = {
  DEPARTMENT: { singular: 'Department', plural: 'Departments' },
  COST_CENTRE: { singular: 'Cost Centre', plural: 'Cost Centres' },
  ITEM_TYPE: { singular: 'Item Type', plural: 'Item Types' },
  MAIN_GROUP: { singular: 'Main Group', plural: 'Main Groups' },
  SUB_MAIN_GROUP: { singular: 'Sub Main Group', plural: 'Sub Main Groups' },
  UOM: { singular: 'Unit of Measure', plural: 'Units of Measure' },
  INDENT_TYPE: { singular: 'Indent Type', plural: 'Indent Types' },
  PO_TYPE: { singular: 'PO Type', plural: 'PO Types' },
  CURRENCY: { singular: 'Currency', plural: 'Currencies' },
  PAYMENT_TERMS: { singular: 'Payment Terms', plural: 'Payment Terms' },
  STATE: { singular: 'State', plural: 'States' },
  CITY: { singular: 'City', plural: 'Cities' },
  GRN_TYPE: { singular: 'GRN Type', plural: 'GRN Types' },
  PACKING_TYPE: { singular: 'Packing Type', plural: 'Packing Types' },
  LOCATION: { singular: 'Location', plural: 'Locations' },
  MACHINE: { singular: 'Machine', plural: 'Machines' },
};

/** Categories whose values may carry a parent (cascading dropdowns). */
const PARENT_OF: Partial<Record<LookupCategory, LookupCategory>> = {
  SUB_MAIN_GROUP: 'MAIN_GROUP',
  CITY: 'STATE',
  // A Machine belongs to one Department, so the requisition form's Machine
  // dropdown can filter to the requester's own department (Requisition, tab 4).
  MACHINE: 'DEPARTMENT',
};

const categorySchema = z.enum(LOOKUP_CATEGORIES);

/** Categories kept only for the records that carry them: hidden from Supporting Masters, never created. */
const RETIRED: ReadonlySet<LookupCategory> = new Set(['PO_TYPE']);

const COLUMN_L_ONLY = 'Indent Types come from Item Master column L: add or correct the type in that column, '
  + 'and the next Item Master sync brings it in. Only the description and sort order can be changed here.';
const PO_TYPE_RETIRED = "PO Type is retired: a purchase order's type is the Indent Type of its indents. "
  + 'Older PO Types stay readable on the orders that carry them.';

/** Which master tables reference a lookup — used to protect in-use values. */
const REFERENCES: { table: string; column: string; label: string }[] = [
  { table: 'items', column: 'item_type_id', label: 'items' },
  { table: 'items', column: 'department_id', label: 'items' },
  { table: 'items', column: 'cost_centre_id', label: 'items' },
  { table: 'items', column: 'main_group_id', label: 'items' },
  { table: 'items', column: 'sub_main_group_id', label: 'items' },
  { table: 'items', column: 'indent_type_id', label: 'items' },
  { table: 'items', column: 'uom_id', label: 'items' },
  { table: 'purchase_indent_headers', column: 'indent_type_id', label: 'purchase indents' },
  { table: 'purchase_indent_headers', column: 'department_id', label: 'purchase indents' },
  { table: 'purchase_indent_headers', column: 'cost_centre_id', label: 'purchase indents' },
  { table: 'purchase_indent_lines', column: 'uom_id', label: 'indent lines' },
  { table: 'purchase_order_headers', column: 'po_type_id', label: 'purchase orders' },
  { table: 'purchase_order_headers', column: 'indent_type_id', label: 'purchase orders' },
  { table: 'purchase_order_lines', column: 'uom_id', label: 'purchase order lines' },
  // Machine on indent / PO lines and URS forms (migration 148).
  { table: 'purchase_indent_lines', column: 'machine_id', label: 'indent lines' },
  { table: 'purchase_indent_lines', column: 'machine_department_id', label: 'indent lines' },
  { table: 'purchase_order_lines', column: 'machine_id', label: 'purchase order lines' },
  { table: 'purchase_order_lines', column: 'machine_department_id', label: 'purchase order lines' },
  { table: 'urs_forms', column: 'machine_id', label: 'URS forms' },
  { table: 'urs_forms', column: 'machine_department_id', label: 'URS forms' },
  { table: 'urs_forms', column: 'supplier1_uom_id', label: 'URS forms' },
  { table: 'urs_forms', column: 'supplier2_uom_id', label: 'URS forms' },
  { table: 'grn_headers', column: 'indent_type_id', label: 'GRNs' },
  { table: 'grn_headers', column: 'grn_type_id', label: 'GRNs' },
  { table: 'grn_lines', column: 'uom_id', label: 'GRN lines' },
  { table: 'users', column: 'department_id', label: 'users' },
  { table: 'lookups', column: 'parent_id', label: 'sub-groups' },
];

async function countReferences(id: number): Promise<{ total: number; where: string[] }> {
  const where: string[] = [];
  let total = 0;
  for (const ref of REFERENCES) {
    const row = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM ${ref.table} WHERE ${ref.column} = $1`,
      [id],
    );
    const n = Number(row?.n ?? 0);
    if (n > 0) {
      total += n;
      if (!where.includes(ref.label)) where.push(ref.label);
    }
  }
  return { total, where };
}

/* ── GET /lookups/categories — catalogue for the admin UI ───────────────────── */

router.get(
  '/categories',
  requirePermission('lookup.view'),
  asyncHandler(async (_req, res) => {
    const counts = await query<{ category: string; n: string; active: string }>(
      `SELECT category, COUNT(*) AS n, COUNT(*) FILTER (WHERE is_active) AS active
         FROM lookups WHERE deleted_at IS NULL GROUP BY category`,
    );
    const map = new Map(counts.map((c) => [c.category, c]));
    sendOk(
      res,
      LOOKUP_CATEGORIES.map((c) => ({
        category: c,
        label: CATEGORY_LABELS[c].plural,
        singular: CATEGORY_LABELS[c].singular,
        parentCategory: PARENT_OF[c] ?? null,
        total: Number(map.get(c)?.n ?? 0),
        active: Number(map.get(c)?.active ?? 0),
        retired: RETIRED.has(c),
        // INDENT_TYPE is maintained by the Item Master sync from column L (read-only here).
        source: c === 'INDENT_TYPE' ? 'ITEM_MASTER_COLUMN_L' : null,
      })),
    );
  }),
);

/* ── GET /lookups/options — every dropdown source in one call ───────────────── */
/* The frontend fetches this once and caches it, so no screen ever hard-codes a
   dropdown and no screen makes ten round-trips to render a form.               */

router.get(
  '/options',
  asyncHandler(async (_req, res) => {
    const grouped = await appCache.getOrSet(
      'lookups:options',
      async () => {
        const rows = await query<{
          id: number; category: string; code: string; name: string; parent_id: number | null; extra: Record<string, unknown> | null;
        }>(
          `SELECT id, category, code, name, parent_id, extra
             FROM lookups
            WHERE deleted_at IS NULL AND is_active = TRUE
            ORDER BY category, sort_order, name`,
        );

        const out: Record<string, { id: number; code: string; name: string; parentId: number | null; extra?: Record<string, unknown> | null }[]> = {};
        for (const c of LOOKUP_CATEGORIES) out[c] = [];
        for (const r of rows) {
          const isUom = r.category === 'UOM';
          (out[r.category] ??= []).push({
            id: Number(r.id),
            code: isUom ? toShortUom(r.code) : r.code,
            name: isUom ? toShortUom(r.name || r.code) : r.name,
            parentId: r.parent_id === null ? null : Number(r.parent_id),
            extra: r.extra ?? null,
          });
        }
        return out;
      },
      15 * 60 * 1000,
      CACHE_NS.LOOKUPS,
    );
    sendOk(res, grouped, { generatedAt: new Date().toISOString() });
  }),
);

/* ── GET /lookups/employees, /lookups/users — the shared employee list ───────────────────────
 * Owner, 2-Dec: every Employee / Requested By / HOD picker and filter reads ONE source of unique
 * employees (domain/employees.ts): /employees is the whole list, active first (filters over
 * historical documents); /users its active part (forms). The former /requesters list, which
 * added each sheet-typed name again under a made-up negative id, is gone: nothing read it. */

router.get(
  '/employees',
  asyncHandler(async (_req, res) => {
    sendOk(res, await listEmployees(), { generatedAt: new Date().toISOString() });
  }),
);

router.get(
  '/users',
  asyncHandler(async (_req, res) => {
    const active = (await listEmployees()).filter((e) => e.isActive);
    sendOk(res, active, { generatedAt: new Date().toISOString() });
  }),
);

/* ── GET /lookups/:category — paginated list ────────────────────────────────── */

const listSchema = listQuerySchema.extend({
  isActive: z.enum(['true', 'false']).optional(),
  parentId: z.coerce.number().int().positive().optional(),
});

const SORTABLE: Record<string, string> = {
  name: 'l.name',
  code: 'l.code',
  sortOrder: 'l.sort_order',
  createdAt: 'l.created_at',
  updatedAt: 'l.updated_at',
};

/* ── GET /lookups/indent-types/item-master — the Indent Type dropdown ──────────────────────
 * Exactly the distinct Indent Types Item Master column L gives active items, with item counts
 * (domain/item-master-indent-types.ts). `?withHistory=true` adds the types documents carry that
 * column L no longer gives — indents, and the POs and GRNs whose type is their indents' type —
 * for list filters over historical documents (never offered for a new indent). `itemTypeRule`
 * says how the indent form treats unclassified items. Registered before /:category so it is not
 * read as one. */

const itemMasterTypesQuery = z.object({ withHistory: z.enum(['true', 'false']).optional() });

router.get(
  '/indent-types/item-master',
  validateQuery(itemMasterTypesQuery),
  asyncHandler(async (_req, res) => {
    const withHistory = parsedQuery<z.infer<typeof itemMasterTypesQuery>>(res).withHistory === 'true';
    const result = await appCache.getOrSet(
      `items:indent-types:item-master:${withHistory ? 'history' : 'current'}`,
      async () => {
        const { summary, rule } = await withTransaction(async (tx) => ({
          summary: await listItemMasterIndentTypes(tx), rule: await itemTypeRule(tx),
        }));
        let history: Array<{ id: number; code: string; name: string; indentCount: number; documentCount: number }> = [];
        if (withHistory) {
          const current = new Set(summary.types.map((t) => t.id));
          const rows = await query<{ id: number; code: string; name: string; indent_count: string; document_count: string }>(
            `SELECT l.id, l.code, btrim(l.name) AS name,
                    count(*) FILTER (WHERE d.kind = 'INDENT') AS indent_count, count(*) AS document_count
               FROM (SELECT 'INDENT' AS kind, indent_type_id AS type_id FROM purchase_indent_headers
                     UNION ALL SELECT 'PO', COALESCE(indent_type_id, po_type_id) FROM purchase_order_headers
                     UNION ALL SELECT 'GRN', indent_type_id FROM grn_headers) d
               JOIN lookups l ON l.id = d.type_id
              WHERE l.deleted_at IS NULL
              GROUP BY l.id, l.code, l.name
              ORDER BY upper(btrim(l.name)), l.id`,
          );
          history = rows
            .filter((r) => !current.has(Number(r.id)))
            .map((r) => ({
              id: Number(r.id), code: r.code, name: r.name,
              indentCount: Number(r.indent_count), documentCount: Number(r.document_count),
            }));
        }
        return { ...summary, history, itemTypeRule: rule };
      },
      5 * 60 * 1000,
      CACHE_NS.ITEMS,
    );
    sendOk(res, result.types, {
      generatedAt: new Date().toISOString(),
      source: 'ITEM_MASTER_COLUMN_L',
      activeItems: result.activeItems,
      classifiedItems: result.classifiedItems,
      unclassifiedItems: result.unclassifiedItems,
      itemTypeRule: result.itemTypeRule,
      history: result.history,
    });
  }),
);

router.get(
  '/:category',
  requirePermission('lookup.view'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const parsedCategory = categorySchema.safeParse(req.params.category?.toUpperCase());
    if (!parsedCategory.success) throw NotFoundError('Master category');
    const category = parsedCategory.data;
    const q = parsedQuery<z.infer<typeof listSchema>>(res);

    const b = new SqlBuilder();
    b.addRaw('l.deleted_at IS NULL');
    b.add('l.category = ?', category);
    if (q.isActive) b.addRaw(`l.is_active = ${q.isActive === 'true' ? 'TRUE' : 'FALSE'}`);
    b.add('l.parent_id = ?', q.parentId);
    if (q.search) {
      const term = `%${q.search.toLowerCase()}%`;
      const p1 = b.push(term);
      b.addRaw(`(lower(l.name) LIKE ${p1} OR lower(l.code) LIKE ${p1} OR lower(l.description) LIKE ${p1})`);
    }

    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM lookups l ${b.where()}`,
      b.params,
    );
    const total = Number(totalRow?.n ?? 0);

    const order = resolveSort(q, SORTABLE, 'sortOrder');
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));

    const rows = await query(
      `SELECT l.id, l.category, l.code, l.name, l.description, l.parent_id,
              p.name AS parent_name, l.sort_order, l.is_active, l.is_system,
              l.extra, l.created_at, l.updated_at
         FROM lookups l
         LEFT JOIN lookups p ON p.id = l.parent_id
         ${b.where()}
        ORDER BY ${order}, l.name ASC
        LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );

    sendPage(res, rows, total, q.page, q.pageSize, {
      category,
      label: CATEGORY_LABELS[category].plural,
      parentCategory: PARENT_OF[category] ?? null,
    });
  }),
);

/* ── POST /lookups/:category ────────────────────────────────────────────────── */

const upsertSchema = z.object({
  code: z.string().trim().min(1, 'Code is required.').max(50),
  name: z.string().trim().min(1, 'Name is required.').max(200),
  description: z.string().trim().max(500).default(''),
  parentId: z.coerce.number().int().positive().nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(99999).default(0),
  isActive: z.boolean().default(true),
});

async function assertParentValid(category: LookupCategory, parentId: number | null | undefined): Promise<void> {
  const expected = PARENT_OF[category];
  if (!expected) return;
  if (parentId === null || parentId === undefined) return;
  const parent = await queryOne<{ category: string }>(
    'SELECT category FROM lookups WHERE id = $1 AND deleted_at IS NULL',
    [parentId],
  );
  if (!parent) throw ValidationError('The selected parent does not exist.', [{ field: 'parentId', message: 'Not found.' }]);
  if (parent.category !== expected) {
    throw ValidationError(
      `A ${CATEGORY_LABELS[category].singular} must belong to a ${CATEGORY_LABELS[expected].singular}.`,
      [{ field: 'parentId', message: `Must be a ${CATEGORY_LABELS[expected].singular}.` }],
    );
  }
}

router.post(
  '/:category',
  requirePermission('lookup.create'),
  validateBody(upsertSchema),
  asyncHandler(async (req, res) => {
    const parsedCategory = categorySchema.safeParse(req.params.category?.toUpperCase());
    if (!parsedCategory.success) throw NotFoundError('Master category');
    const category = parsedCategory.data;
    const body = req.body as z.infer<typeof upsertSchema>;
    // Owner directive 2026-12-01: Indent Types only come from Item Master column L; PO Type is retired.
    if (category === 'INDENT_TYPE') throw ConflictError(COLUMN_L_ONLY);
    if (RETIRED.has(category)) throw ConflictError(PO_TYPE_RETIRED);

    await assertParentValid(category, body.parentId);

    const created = await withTransaction(async (tx) => {
      const row = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO lookups (category, code, name, description, parent_id, sort_order, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
        [category, body.code, body.name, body.description, body.parentId ?? null,
         body.sortOrder, body.isActive, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'lookup', entityId: row?.id,
        entityLabel: `${CATEGORY_LABELS[category].singular}: ${body.name}`, after: { category, ...body },
      });
      return row;
    });

    const full = await queryOne('SELECT * FROM lookups WHERE id = $1', [created?.id]);
    invalidateLookupCache();
    appCache.invalidateNamespace(CACHE_NS.ITEMS); // p4-itype: the Item Master Indent Type list carries lookup names
    sendCreated(res, full);
  }),
);

/* ── PUT /lookups/:category/:id ─────────────────────────────────────────────── */

router.put(
  '/:category/:id',
  requirePermission('lookup.edit'),
  validateBody(upsertSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof upsertSchema>;

    const before = await queryOne<{ category: string; code: string; name: string; is_system: boolean; is_active: boolean }>(
      'SELECT * FROM lookups WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    if (!before) throw NotFoundError('Master value');

    const category = before.category as LookupCategory;
    // Column L decides an Indent Type's name and whether it is on (the sync aligns it every run).
    if (category === 'INDENT_TYPE'
      && (body.name !== before.name.trim() || body.code.toUpperCase() !== before.code.trim().toUpperCase()
        || body.isActive !== before.is_active)) {
      throw ConflictError(COLUMN_L_ONLY);
    }
    await assertParentValid(category, body.parentId);
    if (body.parentId === id) {
      throw ValidationError('A value cannot be its own parent.', [{ field: 'parentId', message: 'Invalid parent.' }]);
    }

    // System values (standard units, currencies) keep their code; the label may be edited.
    const code = before.is_system ? before.code : body.code;

    await withTransaction(async (tx) => {
      await tx.query(
        `UPDATE lookups
            SET code = $2, name = $3, description = $4, parent_id = $5,
                sort_order = $6, is_active = $7, updated_at = now(), updated_by = $8
          WHERE id = $1`,
        [id, code, body.name, body.description, body.parentId ?? null,
         body.sortOrder, body.isActive, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'lookup', entityId: id,
        entityLabel: `${CATEGORY_LABELS[category].singular}: ${body.name}`,
        before, after: { ...body, code },
      });
    });

    invalidateLookupCache();
    appCache.invalidateNamespace(CACHE_NS.ITEMS); // p4-itype: the Item Master Indent Type list carries lookup names
    sendOk(res, await queryOne('SELECT * FROM lookups WHERE id = $1', [id]));
  }),
);

/* ── DELETE /lookups/:category/:id ──────────────────────────────────────────── */
/* Soft delete when unreferenced; deactivate (never orphan history) when in use —
   SRS §20 "use soft delete for master records that have historical dependencies". */

router.delete(
  '/:category/:id',
  requirePermission('lookup.delete'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const before = await queryOne<{ category: string; name: string; is_system: boolean; is_active: boolean }>(
      'SELECT * FROM lookups WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    if (!before) throw NotFoundError('Master value');
    // The Item Master sync switches Indent Types on and off from column L and never deletes one.
    if (before.category === 'INDENT_TYPE') throw ConflictError(COLUMN_L_ONLY);
    if (before.is_system) {
      throw ConflictError('Standard system values cannot be deleted. You can deactivate them instead.');
    }

    const refs = await countReferences(id);

    const result = await withTransaction(async (tx) => {
      if (refs.total > 0) {
        await tx.query(
          'UPDATE lookups SET is_active = FALSE, updated_at = now(), updated_by = $2 WHERE id = $1',
          [id, req.user!.id],
        );
        await auditIn(tx, {
          actor: actorFrom(req), action: 'UPDATE', entity: 'lookup', entityId: id,
          entityLabel: before.name, before, after: { ...before, is_active: false },
          message: `Deactivated instead of deleted — referenced by ${refs.total} record(s)`,
        });
        return {
          deleted: false,
          message:
            `"${before.name}" is used by ${refs.total} record(s) in ${refs.where.join(', ')}, ` +
            `so it has been deactivated rather than deleted. It will no longer appear in dropdowns, ` +
            `and existing records keep their history.`,
        };
      }
      await tx.query(
        'UPDATE lookups SET deleted_at = now(), is_active = FALSE, updated_by = $2 WHERE id = $1',
        [id, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'DELETE', entity: 'lookup', entityId: id,
        entityLabel: before.name, before,
      });
      return { deleted: true, message: `"${before.name}" has been deleted.` };
    });

    invalidateLookupCache();
    appCache.invalidateNamespace(CACHE_NS.ITEMS); // p4-itype: the Item Master Indent Type list carries lookup names
    sendOk(res, result);
  }),
);

/* ── GET /lookups/:category/:id/usage — what would break ────────────────────── */

router.get(
  '/:category/:id/usage',
  requirePermission('lookup.view'),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const refs = await countReferences(id);
    sendOk(res, { referenceCount: refs.total, referencedIn: refs.where, canDelete: refs.total === 0 });
  }),
);

export default router;
