import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  listQuerySchema, offsetOf, idParam, attachmentDisposition,
} from '../../core/http.js';
import { NotFoundError, ConflictError, BusinessRuleError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom, audit } from '../../core/audit.js';
import { dec, toQty } from '../../domain/money.js';
import { tableXlsx, XLSX_TABLE_CAP } from '../../core/xlsx-table.js';

const router = Router();

const rackSchema = z.object({
  rackCode: z.string().trim().min(1, 'Rack code is required').max(40),
  rackName: z.string().trim().min(1, 'Rack name is required').max(120),
  location: z.string().trim().max(120).optional().default(''),
  zone: z.string().trim().max(80).optional().default(''),
  description: z.string().trim().max(500).optional().default(''),
  capacityNote: z.string().trim().max(120).optional().default(''),
  isActive: z.boolean().optional().default(true),
});

const allocSchema = z.object({
  rackId: z.number().int().positive(),
  itemId: z.number().int().positive(),
  allocatedQty: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v >= 0, 'Quantity cannot be negative').default(0),
  minQty: z.union([z.number(), z.string()]).transform((v) => (v === '' ? null : Number(v))).nullable().optional(),
  notes: z.string().trim().max(300).optional().default(''),
  isPrimary: z.boolean().optional().default(false),
  mode: z.enum(['CREATE', 'SET', 'ADD']).optional().default('CREATE'),
});

const transferSchema = z.object({
  fromRackId: z.number().int().positive(),
  toRackId: z.number().int().positive(),
  itemId: z.number().int().positive(),
  qty: z.union([z.number(), z.string()]).transform((v) => Number(v)).refine((v) => Number.isFinite(v) && v > 0, 'Transfer qty must be positive'),
  notes: z.string().trim().max(300).optional().default(''),
});

const listSchema = listQuerySchema.extend({
  rackId: z.coerce.number().int().positive().optional(),
  itemId: z.coerce.number().int().positive().optional(),
  activeOnly: z.enum(['true', 'false']).optional(),
});

router.get(
  '/',
  requirePermission('rack.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = new SqlBuilder();
    if (q.activeOnly === 'true') b.addRaw('r.is_active = TRUE');
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(r.rack_code) LIKE ${p} OR lower(r.rack_name) LIKE ${p} OR lower(r.location) LIKE ${p} OR lower(r.zone) LIKE ${p} OR EXISTS (SELECT 1 FROM item_rack_allocations a JOIN items i ON i.id = a.item_id WHERE a.rack_id = r.id AND (lower(i.item_code) LIKE ${p} OR lower(i.item_name) LIKE ${p} OR lower(i.item_description) LIKE ${p})))`);
    }
    const totalRow = await queryOne<{ n: string }>(`SELECT COUNT(*)::int AS n FROM racks r ${b.where()}`, b.params);
    const total = Number(totalRow?.n ?? 0);
    const lim = b.push(q.pageSize);
    const off = b.push(offsetOf(q));
    const rows = await query(
      `SELECT r.*,
              (SELECT COUNT(*)::int FROM item_rack_allocations a WHERE a.rack_id = r.id) AS item_count,
              (SELECT COALESCE(SUM(a.allocated_qty), 0) FROM item_rack_allocations a WHERE a.rack_id = r.id) AS total_allocated_qty
         FROM racks r
        ${b.where()}
        ORDER BY r.rack_code ASC
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );
    sendPage(res, rows, total, q.page, q.pageSize);
  }),
);

router.get(
  '/allocations',
  requirePermission('rack.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = new SqlBuilder();
    b.add('a.rack_id = ?', q.rackId);
    b.add('a.item_id = ?', q.itemId);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(r.rack_code) LIKE ${p} OR lower(r.rack_name) LIKE ${p} OR lower(r.location) LIKE ${p} OR lower(i.item_code) LIKE ${p} OR lower(COALESCE(i.item_name, '')) LIKE ${p} OR lower(i.item_description) LIKE ${p})`);
    }
    const totalRow = await queryOne<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM item_rack_allocations a JOIN racks r ON r.id = a.rack_id JOIN items i ON i.id = a.item_id ${b.where()}`,
      b.params,
    );
    const lim = b.push(q.pageSize);
    const off = b.push(offsetOf(q));
    const rows = await query(
      `SELECT a.*, r.rack_code, r.rack_name, r.location, r.zone,
              i.item_code, COALESCE(NULLIF(btrim(i.item_name), ''), i.item_description) AS item_name,
              i.item_description, COALESCE(i.live_stock_qty, 0) AS live_stock_qty, u.code AS uom_code
         FROM item_rack_allocations a
         JOIN racks r ON r.id = a.rack_id
         JOIN items i ON i.id = a.item_id
         LEFT JOIN lookups u ON u.id = i.uom_id
        ${b.where()}
        ORDER BY r.rack_code ASC, i.item_code ASC
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );
    sendPage(res, rows, Number(totalRow?.n ?? 0), q.page, q.pageSize);
  }),
);

router.get(
  '/movements',
  requirePermission('rack.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = new SqlBuilder();
    b.add('m.rack_id = ?', q.rackId);
    b.add('m.item_id = ?', q.itemId);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(r.rack_code) LIKE ${p} OR lower(i.item_code) LIKE ${p} OR lower(COALESCE(m.reference_no, '')) LIKE ${p})`);
    }
    const lim = b.push(q.pageSize);
    const off = b.push(offsetOf(q));
    const rows = await query(
      `SELECT m.*, r.rack_code, r.rack_name, i.item_code, i.item_description, u.employee_name AS created_by_name
         FROM rack_movements m
         JOIN racks r ON r.id = m.rack_id
         JOIN items i ON i.id = m.item_id
         LEFT JOIN users u ON u.id = m.created_by
        ${b.where()}
        ORDER BY m.id DESC
        LIMIT ${lim} OFFSET ${off}`,
      b.params,
    );
    sendOk(res, rows);
  }),
);

router.get(
  '/export',
  requirePermission('rack.export'),
  validateQuery(listSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof listSchema>>(res);
    const b = new SqlBuilder();
    b.add('a.rack_id = ?', q.rackId);
    b.add('a.item_id = ?', q.itemId);
    if (q.search) {
      const p = b.push(`%${q.search.toLowerCase()}%`);
      b.addRaw(`(lower(r.rack_code) LIKE ${p} OR lower(r.rack_name) LIKE ${p} OR lower(r.location) LIKE ${p} OR lower(i.item_code) LIKE ${p} OR lower(i.item_description) LIKE ${p})`);
    }
    const lim = b.push(XLSX_TABLE_CAP);
    const rows = await query<Record<string, unknown>>(
      `SELECT r.rack_code, r.rack_name, r.location, r.zone,
              i.item_code, COALESCE(NULLIF(btrim(i.item_name), ''), i.item_description) AS item_name,
              i.item_description, a.allocated_qty, u.code AS uom_code,
              COALESCE(i.live_stock_qty, 0) AS live_stock_qty,
              CASE WHEN a.is_primary THEN 'Yes' ELSE 'No' END AS is_primary,
              a.notes
         FROM item_rack_allocations a
         JOIN racks r ON r.id = a.rack_id
         JOIN items i ON i.id = a.item_id
         LEFT JOIN lookups u ON u.id = i.uom_id
        ${b.where()}
        ORDER BY r.rack_code ASC, i.item_code ASC
        LIMIT ${lim}`,
      b.params,
    );
    const buf = await tableXlsx({
      title: 'Store Rack-Wise & Item-Wise Allocation Report',
      sheet: 'Rack Allocations',
      filters: [q.search ? `Search: ${q.search}` : 'All racks and items'],
      generatedBy: `${req.user!.employeeName ?? ''} (${req.user!.employeeId ?? ''})`.trim(),
      columns: [
        { key: 'rack_code', label: 'Rack Code', width: 16 },
        { key: 'rack_name', label: 'Rack Name', width: 22 },
        { key: 'location', label: 'Location', width: 20 },
        { key: 'zone', label: 'Zone', width: 14 },
        { key: 'item_code', label: 'Item Code', width: 18 },
        { key: 'item_name', label: 'Item Name', width: 28 },
        { key: 'item_description', label: 'Description', width: 32 },
        { key: 'allocated_qty', label: 'Rack Qty', type: 'qty', width: 14 },
        { key: 'uom_code', label: 'UOM', width: 8 },
        { key: 'live_stock_qty', label: 'Item Live Stock', type: 'qty', width: 15 },
        { key: 'is_primary', label: 'Primary Rack', width: 12 },
        { key: 'notes', label: 'Notes', width: 24 },
      ],
      rows,
      total: rows.length,
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition('rack-allocations', 'xlsx'));
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(buf);
    await audit({ actor: actorFrom(req), action: 'EXPORT', entity: 'rack', message: `Exported ${rows.length} rack allocation row(s).` });
  }),
);

router.post(
  '/',
  requirePermission('rack.create'),
  validateBody(rackSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof rackSchema>;
    const row = await withTransaction(async (tx) => {
      const dup = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM racks WHERE upper(rack_code) = upper($1)', [body.rackCode]);
      if (dup) throw ConflictError(`Rack code ${body.rackCode} already exists.`);
      const created = await txQueryOne<Record<string, unknown>>(
        tx,
        `INSERT INTO racks (rack_code, rack_name, location, zone, description, capacity_note, is_active, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [body.rackCode, body.rackName, body.location, body.zone, body.description, body.capacityNote, body.isActive, req.user!.id],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'CREATE', entity: 'rack', entityId: Number(created!.id), entityLabel: body.rackCode,
        message: `Created rack ${body.rackCode} (${body.rackName}).`,
      });
      return created!;
    });
    sendCreated(res, row);
  }),
);

router.put(
  '/:id',
  requirePermission('rack.edit'),
  validateBody(rackSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as z.infer<typeof rackSchema>;
    const updated = await withTransaction(async (tx) => {
      const cur = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM racks WHERE id = $1 FOR UPDATE', [id]);
      if (!cur) throw NotFoundError('Rack');
      const dup = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM racks WHERE upper(rack_code) = upper($1) AND id <> $2', [body.rackCode, id]);
      if (dup) throw ConflictError(`Rack code ${body.rackCode} is already used by another rack.`);
      const row = await txQueryOne<Record<string, unknown>>(
        tx,
        `UPDATE racks
            SET rack_code = $2, rack_name = $3, location = $4, zone = $5,
                description = $6, capacity_note = $7, is_active = $8, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [id, body.rackCode, body.rackName, body.location, body.zone, body.description, body.capacityNote, body.isActive],
      );
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'rack', entityId: id, entityLabel: body.rackCode,
        message: `Updated rack ${body.rackCode}.`,
      });
      return row!;
    });
    sendOk(res, updated);
  }),
);

router.post(
  '/allocate',
  requirePermission('rack.create'),
  validateBody(allocSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof allocSchema>;
    const alloc = await withTransaction(async (tx) => {
      const rack = await txQueryOne<{ id: number; rack_code: string }>(tx, 'SELECT id, rack_code FROM racks WHERE id = $1', [body.rackId]);
      if (!rack) throw NotFoundError('Rack');
      const item = await txQueryOne<{ id: number; item_code: string }>(tx, 'SELECT id, item_code FROM items WHERE id = $1', [body.itemId]);
      if (!item) throw NotFoundError('Item');

      const existing = await txQueryOne<{ id: number; allocated_qty: string }>(
        tx,
        'SELECT id, allocated_qty FROM item_rack_allocations WHERE rack_id = $1 AND item_id = $2 FOR UPDATE',
        [body.rackId, body.itemId],
      );
      if (existing && body.mode === 'CREATE') {
        throw ConflictError(`${item.item_code} is already allocated to rack ${rack.rack_code}. Edit the existing allocation instead.`);
      }
      if (body.isPrimary) {
        await tx.query('UPDATE item_rack_allocations SET is_primary = FALSE WHERE item_id = $1 AND rack_id <> $2', [body.itemId, body.rackId]);
      }

      const prevQty = dec(existing?.allocated_qty ?? 0);
      const nextDec = body.mode === 'ADD' ? prevQty.plus(dec(body.allocatedQty)) : dec(body.allocatedQty);
      const nextStr = toQty(nextDec);
      const deltaStr = toQty(nextDec.minus(prevQty));

      let saved: Record<string, unknown>;
      if (existing) {
        saved = (await txQueryOne<Record<string, unknown>>(
          tx,
          `UPDATE item_rack_allocations
              SET allocated_qty = $2, min_qty = $3, notes = $4, is_primary = $5, updated_by = $6, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [existing.id, nextStr, body.minQty != null ? toQty(body.minQty) : null, body.notes, body.isPrimary, req.user!.id],
        ))!;
      } else {
        saved = (await txQueryOne<Record<string, unknown>>(
          tx,
          `INSERT INTO item_rack_allocations (rack_id, item_id, allocated_qty, min_qty, notes, is_primary, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [body.rackId, body.itemId, nextStr, body.minQty != null ? toQty(body.minQty) : null, body.notes, body.isPrimary, req.user!.id],
        ))!;
        // Keep items.rack_id mirrored when setting primary (or first) rack allocation.
        if (body.isPrimary) {
          await tx.query('UPDATE items SET rack_id = $2 WHERE id = $1', [body.itemId, rack.rack_code]);
        }
      }

      if (!dec(deltaStr).isZero()) {
        await tx.query(
          `INSERT INTO rack_movements
             (rack_id, item_id, delta_qty, balance_after, reference_type, reference_id, reference_no, notes, created_by)
           VALUES ($1,$2,$3,$4,'MANUAL_ALLOC',$5,$6,$7,$8)`,
          [body.rackId, body.itemId, deltaStr, nextStr, Number(saved.id), rack.rack_code, body.notes || 'Rack allocation update', req.user!.id],
        );
      }
      await auditIn(tx, {
        actor: actorFrom(req), action: existing ? 'UPDATE' : 'CREATE', entity: 'rack_allocation',
        entityId: Number(saved.id), entityLabel: `${rack.rack_code}/${item.item_code}`,
        message: `Allocated ${item.item_code} to rack ${rack.rack_code} (qty ${nextStr}).`,
      });
      return saved;
    });
    sendCreated(res, alloc);
  }),
);

router.post(
  '/transfer',
  requirePermission('rack.adjust'),
  validateBody(transferSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof transferSchema>;
    if (body.fromRackId === body.toRackId) throw BusinessRuleError('Source and destination racks must be different.');
    const result = await withTransaction(async (tx) => {
      const fromAlloc = await txQueryOne<{ id: number; allocated_qty: string; rack_code: string }>(
        tx,
        `SELECT a.id, a.allocated_qty, r.rack_code
           FROM item_rack_allocations a JOIN racks r ON r.id = a.rack_id
          WHERE a.rack_id = $1 AND a.item_id = $2 FOR UPDATE OF a`,
        [body.fromRackId, body.itemId],
      );
      if (!fromAlloc) throw BusinessRuleError('Item is not allocated in the source rack.');
      const tQty = dec(body.qty);
      const fromAvail = dec(fromAlloc.allocated_qty);
      if (tQty.greaterThan(fromAvail)) {
        throw BusinessRuleError(`Only ${toQty(fromAvail)} available in rack ${fromAlloc.rack_code}.`);
      }
      const toRack = await txQueryOne<{ id: number; rack_code: string }>(tx, 'SELECT id, rack_code FROM racks WHERE id = $1', [body.toRackId]);
      if (!toRack) throw NotFoundError('Destination Rack');

      const fromNext = toQty(fromAvail.minus(tQty));
      await tx.query('UPDATE item_rack_allocations SET allocated_qty = $2, updated_by = $3, updated_at = now() WHERE id = $1', [fromAlloc.id, fromNext, req.user!.id]);

      const toAlloc = await txQueryOne<{ id: number; allocated_qty: string }>(
        tx, 'SELECT id, allocated_qty FROM item_rack_allocations WHERE rack_id = $1 AND item_id = $2 FOR UPDATE', [body.toRackId, body.itemId],
      );
      const toNext = toQty(dec(toAlloc?.allocated_qty ?? 0).plus(tQty));
      if (toAlloc) {
        await tx.query('UPDATE item_rack_allocations SET allocated_qty = $2, updated_by = $3, updated_at = now() WHERE id = $1', [toAlloc.id, toNext, req.user!.id]);
      } else {
        await tx.query(
          'INSERT INTO item_rack_allocations (rack_id, item_id, allocated_qty, updated_by) VALUES ($1,$2,$3,$4)',
          [body.toRackId, body.itemId, toNext, req.user!.id],
        );
      }

      await tx.query(
        `INSERT INTO rack_movements (rack_id, item_id, delta_qty, balance_after, reference_type, reference_no, notes, created_by)
         VALUES ($1,$2,$3,$4,'TRANSFER_OUT',$5,$6,$7), ($8,$2,$9,$10,'TRANSFER_IN',$11,$6,$7)`,
        [
          body.fromRackId, body.itemId, `-${toQty(tQty)}`, fromNext, toRack.rack_code, body.notes || `Transferred ${fromAlloc.rack_code} -> ${toRack.rack_code}`, req.user!.id,
          body.toRackId, toQty(tQty), toNext, fromAlloc.rack_code,
        ],
      );
      return { fromRackCode: fromAlloc.rack_code, toRackCode: toRack.rack_code, fromBalance: fromNext, toBalance: toNext };
    });
    sendOk(res, result);
  }),
);

router.delete(
  '/allocations/:allocId',
  requirePermission('rack.edit'),
  asyncHandler(async (req, res) => {
    const allocId = idParam(req, 'allocId');
    await withTransaction(async (tx) => {
      const a = await txQueryOne<{ id: number; allocated_qty: string }>(tx, 'SELECT id, allocated_qty FROM item_rack_allocations WHERE id = $1 FOR UPDATE', [allocId]);
      if (!a) throw NotFoundError('Rack allocation');
      if (dec(a.allocated_qty).greaterThan(0)) {
        throw BusinessRuleError('Zero out or transfer rack quantity before removing this allocation.');
      }
      await tx.query('DELETE FROM item_rack_allocations WHERE id = $1', [allocId]);
    });
    sendOk(res, { deleted: true });
  }),
);

export default router;
