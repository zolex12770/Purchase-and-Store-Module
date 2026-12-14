/**
 * Database & historical reconciliation service for "Item-Wise Vendor Selection Register".
 *
 * Rules enforced here:
 *  - Source of truth = ERP DB tables (`urs_forms`, `purchase_order_lines`, `audit_logs`), NEVER external sheets.
 *  - Only ERP application-originated selections are eligible (`created_by IS NOT NULL` on URS / Indent / PO).
 *  - External sheet-imported PO lines (`poh.created_by IS NULL`) are strictly excluded.
 *  - URS rows with zero suppliers selected yet are excluded (no empty/assumed vendor rows).
 *  - Separate requests / indents / PO lines stay separate by `erp_ref_id` (`URS:<id>` or `PO_LINE:<id>`).
 *  - Linked PO lines that fulfil a URS merge onto that URS's single `URS:<ursId>` row rather than duplicating.
 *  - Historical vendor edits recorded in `audit_logs` are preserved alongside current selections in order.
 */
import { query, queryOne, withTransaction, type Queryable } from '../../db/index.js';
import type { RegisterSyncRow, VendorEntry } from './plan.js';

type DbHandle = Pick<Queryable, 'query'>;

function defaultDb(): DbHandle {
  return {
    query: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      const rows = await query<T>(sql, params);
      return { rows, rowCount: rows.length };
    },
  };
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function cleanStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function toIstDateStr(v: unknown): string {
  if (!v) return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return v.trim();
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v).slice(0, 10);
  // Format in Asia/Kolkata (UTC+05:30)
  const ist = new Date(d.getTime() + 330 * 60_000);
  return ist.toISOString().slice(0, 10);
}

export function formatIstTimestamp(d: Date = new Date()): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return `${ist.toISOString().slice(0, 10)} ${ist.toISOString().slice(11, 19)}`;
}

/** Merge vendor entries keeping existing distinct suppliers in their original slots and appending new ones. */
export function mergeVendorEntries(existing: readonly VendorEntry[], additions: readonly VendorEntry[]): VendorEntry[] {
  const out: VendorEntry[] = [];
  const seen = new Set<number>();
  for (const e of [...existing, ...additions]) {
    if (!Number.isFinite(e.supplierId) || e.supplierId <= 0) continue;
    const name = e.supplierName.trim();
    if (!name) continue;
    if (seen.has(e.supplierId)) continue;
    seen.add(e.supplierId);
    out.push({
      supplierId: e.supplierId,
      supplierName: name,
      ...(e.role ? { role: e.role } : {}),
      ...(e.selectedAt ? { selectedAt: e.selectedAt } : {}),
      ...(e.selectedBy ? { selectedBy: e.selectedBy } : {}),
    });
  }
  return out;
}

function deriveSelectionStatus(opts: {
  poStatuses: string[];
  poNos: string[];
  hasFinalVendor: boolean;
  vendorCount: number;
}): string {
  const { poStatuses, poNos, hasFinalVendor, vendorCount } = opts;
  const activeIdx = poStatuses.findIndex((s) => s !== 'CANCELLED');
  if (activeIdx >= 0) {
    const st = poStatuses[activeIdx]!;
    const poNo = poNos[activeIdx] ?? '';
    const suffix = poNo ? ` (${poNo})` : '';
    if (st === 'COMPLETED') return `PO Completed${suffix}`;
    if (st === 'PARTIALLY_RECEIVED') return `PO Partially Received${suffix}`;
    if (st === 'SHORT_CLOSED') return `PO Short Closed${suffix}`;
    if (st === 'OPEN') return `PO Issued${suffix}`;
    if (st === 'DRAFT') return `PO Draft${suffix}`;
    return `PO ${st}${suffix}`;
  }
  if (poStatuses.length > 0 && poStatuses.every((s) => s === 'CANCELLED')) {
    const poNo = poNos[0] ? ` (${poNos[0]})` : '';
    return `PO Cancelled${poNo}`;
  }
  if (hasFinalVendor) return 'Final Vendor Selected';
  if (vendorCount >= 2) return 'Multiple Vendors Shortlisted';
  return 'Vendor Selected';
}

function parseJsonEntries(raw: unknown): VendorEntry[] {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : typeof raw === 'string' ? JSON.parse(raw) : [];
  if (!Array.isArray(arr)) return [];
  return arr
    .map((x) => ({
      supplierId: Number((x as Record<string, unknown>).supplierId),
      supplierName: cleanStr((x as Record<string, unknown>).supplierName),
      role: cleanStr((x as Record<string, unknown>).role) || undefined,
      selectedAt: cleanStr((x as Record<string, unknown>).selectedAt) || undefined,
      selectedBy: cleanStr((x as Record<string, unknown>).selectedBy) || undefined,
    }))
    .filter((x) => Number.isFinite(x.supplierId) && x.supplierId > 0 && x.supplierName !== '');
}

async function resolveSupplierNames(db: DbHandle, ids: number[]): Promise<Map<number, string>> {
  const clean = Array.from(new Set(ids.filter((id) => Number.isFinite(id) && id > 0)));
  if (clean.length === 0) return new Map();
  const r = await db.query<{ id: number; supplier_name: string }>(
    'SELECT id, supplier_name FROM suppliers WHERE id = ANY($1)',
    [clean],
  );
  return new Map(r.rows.map((x) => [Number(x.id), cleanStr(x.supplier_name)]));
}

interface ExistingRegisterState {
  id: number;
  vendor_entries: unknown;
  item_id: number;
  item_code: string;
  item_name: string;
  item_specification: string;
  uom_code: string;
  request_ref: string;
  selection_date: unknown;
  selected_by_user_id: number | null;
  selected_by_name: string;
  selection_status: string;
  po_id: number | null;
  po_line_id: number | null;
}

async function saveRegisterRecord(
  db: DbHandle,
  payload: {
    erpRefId: string;
    sourceType: 'URS' | 'PO_LINE';
    ursId: number | null;
    ursNo: string | null;
    indentId: number | null;
    indentLineId: number | null;
    poId: number | null;
    poLineId: number | null;
    requestRef: string;
    itemId: number;
    itemCode: string;
    itemName: string;
    itemSpecification: string;
    uomCode: string;
    vendors: VendorEntry[];
    selectionDate: string;
    selectedByUserId: number | null;
    selectedByName: string;
    selectionStatus: string;
  },
): Promise<{ registered: boolean; changed: boolean }> {
  if (payload.vendors.length === 0) return { registered: false, changed: false };

  const existingRes = await db.query<ExistingRegisterState>(
    `SELECT id, vendor_entries, item_id, item_code, item_name, item_specification, uom_code,
            request_ref, selection_date, selected_by_user_id, selected_by_name, selection_status,
            po_id, po_line_id
       FROM vendor_selection_register
      WHERE erp_ref_id = $1`,
    [payload.erpRefId],
  );
  const existing = existingRes.rows[0] ?? null;

  if (!existing) {
    await db.query(
      `INSERT INTO vendor_selection_register (
         erp_ref_id, source_type, urs_id, urs_no, indent_id, indent_line_id, po_id, po_line_id,
         request_ref, item_id, item_code, item_name, item_specification, uom_code,
         vendor_entries, selection_date, selected_by_user_id, selected_by_name, selection_status,
         sync_status, attempts, next_attempt_at, last_error, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13, $14,
         $15::jsonb, $16::date, $17, $18, $19,
         'PENDING', 0, NULL, NULL, now()
       )
       ON CONFLICT (erp_ref_id) DO NOTHING`,
      [
        payload.erpRefId,
        payload.sourceType,
        payload.ursId,
        payload.ursNo,
        payload.indentId,
        payload.indentLineId,
        payload.poId,
        payload.poLineId,
        payload.requestRef,
        payload.itemId,
        payload.itemCode,
        payload.itemName,
        payload.itemSpecification,
        payload.uomCode,
        JSON.stringify(payload.vendors),
        payload.selectionDate || null,
        payload.selectedByUserId,
        payload.selectedByName,
        payload.selectionStatus,
      ],
    );
    return { registered: true, changed: true };
  }

  const mergedVendors = mergeVendorEntries(parseJsonEntries(existing.vendor_entries), payload.vendors);
  const sameVendors =
    JSON.stringify(parseJsonEntries(existing.vendor_entries).map((v) => v.supplierId)) ===
    JSON.stringify(mergedVendors.map((v) => v.supplierId));
  const unchanged =
    sameVendors &&
    Number(existing.item_id) === payload.itemId &&
    cleanStr(existing.item_code) === payload.itemCode &&
    cleanStr(existing.item_name) === payload.itemName &&
    cleanStr(existing.item_specification) === payload.itemSpecification &&
    cleanStr(existing.uom_code) === payload.uomCode &&
    cleanStr(existing.request_ref) === payload.requestRef &&
    toIstDateStr(existing.selection_date) === payload.selectionDate &&
    cleanStr(existing.selected_by_name) === payload.selectedByName &&
    cleanStr(existing.selection_status) === payload.selectionStatus &&
    num(existing.po_id) === payload.poId &&
    num(existing.po_line_id) === payload.poLineId;

  if (unchanged) return { registered: true, changed: false };

  await db.query(
    `UPDATE vendor_selection_register
        SET urs_no = $2,
            indent_id = $3,
            indent_line_id = $4,
            po_id = $5,
            po_line_id = $6,
            request_ref = $7,
            item_id = $8,
            item_code = $9,
            item_name = $10,
            item_specification = $11,
            uom_code = $12,
            vendor_entries = $13::jsonb,
            selection_date = $14::date,
            selected_by_user_id = COALESCE($15, selected_by_user_id),
            selected_by_name = CASE WHEN $16 <> '' THEN $16 ELSE selected_by_name END,
            selection_status = $17,
            sync_status = 'PENDING',
            attempts = 0,
            next_attempt_at = NULL,
            last_error = NULL,
            updated_at = now()
      WHERE id = $1`,
    [
      existing.id,
      payload.ursNo,
      payload.indentId,
      payload.indentLineId,
      payload.poId,
      payload.poLineId,
      payload.requestRef,
      payload.itemId,
      payload.itemCode,
      payload.itemName,
      payload.itemSpecification,
      payload.uomCode,
      JSON.stringify(mergedVendors),
      payload.selectionDate || null,
      payload.selectedByUserId,
      payload.selectedByName,
      payload.selectionStatus,
    ],
  );
  return { registered: true, changed: true };
}

/**
 * Registers or updates one URS record (and any linked PO line vendor selections) in `vendor_selection_register`.
 * Returns whether the record has eligible vendor selections in ERP.
 */
export async function upsertVendorSelectionFromUrs(
  db: DbHandle,
  ursId: number,
  actorUserId?: number | null,
): Promise<{ registered: boolean; changed: boolean }> {
  const rowRes = await db.query<{
    id: number;
    urs_no: string;
    indent_id: number | null;
    indent_line_id: number | null;
    po_id: number | null;
    po_line_id: number | null;
    item_id: number;
    item_code: string;
    item_description: string;
    item_spec: string;
    uom_code: string;
    supplier1_id: number | null;
    supplier2_id: number | null;
    final_supplier_id: number | null;
    urs_created_by: number | null;
    urs_updated_by: number | null;
    urs_created_at: unknown;
    urs_updated_at: unknown;
    indent_no: string | null;
    indent_created_by: number | null;
    direct_po_no: string | null;
    direct_po_status: string | null;
    direct_po_created_by: number | null;
    actor_name: string | null;
  }>(
    `SELECT u.id, u.urs_no, u.indent_id, u.indent_line_id, u.po_id, u.po_line_id,
            u.item_id, COALESCE(NULLIF(i.item_code, ''), u.item_code) AS item_code,
            COALESCE(NULLIF(i.item_description, ''), u.item_description) AS item_description,
            COALESCE(NULLIF(pil.item_specification, ''), NULLIF(pol.item_specification, ''), i.item_specification, '') AS item_spec,
            COALESCE(uom_l.code, uom_i.code, '') AS uom_code,
            u.supplier1_id, u.supplier2_id, u.final_supplier_id,
            u.created_by AS urs_created_by, u.updated_by AS urs_updated_by,
            u.created_at AS urs_created_at, u.updated_at AS urs_updated_at,
            pih.indent_no, pih.created_by AS indent_created_by,
            poh.po_no AS direct_po_no, poh.status AS direct_po_status, poh.created_by AS direct_po_created_by,
            COALESCE(uu.employee_name, cu.employee_name) AS actor_name
       FROM urs_forms u
       JOIN items i ON i.id = u.item_id
       LEFT JOIN purchase_indent_lines pil ON pil.id = u.indent_line_id
       LEFT JOIN purchase_indent_headers pih ON pih.id = u.indent_id
       LEFT JOIN purchase_order_lines pol ON pol.id = u.po_line_id
       LEFT JOIN purchase_order_headers poh ON poh.id = pol.po_id
       LEFT JOIN lookups uom_l ON uom_l.id = COALESCE(pil.uom_id, pol.uom_id, i.uom_id)
       LEFT JOIN lookups uom_i ON uom_i.id = i.uom_id
       LEFT JOIN users uu ON uu.id = u.updated_by
       LEFT JOIN users cu ON cu.id = u.created_by
      WHERE u.id = $1`,
    [ursId],
  );
  const u = rowRes.rows[0];
  if (!u) return { registered: false, changed: false };

  // Check linked PO lines (Direct link or po_indent_sources)
  const linkedPos = await db.query<{
    po_id: number;
    po_line_id: number;
    po_no: string;
    status: string;
    created_by: number | null;
    updated_by: number | null;
    actor_name: string | null;
    vendor1_supplier_id: number | null;
    vendor2_supplier_id: number | null;
    final_vendor_supplier_id: number | null;
    updated_at: unknown;
  }>(
    `SELECT DISTINCT poh.id AS po_id, pol.id AS po_line_id, poh.po_no, poh.status,
            poh.created_by, poh.updated_by, COALESCE(uu.employee_name, cu.employee_name) AS actor_name,
            pol.vendor1_supplier_id, pol.vendor2_supplier_id, pol.final_vendor_supplier_id,
            poh.updated_at
       FROM purchase_order_lines pol
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
       LEFT JOIN users uu ON uu.id = poh.updated_by
       LEFT JOIN users cu ON cu.id = poh.created_by
      WHERE pol.id = $1
         OR ($2::bigint IS NOT NULL AND EXISTS (
               SELECT 1 FROM po_indent_sources pis
                WHERE pis.po_line_id = pol.id AND pis.indent_line_id = $2
             ))
      ORDER BY poh.id ASC, pol.id ASC`,
    [u.po_line_id, u.indent_line_id],
  );

  const isErpOriginated =
    num(u.urs_created_by) != null ||
    num(u.indent_created_by) != null ||
    num(u.direct_po_created_by) != null ||
    linkedPos.rows.some((p) => num(p.created_by) != null);
  if (!isErpOriginated) return { registered: false, changed: false };

  // Collect historical audit_logs entries chronologically + current URS + linked PO line vendors.
  const audits = await db.query<{
    actor_user_id: number | null;
    actor_name: string | null;
    before_data: Record<string, unknown> | null;
    after_data: Record<string, unknown> | null;
    created_at: unknown;
  }>(
    `SELECT actor_user_id, actor_name, before_data, after_data, created_at
       FROM audit_logs
      WHERE entity = 'urs_form' AND entity_id = $1
      ORDER BY created_at ASC, id ASC`,
    [String(ursId)],
  );

  const candidateIds: Array<{ supplierId: number; role: string; selectedAt?: string; selectedBy?: string }> = [];
  const collectShape = (shape: Record<string, unknown> | null | undefined, selectedAt?: string, selectedBy?: string) => {
    if (!shape) return;
    const s1 = num(shape.supplier1Id);
    const s2 = num(shape.supplier2Id);
    const sf = num(shape.finalSupplierId);
    if (s1) candidateIds.push({ supplierId: s1, role: 'URS Supplier 1', selectedAt, selectedBy });
    if (s2) candidateIds.push({ supplierId: s2, role: 'URS Supplier 2', selectedAt, selectedBy });
    if (sf) candidateIds.push({ supplierId: sf, role: 'URS Final Supplier', selectedAt, selectedBy });
  };

  for (const a of audits.rows) {
    const dt = toIstDateStr(a.created_at);
    const who = cleanStr(a.actor_name);
    collectShape(a.before_data, dt, who);
    collectShape(a.after_data, dt, who);
  }

  const ursDt = toIstDateStr(u.urs_updated_at || u.urs_created_at);
  const ursWho = cleanStr(u.actor_name);
  if (num(u.supplier1_id)) candidateIds.push({ supplierId: Number(u.supplier1_id), role: 'URS Supplier 1', selectedAt: ursDt, selectedBy: ursWho });
  if (num(u.supplier2_id)) candidateIds.push({ supplierId: Number(u.supplier2_id), role: 'URS Supplier 2', selectedAt: ursDt, selectedBy: ursWho });
  if (num(u.final_supplier_id)) candidateIds.push({ supplierId: Number(u.final_supplier_id), role: 'URS Final Supplier', selectedAt: ursDt, selectedBy: ursWho });

  for (const lp of linkedPos.rows) {
    if (num(lp.created_by) == null) continue;
    const poDt = toIstDateStr(lp.updated_at);
    const poWho = cleanStr(lp.actor_name);
    if (num(lp.vendor1_supplier_id)) candidateIds.push({ supplierId: Number(lp.vendor1_supplier_id), role: 'PO Vendor 1', selectedAt: poDt, selectedBy: poWho });
    if (num(lp.vendor2_supplier_id)) candidateIds.push({ supplierId: Number(lp.vendor2_supplier_id), role: 'PO Vendor 2', selectedAt: poDt, selectedBy: poWho });
    if (num(lp.final_vendor_supplier_id)) candidateIds.push({ supplierId: Number(lp.final_vendor_supplier_id), role: 'PO Final Vendor', selectedAt: poDt, selectedBy: poWho });
  }

  // Also check if an existing register row already holds prior vendors
  const existingRowRes = await db.query<{ vendor_entries: unknown }>(
    'SELECT vendor_entries FROM vendor_selection_register WHERE erp_ref_id = $1',
    [`URS:${ursId}`],
  );
  const priorEntries = existingRowRes.rows[0] ? parseJsonEntries(existingRowRes.rows[0].vendor_entries) : [];

  if (candidateIds.length === 0 && priorEntries.length === 0) {
    return { registered: false, changed: false };
  }

  const supplierNames = await resolveSupplierNames(
    db,
    candidateIds.map((c) => c.supplierId),
  );
  const newEntries: VendorEntry[] = candidateIds
    .map((c) => ({
      supplierId: c.supplierId,
      supplierName: supplierNames.get(c.supplierId) ?? '',
      role: c.role,
      selectedAt: c.selectedAt,
      selectedBy: c.selectedBy,
    }))
    .filter((c) => c.supplierName !== '');

  const vendors = mergeVendorEntries(priorEntries, newEntries);
  if (vendors.length === 0) return { registered: false, changed: false };

  // Remove any legacy standalone PO_LINE row if one was somehow inserted before URS linkage.
  const erpPoIds = linkedPos.rows.filter((p) => num(p.created_by) != null).map((p) => Number(p.po_line_id));
  if (erpPoIds.length > 0) {
    const legacyRefs = erpPoIds.map((pid) => `PO_LINE:${pid}`);
    await db.query(
      'DELETE FROM vendor_selection_register WHERE erp_ref_id = ANY($1) AND urs_id IS NULL',
      [legacyRefs],
    );
  }

  const erpPos = linkedPos.rows.filter((p) => num(p.created_by) != null);
  const primaryPo = erpPos.find((p) => p.status !== 'CANCELLED') ?? erpPos[0] ?? null;
  const poNos = Array.from(new Set(erpPos.map((p) => cleanStr(p.po_no)).filter(Boolean)));
  const poStatuses = erpPos.map((p) => cleanStr(p.status));

  let requestRef = cleanStr(u.urs_no);
  if (cleanStr(u.indent_no)) {
    requestRef = poNos.length > 0
      ? `${cleanStr(u.indent_no)} / ${poNos.join(', ')} (${cleanStr(u.urs_no)})`
      : `${cleanStr(u.indent_no)} (${cleanStr(u.urs_no)})`;
  } else if (poNos.length > 0) {
    requestRef = `${poNos.join(', ')} (${cleanStr(u.urs_no)})`;
  }

  let effectiveActorId = num(actorUserId) ?? num(u.urs_updated_by) ?? num(u.urs_created_by);
  let effectiveActorName = cleanStr(u.actor_name);
  if (!effectiveActorName && audits.rows.length > 0) {
    const lastAudit = audits.rows[audits.rows.length - 1]!;
    effectiveActorId = effectiveActorId ?? num(lastAudit.actor_user_id);
    effectiveActorName = cleanStr(lastAudit.actor_name);
  }
  if (!effectiveActorName && primaryPo) {
    effectiveActorId = effectiveActorId ?? num(primaryPo.updated_by) ?? num(primaryPo.created_by);
    effectiveActorName = cleanStr(primaryPo.actor_name);
  }
  if (effectiveActorId && !effectiveActorName) {
    const uRow = await db.query<{ employee_name: string }>('SELECT employee_name FROM users WHERE id = $1', [effectiveActorId]);
    effectiveActorName = cleanStr(uRow.rows[0]?.employee_name);
  }

  const hasFinalVendor =
    num(u.final_supplier_id) != null ||
    erpPos.some((p) => num(p.final_vendor_supplier_id) != null);

  return saveRegisterRecord(db, {
    erpRefId: `URS:${ursId}`,
    sourceType: 'URS',
    ursId,
    ursNo: cleanStr(u.urs_no),
    indentId: num(u.indent_id),
    indentLineId: num(u.indent_line_id),
    poId: primaryPo ? Number(primaryPo.po_id) : num(u.po_id),
    poLineId: primaryPo ? Number(primaryPo.po_line_id) : num(u.po_line_id),
    requestRef,
    itemId: Number(u.item_id),
    itemCode: cleanStr(u.item_code),
    itemName: cleanStr(u.item_description),
    itemSpecification: cleanStr(u.item_spec),
    uomCode: cleanStr(u.uom_code),
    vendors,
    selectionDate: toIstDateStr(u.urs_updated_at || u.urs_created_at || primaryPo?.updated_at),
    selectedByUserId: effectiveActorId,
    selectedByName: effectiveActorName,
    selectionStatus: deriveSelectionStatus({
      poStatuses,
      poNos,
      hasFinalVendor,
      vendorCount: vendors.length,
    }),
  });
}

/**
 * Registers or updates vendor selection from a PO line.
 * If the PO line fulfils one or more URS forms, routes into `upsertVendorSelectionFromUrs`
 * so the item-wise URS record and its PO line stay combined on one `URS:<id>` entry.
 */
export async function upsertVendorSelectionFromPoLine(
  db: DbHandle,
  poLineId: number,
  actorUserId?: number | null,
): Promise<{ registered: boolean; changed: boolean }> {
  const linkedUrs = await db.query<{ id: number }>(
    `SELECT DISTINCT u.id
       FROM urs_forms u
      WHERE u.po_line_id = $1
         OR EXISTS (
              SELECT 1 FROM po_indent_sources pis
               WHERE pis.po_line_id = $1 AND pis.indent_line_id = u.indent_line_id
            )
      ORDER BY u.id ASC`,
    [poLineId],
  );
  if (linkedUrs.rows.length > 0) {
    let anyRegistered = false;
    let anyChanged = false;
    for (const r of linkedUrs.rows) {
      const res = await upsertVendorSelectionFromUrs(db, Number(r.id), actorUserId);
      if (res.registered) anyRegistered = true;
      if (res.changed) anyChanged = true;
    }
    return { registered: anyRegistered, changed: anyChanged };
  }

  const lineRes = await db.query<{
    po_line_id: number;
    po_id: number;
    po_no: string;
    po_date: unknown;
    status: string;
    created_by: number | null;
    updated_by: number | null;
    updated_at: unknown;
    created_at: unknown;
    item_id: number;
    item_code: string;
    item_description: string;
    item_spec: string;
    uom_code: string;
    vendor1_supplier_id: number | null;
    vendor2_supplier_id: number | null;
    final_vendor_supplier_id: number | null;
    actor_name: string | null;
    indent_nos: string | null;
  }>(
    `SELECT pol.id AS po_line_id, poh.id AS po_id, poh.po_no, poh.po_date, poh.status,
            poh.created_by, poh.updated_by, poh.updated_at, poh.created_at,
            pol.item_id, COALESCE(NULLIF(i.item_code, ''), pol.item_code) AS item_code,
            COALESCE(NULLIF(i.item_description, ''), pol.item_description) AS item_description,
            COALESCE(NULLIF(pol.item_specification, ''), i.item_specification, '') AS item_spec,
            COALESCE(uom_l.code, uom_i.code, '') AS uom_code,
            pol.vendor1_supplier_id, pol.vendor2_supplier_id, pol.final_vendor_supplier_id,
            COALESCE(uu.employee_name, cu.employee_name) AS actor_name,
            (SELECT string_agg(DISTINCT pih.indent_no, ', ' ORDER BY pih.indent_no)
               FROM po_indent_sources pis
               JOIN purchase_indent_headers pih ON pih.id = pis.indent_id
              WHERE pis.po_line_id = pol.id) AS indent_nos
       FROM purchase_order_lines pol
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
       JOIN items i ON i.id = pol.item_id
       LEFT JOIN lookups uom_l ON uom_l.id = COALESCE(pol.uom_id, i.uom_id)
       LEFT JOIN lookups uom_i ON uom_i.id = i.uom_id
       LEFT JOIN users uu ON uu.id = poh.updated_by
       LEFT JOIN users cu ON cu.id = poh.created_by
      WHERE pol.id = $1`,
    [poLineId],
  );
  const pl = lineRes.rows[0];
  if (!pl || num(pl.created_by) == null) return { registered: false, changed: false };

  const dt = toIstDateStr(pl.updated_at || pl.po_date || pl.created_at);
  const who = cleanStr(pl.actor_name);
  const candidates: Array<{ supplierId: number; role: string }> = [];
  if (num(pl.vendor1_supplier_id)) candidates.push({ supplierId: Number(pl.vendor1_supplier_id), role: 'PO Vendor 1' });
  if (num(pl.vendor2_supplier_id)) candidates.push({ supplierId: Number(pl.vendor2_supplier_id), role: 'PO Vendor 2' });
  if (num(pl.final_vendor_supplier_id)) candidates.push({ supplierId: Number(pl.final_vendor_supplier_id), role: 'PO Final Vendor' });

  const existingRowRes = await db.query<{ vendor_entries: unknown }>(
    'SELECT vendor_entries FROM vendor_selection_register WHERE erp_ref_id = $1',
    [`PO_LINE:${poLineId}`],
  );
  const priorEntries = existingRowRes.rows[0] ? parseJsonEntries(existingRowRes.rows[0].vendor_entries) : [];
  if (candidates.length === 0 && priorEntries.length === 0) return { registered: false, changed: false };

  const names = await resolveSupplierNames(db, candidates.map((c) => c.supplierId));
  const additions: VendorEntry[] = candidates
    .map((c) => ({
      supplierId: c.supplierId,
      supplierName: names.get(c.supplierId) ?? '',
      role: c.role,
      selectedAt: dt,
      selectedBy: who,
    }))
    .filter((x) => x.supplierName !== '');
  const vendors = mergeVendorEntries(priorEntries, additions);
  if (vendors.length === 0) return { registered: false, changed: false };

  const effectiveActorId = num(actorUserId) ?? num(pl.updated_by) ?? num(pl.created_by);
  let effectiveActorName = who;
  if (effectiveActorId && !effectiveActorName) {
    const uRow = await db.query<{ employee_name: string }>('SELECT employee_name FROM users WHERE id = $1', [effectiveActorId]);
    effectiveActorName = cleanStr(uRow.rows[0]?.employee_name);
  }

  const requestRef = cleanStr(pl.indent_nos)
    ? `${cleanStr(pl.indent_nos)} / ${cleanStr(pl.po_no)}`
    : cleanStr(pl.po_no);

  return saveRegisterRecord(db, {
    erpRefId: `PO_LINE:${poLineId}`,
    sourceType: 'PO_LINE',
    ursId: null,
    ursNo: null,
    indentId: null,
    indentLineId: null,
    poId: Number(pl.po_id),
    poLineId,
    requestRef,
    itemId: Number(pl.item_id),
    itemCode: cleanStr(pl.item_code),
    itemName: cleanStr(pl.item_description),
    itemSpecification: cleanStr(pl.item_spec),
    uomCode: cleanStr(pl.uom_code),
    vendors,
    selectionDate: dt,
    selectedByUserId: effectiveActorId,
    selectedByName: effectiveActorName,
    selectionStatus: deriveSelectionStatus({
      poStatuses: [cleanStr(pl.status)],
      poNos: [cleanStr(pl.po_no)],
      hasFinalVendor: num(pl.final_vendor_supplier_id) != null,
      vendorCount: vendors.length,
    }),
  });
}

export async function upsertVendorSelectionForPo(
  db: DbHandle,
  poId: number,
  actorUserId?: number | null,
): Promise<void> {
  const lines = await db.query<{ id: number }>(
    'SELECT id FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no ASC, id ASC',
    [poId],
  );
  for (const line of lines.rows) {
    await upsertVendorSelectionFromPoLine(db, Number(line.id), actorUserId);
  }
}

export interface BackfillStats {
  totalUrsScanned: number;
  ursWithVendors: number;
  excludedEmptyUrs: number;
  erpPoLinesWithVendors: number;
  excludedExternalPoLines: number;
  totalRegistered: number;
  changedRows: number;
  uniqueItems: number;
  uniqueVendors: number;
  uniqueUsers: number;
}

/**
 * Idempotent full backfill across all historical `urs_forms` and ERP `purchase_order_lines`.
 * Preserves existing `vendor_entries`, `sheet_row`, and `last_synced_at` when unchanged.
 */
export async function backfillVendorSelectionRegister(existingDb?: DbHandle): Promise<BackfillStats> {
  const run = async (db: DbHandle): Promise<BackfillStats> => {
    const ursRows = await db.query<{ id: number }>('SELECT id FROM urs_forms ORDER BY id ASC');
    let ursWithVendors = 0;
    let excludedEmptyUrs = 0;
    let changedRows = 0;

    for (const r of ursRows.rows) {
      const res = await upsertVendorSelectionFromUrs(db, Number(r.id));
      if (res.registered) ursWithVendors += 1;
      else excludedEmptyUrs += 1;
      if (res.changed) changedRows += 1;
    }

    const poLines = await db.query<{ id: number }>(
      `SELECT pol.id
         FROM purchase_order_lines pol
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
        WHERE poh.created_by IS NOT NULL
          AND (pol.vendor1_supplier_id IS NOT NULL OR pol.vendor2_supplier_id IS NOT NULL OR pol.final_vendor_supplier_id IS NOT NULL)
        ORDER BY pol.id ASC`,
    );
    let erpPoLinesWithVendors = 0;
    for (const r of poLines.rows) {
      const res = await upsertVendorSelectionFromPoLine(db, Number(r.id));
      if (res.registered) erpPoLinesWithVendors += 1;
      if (res.changed) changedRows += 1;
    }

    const extCount = await db.query<{ n: string }>(
      `SELECT COUNT(*) AS n
         FROM purchase_order_lines pol
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
        WHERE poh.created_by IS NULL`,
    );

    const recon = await getVendorSelectionReconciliation(db);
    return {
      totalUrsScanned: ursRows.rows.length,
      ursWithVendors,
      excludedEmptyUrs,
      erpPoLinesWithVendors,
      excludedExternalPoLines: Number(extCount.rows[0]?.n ?? 0),
      totalRegistered: recon.totalRecords,
      changedRows,
      uniqueItems: recon.uniqueItems,
      uniqueVendors: recon.uniqueVendors,
      uniqueUsers: recon.uniqueUsers,
    };
  };

  if (existingDb) return run(existingDb);
  return withTransaction((tx) => run(tx));
}

export async function getVendorSelectionReconciliation(db: DbHandle = defaultDb()): Promise<{
  totalRecords: number;
  syncedRecords: number;
  pendingRecords: number;
  failedRecords: number;
  uniqueItems: number;
  uniqueVendors: number;
  uniqueUsers: number;
  maxVendorsPerRecord: number;
}> {
  const rows = await db.query<{
    item_id: number;
    vendor_entries: unknown;
    selected_by_name: string;
    sync_status: string;
  }>('SELECT item_id, vendor_entries, selected_by_name, sync_status FROM vendor_selection_register ORDER BY id ASC');

  const items = new Set<number>();
  const vendors = new Set<number>();
  const users = new Set<string>();
  let syncedRecords = 0;
  let pendingRecords = 0;
  let failedRecords = 0;
  let maxVendorsPerRecord = 0;

  for (const r of rows.rows) {
    items.add(Number(r.item_id));
    if (cleanStr(r.selected_by_name)) users.add(cleanStr(r.selected_by_name));
    const ve = parseJsonEntries(r.vendor_entries);
    if (ve.length > maxVendorsPerRecord) maxVendorsPerRecord = ve.length;
    for (const v of ve) vendors.add(v.supplierId);
    if (r.sync_status === 'SYNCED') syncedRecords += 1;
    else if (r.sync_status === 'FAILED') failedRecords += 1;
    else pendingRecords += 1;
  }

  return {
    totalRecords: rows.rows.length,
    syncedRecords,
    pendingRecords,
    failedRecords,
    uniqueItems: items.size,
    uniqueVendors: vendors.size,
    uniqueUsers: users.size,
    maxVendorsPerRecord,
  };
}

function mapRegisterRow(r: {
  id: number;
  erp_ref_id: string;
  selection_date: unknown;
  item_code: string;
  item_name: string;
  item_specification: string;
  uom_code: string;
  request_ref: string;
  vendor_entries: unknown;
  selected_by_name: string;
  selection_status: string;
  last_synced_at: unknown;
  updated_at: unknown;
}, nowLabel: string): RegisterSyncRow {
  return {
    id: Number(r.id),
    erpRefId: cleanStr(r.erp_ref_id),
    selectionDate: toIstDateStr(r.selection_date),
    itemCode: cleanStr(r.item_code),
    itemName: cleanStr(r.item_name),
    itemSpecification: cleanStr(r.item_specification),
    uomCode: cleanStr(r.uom_code),
    requestRef: cleanStr(r.request_ref),
    vendors: parseJsonEntries(r.vendor_entries),
    selectedByName: cleanStr(r.selected_by_name),
    selectionStatus: cleanStr(r.selection_status),
    lastUpdatedLabel: nowLabel,
  };
}

export async function loadAllRegisterRows(nowLabel: string, db: DbHandle = defaultDb()): Promise<RegisterSyncRow[]> {
  const res = await db.query<{
    id: number;
    erp_ref_id: string;
    selection_date: unknown;
    item_code: string;
    item_name: string;
    item_specification: string;
    uom_code: string;
    request_ref: string;
    vendor_entries: unknown;
    selected_by_name: string;
    selection_status: string;
    last_synced_at: unknown;
    updated_at: unknown;
  }>(
    `SELECT id, erp_ref_id, selection_date, item_code, item_name, item_specification, uom_code,
            request_ref, vendor_entries, selected_by_name, selection_status, last_synced_at, updated_at
       FROM vendor_selection_register
      ORDER BY selection_date ASC NULLS LAST, id ASC`,
  );
  return res.rows.map((r) => mapRegisterRow(r, nowLabel));
}

export async function loadDueRegisterRows(limit: number, nowLabel: string, db: DbHandle = defaultDb()): Promise<RegisterSyncRow[]> {
  const res = await db.query<{
    id: number;
    erp_ref_id: string;
    selection_date: unknown;
    item_code: string;
    item_name: string;
    item_specification: string;
    uom_code: string;
    request_ref: string;
    vendor_entries: unknown;
    selected_by_name: string;
    selection_status: string;
    last_synced_at: unknown;
    updated_at: unknown;
  }>(
    `SELECT id, erp_ref_id, selection_date, item_code, item_name, item_specification, uom_code,
            request_ref, vendor_entries, selected_by_name, selection_status, last_synced_at, updated_at
       FROM vendor_selection_register
      WHERE sync_status IN ('PENDING', 'FAILED')
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      ORDER BY id ASC
      LIMIT $1`,
    [limit],
  );
  return res.rows.map((r) => mapRegisterRow(r, nowLabel));
}

export async function markRegisterRowsSynced(
  assignments: ReadonlyArray<{ id: number; sheetRow: number }>,
  db: DbHandle = defaultDb(),
): Promise<void> {
  if (assignments.length === 0) return;
  for (const a of assignments) {
    await db.query(
      `UPDATE vendor_selection_register
          SET sync_status = 'SYNCED',
              sheet_row = $2,
              attempts = 0,
              next_attempt_at = NULL,
              last_error = NULL,
              last_synced_at = now(),
              updated_at = now()
        WHERE id = $1`,
      [a.id, a.sheetRow],
    );
  }
}

export async function markRegisterRowsFailed(
  ids: readonly number[],
  errMsg: string,
  db: DbHandle = defaultDb(),
): Promise<void> {
  if (ids.length === 0) return;
  await db.query(
    `UPDATE vendor_selection_register
        SET sync_status = 'FAILED',
            attempts = attempts + 1,
            next_attempt_at = now() + (LEAST(1800, 60 * POWER(2, LEAST(attempts, 5))) || ' seconds')::interval,
            last_error = $2,
            updated_at = now()
      WHERE id = ANY($1)`,
    [ids, errMsg.slice(0, 500)],
  );
}

/** Check if vendor_selection_register already has any rows (used for first-boot auto-backfill). */
export async function countRegisterRows(db: DbHandle = defaultDb()): Promise<number> {
  const row = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM vendor_selection_register', []);
  return Number(row?.n ?? 0);
}
