/**
 * Supporting Master > Terms & Conditions (migration 078, owner directive 2026-12-01).
 *
 *   /terms/types                  the terms types (print groups and their order)
 *   /terms                        the master: list, create, edit, deactivate, change history
 *   /terms/options                active terms by type, for the PO form and the supplier picker
 *   /terms/resolve?supplierId=    what a new PO for that supplier starts with
 *   /terms/suppliers/:supplierId  the supplier's own terms (they win over the defaults)
 *
 * Viewing needs terms.view; maintaining needs terms.manage, or system.admin (owner decision). Terms
 * are deactivated, never deleted, and every change is audited. Purchase orders keep their own copy
 * of their terms, so nothing here ever changes an existing order.
 */
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, getDatabase, SqlBuilder, type Queryable } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery,
  parsedQuery, listQuerySchema, resolveSort, offsetOf, idParam, csvIdArray,
} from '../../core/http.js';
import { AuthorizationError, BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { hasPermission, requireAnyPermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { resolvePoTerms } from './po-terms.js';

const router = Router();

/** terms.manage, or system.admin (owner decision 2026-12-01). */
const requireManage: RequestHandler = (req, _res, next) => {
  if (hasPermission(req, 'terms.manage') || hasPermission(req, 'system.admin')) return next();
  next(AuthorizationError('Maintaining the Terms & Conditions master needs the terms.manage right.'));
};
const MANAGE = ['terms.manage', 'system.admin'];
const requireView = requireAnyPermission('terms.view', ...MANAGE);
/** The PO form reads the options and the resolution with its own rights. */
const requireViewOrPo = requireAnyPermission('terms.view', 'po.view', 'po.create', 'po.edit', ...MANAGE);

/* ── Types ───────────────────────────────────────────────────────────────────────────────────── */

router.get(
  '/types',
  requireViewOrPo,
  asyncHandler(async (_req, res) => {
    sendOk(res, await query(
      `SELECT t.id, t.code, t.name, t.sort_order, t.allow_multiple, t.is_required, t.is_active, t.is_system, t.updated_at,
              (SELECT COUNT(*) FROM terms_conditions c WHERE c.terms_type_id = t.id)::int AS term_count,
              (SELECT COUNT(*) FROM terms_conditions c WHERE c.terms_type_id = t.id AND c.is_active)::int AS active_count
         FROM terms_types t ORDER BY t.sort_order, t.name`,
    ));
  }),
);

const typeSchema = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,40}$/, '2 to 40 capital letters, digits or _.'),
  name: z.string().trim().min(1, 'Enter the name printed on the PO.').max(120),
  sortOrder: z.coerce.number().int().min(0).max(99999),
  allowMultiple: z.boolean().default(true),
  isRequired: z.boolean().default(false),
  isActive: z.boolean().default(true),
});
type TypeBody = z.infer<typeof typeSchema>;

interface TypeDb { id: number; code: string; name: string; sort_order: number; allow_multiple: boolean; is_required: boolean; is_active: boolean; is_system: boolean }
const typeAudit = (t: Pick<TypeDb, 'code' | 'name' | 'sort_order' | 'allow_multiple' | 'is_required' | 'is_active'>) => ({
  code: t.code, name: t.name, sortOrder: Number(t.sort_order), allowMultiple: t.allow_multiple, isRequired: t.is_required, isActive: t.is_active,
});

async function assertTypeUnique(body: TypeBody, id: number | null): Promise<void> {
  const clash = await queryOne<{ code: string; name: string }>(
    `SELECT code, name FROM terms_types WHERE (upper(code) = upper($1) OR lower(btrim(name)) = lower(btrim($2))) AND id IS DISTINCT FROM $3 LIMIT 1`,
    [body.code, body.name, id],
  );
  if (clash) throw ConflictError(`A terms type with this code or name already exists (${clash.code}: ${clash.name}).`);
}

router.post(
  '/types',
  requireManage,
  validateBody(typeSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as TypeBody;
    await assertTypeUnique(body, null);
    const row = await withTransaction(async (tx) => {
      const t = await txQueryOne<TypeDb>(
        tx,
        `INSERT INTO terms_types (code, name, sort_order, allow_multiple, is_required, is_active, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`,
        [body.code, body.name, body.sortOrder, body.allowMultiple, body.isRequired, body.isActive, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'terms_type', entityId: t!.id, entityLabel: t!.name, after: typeAudit(t!),
      });
      return t;
    });
    sendCreated(res, row);
  }),
);

router.put(
  '/types/:id',
  requireManage,
  validateBody(typeSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as TypeBody;
    const before = await queryOne<TypeDb>('SELECT * FROM terms_types WHERE id = $1', [id]);
    if (!before) throw NotFoundError('Terms type');
    // A seeded type keeps its code (Payment Terms feeds the PO's payment_terms); its label may change.
    const code = before.is_system ? before.code : body.code;
    await assertTypeUnique({ ...body, code }, id);
    const row = await withTransaction(async (tx) => {
      const t = await txQueryOne<TypeDb>(
        tx,
        `UPDATE terms_types SET code = $2, name = $3, sort_order = $4, allow_multiple = $5, is_required = $6, is_active = $7,
                updated_at = now(), updated_by = $8
          WHERE id = $1 RETURNING *`,
        [id, code, body.name, body.sortOrder, body.allowMultiple, body.isRequired, body.isActive, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'terms_type', entityId: id, entityLabel: t!.name,
        before: typeAudit(before), after: typeAudit(t!),
      });
      return t;
    });
    sendOk(res, row);
  }),
);

/* ── Options and resolution (PO form, supplier picker) ───────────────────────────────────────── */

router.get(
  '/options',
  requireViewOrPo,
  asyncHandler(async (_req, res) => {
    const types = await query<{ id: number; code: string; name: string; sort_order: number; allow_multiple: boolean; is_required: boolean }>(
      'SELECT id, code, name, sort_order, allow_multiple, is_required FROM terms_types WHERE is_active ORDER BY sort_order, name',
    );
    const terms = await query<{
      id: number; code: string; terms_type_id: number; description: string; is_default: boolean;
      is_incomplete: boolean; needs_review: boolean; review_note: string; version: number;
    }>(
      `SELECT id, code, terms_type_id, description, is_default, is_incomplete, needs_review, review_note, version
         FROM terms_conditions WHERE is_active ORDER BY sort_order, id`,
    );
    sendOk(res, types.map((t) => ({
      id: Number(t.id), code: t.code, name: t.name, sortOrder: Number(t.sort_order),
      allowMultiple: t.allow_multiple, isRequired: t.is_required,
      terms: terms.filter((c) => Number(c.terms_type_id) === Number(t.id)).map((c) => ({
        id: Number(c.id), code: c.code, text: c.description, isDefault: c.is_default,
        isIncomplete: c.is_incomplete, needsReview: c.needs_review, reviewNote: c.review_note, version: Number(c.version),
      })),
    })));
  }),
);

router.get(
  '/resolve',
  requireViewOrPo,
  validateQuery(z.object({ supplierId: z.coerce.number().int().positive().optional() })),
  asyncHandler(async (_req, res) => {
    const { supplierId } = parsedQuery<{ supplierId?: number }>(res);
    sendOk(res, await resolvePoTerms(await getDatabase(), supplierId ?? null));
  }),
);

/* ── Supplier-specific terms ─────────────────────────────────────────────────────────────────── */

async function supplierTerms(supplierId: number) {
  return query<{ term_id: number; code: string; description: string; terms_type_id: number; type_name: string; is_active: boolean; is_incomplete: boolean; sort_order: number }>(
    `SELECT c.id AS term_id, c.code, c.description, c.terms_type_id, t.name AS type_name, c.is_active, c.is_incomplete, st.sort_order
       FROM supplier_terms st JOIN terms_conditions c ON c.id = st.term_id JOIN terms_types t ON t.id = c.terms_type_id
      WHERE st.supplier_id = $1
      ORDER BY t.sort_order, t.name, st.sort_order, st.id`,
    [supplierId],
  );
}

async function loadSupplier(supplierId: number) {
  const s = await queryOne<{ id: number; supplier_code: string; supplier_name: string; payment_terms: string }>(
    'SELECT id, supplier_code, supplier_name, payment_terms FROM suppliers WHERE id = $1 AND deleted_at IS NULL', [supplierId],
  );
  if (!s) throw NotFoundError('Supplier');
  return s;
}

router.get(
  '/suppliers/:supplierId',
  requireAnyPermission('terms.view', 'supplier.view', ...MANAGE),
  asyncHandler(async (req, res) => {
    const supplierId = idParam(req, 'supplierId');
    const s = await loadSupplier(supplierId);
    sendOk(res, {
      supplierId, supplierName: s.supplier_name, paymentTerms: s.payment_terms,
      terms: await supplierTerms(supplierId),
      // What a new PO for this supplier starts with: its own terms, else the defaults, per type.
      resolved: await resolvePoTerms(await getDatabase(), supplierId),
    });
  }),
);

router.put(
  '/suppliers/:supplierId',
  requireManage,
  validateBody(z.object({ termIds: z.array(z.coerce.number().int().positive()).max(200) })),
  asyncHandler(async (req, res) => {
    const supplierId = idParam(req, 'supplierId');
    const { termIds } = req.body as { termIds: number[] };
    const s = await loadSupplier(supplierId);
    if (new Set(termIds).size !== termIds.length) throw ValidationError('A term is listed twice.', [{ field: 'termIds', message: 'Listed twice.' }]);

    await withTransaction(async (tx) => {
      const terms = termIds.length === 0 ? [] : await txQuery<{ id: number; code: string; is_active: boolean; type_active: boolean; terms_type_id: number; type_name: string; allow_multiple: boolean }>(
        tx,
        `SELECT c.id, c.code, c.is_active, t.is_active AS type_active, c.terms_type_id, t.name AS type_name, t.allow_multiple
           FROM terms_conditions c JOIN terms_types t ON t.id = c.terms_type_id WHERE c.id = ANY($1)`,
        [termIds],
      );
      const missing = termIds.filter((id) => !terms.some((c) => Number(c.id) === id));
      if (missing.length > 0) throw ValidationError(`These terms do not exist: ${missing.join(', ')}.`, [{ field: 'termIds', message: 'Not found.' }]);
      const inactive = terms.filter((c) => !c.is_active || !c.type_active).map((c) => c.code);
      if (inactive.length > 0) throw BusinessRuleError(`These terms are inactive and cannot be assigned: ${inactive.join(', ')}.`);
      const perType = new Map<number, typeof terms>();
      for (const c of terms) (perType.get(Number(c.terms_type_id)) ?? perType.set(Number(c.terms_type_id), []).get(Number(c.terms_type_id))!).push(c);
      for (const list of perType.values()) {
        if (list.length > 1 && !list[0]!.allow_multiple) {
          throw BusinessRuleError(`${list[0]!.type_name} takes one term per supplier; ${list.map((c) => c.code).join(', ')} were given.`);
        }
      }

      const before = (await txQuery<{ code: string }>(
        tx, 'SELECT c.code FROM supplier_terms st JOIN terms_conditions c ON c.id = st.term_id WHERE st.supplier_id = $1 ORDER BY st.sort_order, st.id', [supplierId],
      )).map((r) => r.code);
      await tx.query('DELETE FROM supplier_terms WHERE supplier_id = $1', [supplierId]);
      for (const [i, termId] of termIds.entries()) {
        await tx.query(
          'INSERT INTO supplier_terms (supplier_id, term_id, sort_order, created_by) VALUES ($1, $2, $3, $4)',
          [supplierId, termId, (i + 1) * 10, req.user!.id],
        );
      }
      const after = termIds.map((id) => terms.find((c) => Number(c.id) === id)!.code);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'supplier_terms', entityId: supplierId,
        entityLabel: `${s.supplier_name} (${s.supplier_code})`, before: { terms: before }, after: { terms: after },
      });
    });
    sendOk(res, { supplierId, terms: await supplierTerms(supplierId) });
  }),
);

/* ── The master ──────────────────────────────────────────────────────────────────────────────── */

const listSchema = listQuerySchema.extend({
  typeId: csvIdArray,
  isActive: z.enum(['true', 'false']).optional(),
  isDefault: z.enum(['true', 'false']).optional(),
  /** incomplete: text cut off in the source list; review: flagged for review; attention: either. */
  flag: z.enum(['incomplete', 'review', 'attention']).optional(),
});

const SORTABLE: Record<string, string> = {
  code: 'c.code', type: 't.sort_order', sortOrder: 'c.sort_order', text: 'c.description', updatedAt: 'c.updated_at',
};

const TERM_SELECT = `
  SELECT c.id, c.code, c.terms_type_id, t.name AS type_name, t.code AS type_code, t.sort_order AS type_sort_order,
         c.description, c.is_default, c.sort_order, c.is_active, c.is_incomplete, c.needs_review, c.review_note,
         c.version, c.created_at, c.updated_at, u.employee_name AS updated_by_name,
         (SELECT COUNT(*) FROM supplier_terms st WHERE st.term_id = c.id)::int AS supplier_count,
         (SELECT COUNT(DISTINCT pt.po_id) FROM purchase_order_terms pt WHERE pt.term_id = c.id)::int AS po_count
    FROM terms_conditions c
    JOIN terms_types t ON t.id = c.terms_type_id
    LEFT JOIN users u ON u.id = COALESCE(c.updated_by, c.created_by)`;

router.get(
  '/',
  requireView,
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = new SqlBuilder();
    b.addIn('c.terms_type_id', q.typeId);
    if (q.isActive) b.addRaw(`c.is_active = ${q.isActive === 'true' ? 'TRUE' : 'FALSE'}`);
    if (q.isDefault) b.addRaw(`c.is_default = ${q.isDefault === 'true' ? 'TRUE' : 'FALSE'}`);
    if (q.flag === 'incomplete') b.addRaw('c.is_incomplete');
    if (q.flag === 'review') b.addRaw('c.needs_review');
    if (q.flag === 'attention') b.addRaw('(c.is_incomplete OR c.needs_review)');
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(c.code) LIKE ${p} OR lower(c.description) LIKE ${p} OR lower(t.name) LIKE ${p})`);
    }
    const total = Number((await queryOne<{ n: string }>(
      `SELECT COUNT(*) AS n FROM terms_conditions c JOIN terms_types t ON t.id = c.terms_type_id ${b.where()}`, b.params,
    ))?.n ?? 0);
    // Default: as the PO prints them (type order, then the order within the type).
    const order = q.sortBy && SORTABLE[q.sortBy] ? `${resolveSort(q, SORTABLE, 'type')}, ` : '';
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const rows = await query(
      `${TERM_SELECT} ${b.where()} ORDER BY ${order}t.sort_order, c.sort_order, c.id LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    const summary = await queryOne(
      `SELECT COUNT(*)::int AS total, (COUNT(*) FILTER (WHERE is_active))::int AS active,
              (COUNT(*) FILTER (WHERE is_default AND is_active))::int AS defaults,
              (COUNT(*) FILTER (WHERE is_incomplete AND is_active))::int AS incomplete,
              (COUNT(*) FILTER (WHERE needs_review AND is_active))::int AS needs_review
         FROM terms_conditions`,
    );
    sendPage(res, rows, total, q.page, q.pageSize, { summary });
  }),
);

const termSchema = z.object({
  code: z.string().trim().min(1, 'Enter the code.').max(30, 'A code is at most 30 characters.').regex(/^\S+$/, 'A code has no spaces.'),
  termsTypeId: z.coerce.number().int().positive({ message: 'Choose the terms type.' }),
  description: z.string().trim().min(1, 'Enter the text of the term.').max(2000, 'A term is at most 2,000 characters.'),
  isDefault: z.boolean().default(false),
  /** Order within its type; absent puts a new term last. */
  sortOrder: z.coerce.number().int().min(0).max(999999).optional(),
  isActive: z.boolean().default(true),
  isIncomplete: z.boolean().default(false),
  needsReview: z.boolean().default(false),
  reviewNote: z.string().trim().max(500).default(''),
});
type TermBody = z.infer<typeof termSchema>;

interface TermDb {
  id: number; code: string; terms_type_id: number; description: string; is_default: boolean; sort_order: number;
  is_active: boolean; is_incomplete: boolean; needs_review: boolean; review_note: string; version: number;
}

/** Inside a transaction: on the embedded database a query outside it would wait for it to end. */
async function typeName(tx: Queryable, id: number): Promise<string> {
  return (await txQueryOne<{ name: string }>(tx, 'SELECT name FROM terms_types WHERE id = $1', [id]))?.name ?? String(id);
}

const termAudit = (t: TermDb, type: string) => ({
  code: t.code, type, description: t.description, isDefault: t.is_default, sortOrder: Number(t.sort_order), isActive: t.is_active,
  isIncomplete: t.is_incomplete, needsReview: t.needs_review, reviewNote: t.review_note, version: Number(t.version),
});

async function checkTerm(body: TermBody, id: number | null): Promise<void> {
  const type = await queryOne<{ is_active: boolean }>('SELECT is_active FROM terms_types WHERE id = $1', [body.termsTypeId]);
  if (!type) throw ValidationError('Choose the terms type.', [{ field: 'termsTypeId', message: 'Not found.' }]);
  if (!type.is_active && body.isActive) {
    throw ValidationError('That terms type is inactive: choose an active type.', [{ field: 'termsTypeId', message: 'Inactive type.' }]);
  }
  if (body.isDefault && !body.isActive) {
    throw ValidationError('An inactive term cannot be a default.', [{ field: 'isDefault', message: 'Activate the term first.' }]);
  }
  const clash = await queryOne<{ code: string }>(
    'SELECT code FROM terms_conditions WHERE upper(code) = upper($1) AND id IS DISTINCT FROM $2', [body.code, id],
  );
  if (clash) throw ConflictError(`The code ${clash.code} is already used by another term.`);
}

router.post(
  '/',
  requireManage,
  validateBody(termSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as TermBody;
    await checkTerm(body, null);
    const row = await withTransaction(async (tx) => {
      const t = await txQueryOne<TermDb>(
        tx,
        `INSERT INTO terms_conditions (code, terms_type_id, description, is_default, sort_order, is_active, is_incomplete,
                                       needs_review, review_note, created_by, updated_by)
         VALUES ($1, $2, $3, $4,
                 COALESCE($5, (SELECT COALESCE(MAX(sort_order), 0) + 10 FROM terms_conditions WHERE terms_type_id = $2)),
                 $6, $7, $8, $9, $10, $10)
         RETURNING *`,
        [body.code, body.termsTypeId, body.description, body.isDefault, body.sortOrder ?? null, body.isActive,
          body.isIncomplete, body.needsReview, body.reviewNote, req.user!.id],
      );
      const type = await typeName(tx, body.termsTypeId);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'terms_condition', entityId: t!.id,
        entityLabel: `${t!.code}: ${type}`, after: termAudit(t!, type),
      });
      return t;
    });
    sendCreated(res, row);
  }),
);

router.get(
  '/:id',
  requireView,
  asyncHandler(async (req, res) => {
    const row = await queryOne(`${TERM_SELECT} WHERE c.id = $1`, [idParam(req)]);
    if (!row) throw NotFoundError('Term');
    sendOk(res, row);
  }),
);

/** Its change history: the audit rows of this term, newest first (with before and after). */
router.get(
  '/:id/history',
  requireView,
  asyncHandler(async (req, res) => {
    sendOk(res, await query(
      `SELECT id, action, message, created_at, COALESCE(actor_name, actor_employee_id, 'System') AS actor_name, source,
              before_data, after_data
         FROM audit_logs WHERE entity = 'terms_condition' AND entity_id = $1 ORDER BY created_at DESC, id DESC`,
      [String(idParam(req))],
    ));
  }),
);

router.put(
  '/:id',
  requireManage,
  validateBody(termSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as TermBody;
    const before = await queryOne<TermDb>('SELECT * FROM terms_conditions WHERE id = $1', [id]);
    if (!before) throw NotFoundError('Term');
    await checkTerm(body, id);
    if (body.code !== before.code) {
      // Purchase orders print the code they were given; a different code in the master would no
      // longer trace to them.
      const used = await queryOne<{ n: number }>('SELECT COUNT(DISTINCT po_id)::int AS n FROM purchase_order_terms WHERE term_id = $1', [id]);
      if (Number(used?.n ?? 0) > 0) {
        throw ConflictError(`The code of ${before.code} cannot change: ${used!.n} purchase order(s) carry it. Edit its text, or make a new term.`);
      }
    }
    const textChanged = body.description !== before.description || body.termsTypeId !== Number(before.terms_type_id);
    const row = await withTransaction(async (tx) => {
      const t = await txQueryOne<TermDb>(
        tx,
        `UPDATE terms_conditions
            SET code = $2, terms_type_id = $3, description = $4, is_default = $5, sort_order = COALESCE($6, sort_order),
                is_active = $7, is_incomplete = $8, needs_review = $9, review_note = $10,
                version = version + CASE WHEN $11::boolean THEN 1 ELSE 0 END, updated_at = now(), updated_by = $12
          WHERE id = $1 RETURNING *`,
        [id, body.code, body.termsTypeId, body.description, body.isDefault, body.sortOrder ?? null, body.isActive,
          body.isIncomplete, body.needsReview, body.reviewNote, textChanged, req.user!.id],
      );
      const [typeBefore, typeAfter] = [await typeName(tx, Number(before.terms_type_id)), await typeName(tx, body.termsTypeId)];
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'terms_condition', entityId: id,
        entityLabel: `${t!.code}: ${typeAfter}`, before: termAudit(before, typeBefore), after: termAudit(t!, typeAfter),
      });
      return t;
    });
    sendOk(res, row);
  }),
);

/** "Delete" deactivates: a term is never removed (purchase orders and suppliers may name it). */
router.delete(
  '/:id',
  requireManage,
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const before = await queryOne<TermDb>('SELECT * FROM terms_conditions WHERE id = $1', [id]);
    if (!before) throw NotFoundError('Term');
    if (!before.is_active) {
      sendOk(res, { deactivated: false, message: `${before.code} is already inactive.` });
      return;
    }
    await withTransaction(async (tx) => {
      const t = await txQueryOne<TermDb>(
        tx, 'UPDATE terms_conditions SET is_active = FALSE, is_default = FALSE, updated_at = now(), updated_by = $2 WHERE id = $1 RETURNING *',
        [id, req.user!.id],
      );
      const type = await typeName(tx, Number(before.terms_type_id));
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'terms_condition', entityId: id, entityLabel: `${before.code}: ${type}`,
        before: termAudit(before, type), after: termAudit(t!, type), message: 'Deactivated',
      });
    });
    sendOk(res, {
      deactivated: true,
      message: `${before.code} is deactivated: it is no longer offered or filled in on new purchase orders. Purchase orders that carry it keep their copy.`,
    });
  }),
);

export default router;
