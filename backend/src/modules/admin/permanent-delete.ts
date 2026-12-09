/**
 * Permanent delete of documents — Admin / Super Admin only (owner directive 3-Dec-2026, item 7).
 *
 * ONE mechanism behind every "Delete permanently" in the app (the document lists, Data Management's
 * hard delete and the test-record cleanup): Purchase Indent, Purchase Order, GRN, Quality Control
 * inspection, Requisition, Requisition issue slip, Store Direct Issue and Auto-Indent suggestion.
 *
 *   GET  /api/v1/admin/permanent-delete/:type/:id   the plan: what a delete would do (nothing written)
 *   POST /api/v1/admin/permanent-delete/:type/:id   { confirmNo, reason, allowReimport? } -> deletes, or 422 with the blockers
 *   POST /api/v1/admin/permanent-delete/batch        { documents: [{ type, id | docNo [, financialYear] }], reason, allowReimport?, dryRun?, confirm? }
 *     An Indent / PO / GRN number is unique only within its financial year (migration 120): a number
 *     that several documents carry is refused (422, the matches listed with id, FY and date) unless the
 *     financialYear (or the id) names one.
 *        several documents in one transaction, dependants first (BATCH_ORDER), all or nothing; a dry run by
 *        default (done, then rolled back); a real run needs confirm "DELETE <n> DOCUMENTS".
 *
 * The rules, checked again inside the transaction that deletes (the header row locked):
 *
 *  1. Who — system.admin (an Admin; a Super Admin holds every permission). Anyone else: 403, and the
 *     screens never offer the action.
 *  2. Confirmation — the document number typed (outer spaces and letter case ignored); a reason.
 *  3. Dependency guard — refused while another document still refers to it, whatever that document's
 *     status (a cancelled one too): a purchase order drawing on an indent line; a GRN against a
 *     purchase order or one of its lines; a QC inspection, an issue slip or a direct issue against a
 *     GRN (its lines, its MLNs); an issue slip against a requisition. The message names them; they are
 *     deleted first, one by one. Nothing is ever deleted that the plan did not list.
 *  4. Stock — a document that moved stock is deleted only once its stock effect has been reversed by
 *     its own cancel / reverse flow: a GRN only DRAFT or CANCELLED, an issue slip only REVERSED, a direct
 *     issue only CANCELLED, and then only if its stock_ledger rows net to exactly zero for every item.
 *     Those ledger rows (the movement and its reversal) are deleted with the document, so every item's
 *     ledger sum and items.live_stock_qty are unchanged (verified before commit) and no ledger row is
 *     left pointing at a document that no longer exists. A QC inspection belongs to its GRN's receipt
 *     (a pass released stock through the GRN's own ledger rows): it is deleted only once that GRN is
 *     cancelled. Indents, purchase orders, requisitions and auto-indent suggestions move no stock.
 *     A purchase order that still holds indent quantity (any status but CANCELLED) gives it back: the
 *     plan lists every indent line and quantity, and the indent's closed/open state is re-derived.
 *  5. Snapshot — one audit_logs row (action DELETE) holds every deleted row in full, table by table in
 *     restore (insert) order, the ledger rows included, and the before-image of every row whose link to
 *     the document the database clears (ON DELETE SET NULL: an auto-indent suggestion's indent, a store
 *     receipt hold's purchase order), so the document can be put back by hand.
 *  6. Tombstone (migration 108) — one deleted_document_tombstones row per deleted document, in the same
 *     transaction, pointing at that audit row: the sheet importer does not bring the document back.
 *  7. Test data — allowReimport: true (Admin only, like every delete here) writes the same snapshot and a
 *     tombstone with allow_reimport = TRUE, which the importer ignores: for test documents that held the
 *     numbers of genuine sheet documents. Every other delete writes allow_reimport = FALSE.
 */
import { Router } from 'express';
import { z } from 'zod';
import { withTransaction, withSnapshot, txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody, idParam } from '../../core/http.js';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../core/errors.js';
import { isFinancialYearLabel, fyDisplay } from '../../domain/financial-year.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditInReturningId, actorFrom, type AuditActor } from '../../core/audit.js';
import { recomputeIndentClosure } from '../../domain/quantities.js';
import { dec, toQty } from '../../domain/money.js';

export const PERMANENT_DELETE_TYPES = [
  'indent', 'po', 'grn', 'qc', 'requisition', 'requisition-issue', 'direct-issue', 'auto-indent',
] as const;
export type PermanentDeleteType = (typeof PERMANENT_DELETE_TYPES)[number];

/** The right that allows a permanent delete: an Admin's; a Super Admin holds every permission. */
export const PERMANENT_DELETE_RIGHT = 'system.admin';

const META: Record<PermanentDeleteType, { label: string; tombstone: string; auditEntity: string; where: string }> = {
  indent: { label: 'Purchase Indent', tombstone: 'INDENT', auditEntity: 'purchase_indent', where: 'Purchase Indent' },
  po: { label: 'Purchase Order', tombstone: 'PO', auditEntity: 'purchase_order', where: 'Purchase Order' },
  grn: { label: 'GRN', tombstone: 'GRN', auditEntity: 'grn', where: 'Goods Receipt' },
  qc: { label: 'QC inspection', tombstone: 'QC_INSPECTION', auditEntity: 'qc_inspection', where: 'Quality Control' },
  requisition: { label: 'Requisition', tombstone: 'REQUISITION', auditEntity: 'requisition', where: 'Requisition' },
  'requisition-issue': {
    label: 'Requisition issue slip', tombstone: 'REQUISITION_ISSUE', auditEntity: 'requisition_issue', where: 'Requisition',
  },
  'direct-issue': { label: 'Direct issue', tombstone: 'DIRECT_ISSUE', auditEntity: 'direct_issue', where: 'Store → Direct issue' },
  'auto-indent': { label: 'Auto-indent suggestion', tombstone: 'AUTO_INDENT', auditEntity: 'auto_indent', where: 'Inventory → Auto-indent' },
};

type Row = Record<string, unknown>;

/** A document that must be deleted before this one can be. */
export interface DependentDocument {
  type: PermanentDeleteType | null;
  label: string;
  docNo: string;
  status: string | null;
}

export interface StockEffectItem {
  itemId: number;
  itemCode: string;
  ledgerRows: number;
  /** inward - outward of this document's ledger rows for the item: must be 0 to delete. */
  netQty: string;
}

export interface PermanentDeletePlan {
  type: PermanentDeleteType;
  label: string;
  id: number;
  docNo: string;
  status: string | null;
  /** The text the user types to confirm (the document number). */
  confirmText: string;
  /** The header had no ERP creator: it came from the Google Sheet import. */
  wasSheetOwned: boolean;
  canDelete: boolean;
  /** Each reason the delete is refused; empty when it can go ahead. */
  blockers: string[];
  dependents: DependentDocument[];
  stock: { ledgerRows: number; items: StockEffectItem[]; rule: string };
  /** Rows the delete removes, table by table (the ledger rows included). */
  rows: { table: string; count: number }[];
  /** What else changes, named (indent quantity given back, links cleared). */
  effects: string[];
  warnings: string[];
}

interface Part {
  table: string; where: string; params: unknown[]; order: string;
  /**
   * Removed by the database's ON DELETE CASCADE when its parent row goes, never by a DELETE of its own:
   * a purchase order's frozen terms, whose guard (migration 078) refuses a direct delete while the
   * order exists. Snapshotted like every part, and checked to be gone afterwards.
   */
  cascade?: boolean;
}

interface Collected {
  plan: PermanentDeletePlan;
  header: Row;
  /** Insert (restore) order; deleted in reverse. */
  parts: Part[];
  /** This document's own stock_ledger rows. */
  ledgerWhere: { where: string; params: unknown[] } | null;
  /** Rows whose link to the document the database clears (ON DELETE SET NULL), kept as they were. */
  links: Part[];
  itemCodes: string[];
  /** Indents whose closed/open state is re-derived after the delete (a purchase order gave quantity back). */
  recomputeIndents: number[];
}

const norm = (s: unknown) => String(s ?? '').trim().toUpperCase();
const qtyText = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? String(Number(n.toFixed(4))) : String(v);
};
const nameStatus = (s: unknown) => (s == null ? '' : String(s).replace(/_/g, ' ').toLowerCase());

function listDocs(docs: DependentDocument[], max = 12): string {
  const shown = docs.slice(0, max).map((d) => `${d.docNo}${d.status ? ` (${nameStatus(d.status)})` : ''}`);
  return shown.join(', ') + (docs.length > max ? ` and ${docs.length - max} more` : '');
}

/** upper(btrim(item_code)) of the lines of a document, in line order, each code once (the tombstone's item_codes). */
async function itemCodesOf(tx: Queryable, table: string, fk: string, id: number, order: string[]): Promise<string[]> {
  // An issue slip line names only the item id; the others carry the code they were raised with.
  const code = table === 'requisition_issue_lines' ? 'i.item_code' : `COALESCE(NULLIF(btrim(l.item_code), ''), i.item_code)`;
  const rows = await txQuery<{ code: string | null }>(
    tx,
    `SELECT upper(btrim(${code})) AS code
       FROM ${table} l LEFT JOIN items i ON i.id = l.item_id
      WHERE l.${fk} = $1 ORDER BY ${order.map((c) => `l.${c}`).join(', ')}`,
    [id],
  );
  return [...new Set(rows.map((r) => r.code ?? '').filter((c) => c !== ''))];
}

/** The ledger rows of a document, per item, and the stock rule's verdict. */
async function stockOf(
  tx: Queryable, ledgerWhere: { where: string; params: unknown[] },
): Promise<{ ledgerRows: number; items: StockEffectItem[]; unbalanced: StockEffectItem[] }> {
  const rows = await txQuery<{ item_id: number; item_code: string | null; n: number; net: string }>(
    tx,
    `SELECT sl.item_id, i.item_code, COUNT(*)::int AS n, SUM(sl.inward_qty - sl.outward_qty)::text AS net
       FROM stock_ledger sl LEFT JOIN items i ON i.id = sl.item_id
      WHERE ${ledgerWhere.where}
      GROUP BY sl.item_id, i.item_code ORDER BY i.item_code`,
    ledgerWhere.params,
  );
  const items = rows.map((r) => ({
    itemId: Number(r.item_id), itemCode: r.item_code ?? `#${r.item_id}`, ledgerRows: Number(r.n), netQty: toQty(r.net),
  }));
  return {
    ledgerRows: items.reduce((a, i) => a + i.ledgerRows, 0),
    items,
    unbalanced: items.filter((i) => !dec(i.netQty).isZero()),
  };
}

function emptyPlan(type: PermanentDeleteType, id: number, header: Row, docNo: string, status: string | null, createdByColumn: boolean): PermanentDeletePlan {
  return {
    type, label: META[type].label, id, docNo, status, confirmText: docNo,
    wasSheetOwned: createdByColumn ? header.created_by == null : false,
    canDelete: false, blockers: [], dependents: [],
    stock: { ledgerRows: 0, items: [], rule: 'This document moves no stock.' },
    rows: [], effects: [], warnings: [],
  };
}

const lockSql = (lock: boolean) => (lock ? ' FOR UPDATE' : '');

/* ── One collector per document type ──────────────────────────────────────────── */

async function collectIndent(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM purchase_indent_headers WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('indent', id, h, String(h.indent_no), String(h.status), true);
  const lineIds = `(SELECT id FROM purchase_indent_lines WHERE indent_id = $1)`;
  const pos = await txQuery<{ po_no: string; status: string }>(
    tx,
    `SELECT DISTINCT poh.po_no, poh.status
       FROM po_indent_sources s
       JOIN purchase_order_lines pol ON pol.id = s.po_line_id
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE s.indent_id = $1 OR s.indent_line_id IN ${lineIds}
      ORDER BY poh.po_no`,
    [id],
  );
  plan.dependents = pos.map((p) => ({ type: 'po', label: 'Purchase Order', docNo: p.po_no, status: p.status }));
  if (pos.length > 0) {
    plan.blockers.push(
      `${pos.length} purchase order(s) draw on the lines of this indent: ${listDocs(plan.dependents)}. `
      + 'Delete those purchase orders first (Purchase Order tab); a cancelled one still refers to the indent.',
    );
  }
  const suggestions = await txQuery<{ id: number; item_code: string; status: string }>(
    tx, 'SELECT id, item_code, status FROM auto_indents WHERE indent_id = $1 ORDER BY id', [id],
  );
  for (const s of suggestions) {
    plan.effects.push(`Auto-indent suggestion AUTO-${s.id} (${s.item_code}, ${nameStatus(s.status)}) was converted into this indent: `
      + 'it stays, keeps the indent number as text, and its link to the indent is cleared.');
  }
  return {
    plan, header: h,
    parts: [
      { table: 'purchase_indent_headers', where: 'id = $1', params: [id], order: 'id' },
      { table: 'purchase_indent_lines', where: 'indent_id = $1', params: [id], order: 'line_no, id' },
      { table: 'indent_approvals', where: 'indent_id = $1', params: [id], order: 'id' },
      { table: 'indent_line_approvals', where: `indent_id = $1 OR indent_line_id IN ${lineIds}`, params: [id], order: 'id' },
      // URS forms (migration 148): removed with their lines by ON DELETE CASCADE; kept in the snapshot.
      { table: 'urs_forms', where: `indent_id = $1 OR indent_line_id IN ${lineIds}`, params: [id], order: 'id', cascade: true },
    ],
    ledgerWhere: null,
    links: suggestions.length ? [{ table: 'auto_indents', where: 'indent_id = $1', params: [id], order: 'id' }] : [],
    itemCodes: await itemCodesOf(tx, 'purchase_indent_lines', 'indent_id', id, ['line_no', 'id']),
    recomputeIndents: [],
  };
}

async function collectPo(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM purchase_order_headers WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('po', id, h, String(h.po_no), String(h.status), true);
  const lineIds = `(SELECT id FROM purchase_order_lines WHERE po_id = $1)`;
  const grns = await txQuery<{ id: number; grn_no: string; status: string }>(
    tx,
    `SELECT DISTINCT g.id, g.grn_no, g.status FROM grn_headers g
      WHERE g.po_id = $1 OR g.id IN (SELECT grn_id FROM grn_lines WHERE po_line_id IN ${lineIds})
      ORDER BY g.grn_no`,
    [id],
  );
  plan.dependents = grns.map((g) => ({ type: 'grn', label: 'GRN', docNo: g.grn_no, status: g.status }));
  if (grns.length > 0) {
    plan.blockers.push(
      `${grns.length} GRN(s) are recorded against this purchase order: ${listDocs(plan.dependents)}. `
      + 'Delete those GRNs first (Goods Receipt tab; a posted GRN is cancelled before it can be deleted).',
    );
  }
  // Stock movements naming its lines that belong to another document (a GRN normally, already listed).
  const foreign = await txQuery<{ reference_type: string; reference_id: number | null; reference_no: string }>(
    tx,
    `SELECT DISTINCT reference_type, reference_id, reference_no FROM stock_ledger
      WHERE po_line_id IN ${lineIds} ORDER BY reference_type, reference_no`,
    [id],
  );
  // By the GRN's id, never its number: a GRN number is unique only within its financial year (migration 120).
  const grnIds = new Set(grns.map((g) => Number(g.id)));
  const unlisted = foreign.filter((f) => !(f.reference_type === 'GRN' && f.reference_id != null && grnIds.has(Number(f.reference_id))));
  if (unlisted.length > 0) {
    plan.blockers.push(`Stock movements of ${unlisted.map((f) => `${f.reference_type} ${f.reference_no}`).join(', ')} `
      + 'name the lines of this purchase order. Delete those documents first.');
  }
  // Indent quantity this order still holds (a cancelled order holds none: v_indent_line_balance).
  let recomputeIndents: number[] = [];
  if (h.status !== 'CANCELLED') {
    const held = await txQuery<{ indent_id: number; indent_no: string; line_no: number; item_code: string; qty: string }>(
      tx,
      `SELECT il.indent_id, ih.indent_no, il.line_no, il.item_code, SUM(s.consumed_qty)::text AS qty
         FROM po_indent_sources s
         JOIN purchase_indent_lines il ON il.id = s.indent_line_id
         JOIN purchase_indent_headers ih ON ih.id = il.indent_id
        WHERE s.po_line_id IN ${lineIds}
        GROUP BY il.indent_id, ih.indent_no, il.line_no, il.item_code
        ORDER BY ih.indent_no, il.line_no`,
      [id],
    );
    for (const x of held) {
      plan.effects.push(`Indent ${x.indent_no} line ${x.line_no} (${x.item_code}): ${qtyText(x.qty)} goes back to pending for PO.`);
    }
    if (held.length > 0) {
      plan.warnings.push(`This purchase order is ${nameStatus(h.status)}, not cancelled: deleting it gives its indent quantity back `
        + '(listed above). Cancel it instead if the order was really placed.');
    }
    recomputeIndents = [...new Set(held.map((x) => Number(x.indent_id)))];
  }
  const holds = await txQuery<{ n: number }>(
    tx, `SELECT COUNT(*)::int AS n FROM store_grn_link_holds WHERE po_id = $1 OR po_line_id IN ${lineIds}`, [id],
  );
  const holdCount = Number(holds[0]?.n ?? 0);
  if (holdCount > 0) {
    plan.effects.push(`${holdCount} store receipt(s) awaiting link name this purchase order: they stay, keep its number `
      + 'and count as naming a purchase order the ERP does not hold (their link is cleared).');
  }
  return {
    plan, header: h,
    parts: [
      { table: 'purchase_order_headers', where: 'id = $1', params: [id], order: 'id' },
      { table: 'purchase_order_lines', where: 'po_id = $1', params: [id], order: 'line_no, id' },
      { table: 'po_indent_sources', where: `po_line_id IN ${lineIds}`, params: [id], order: 'id' },
      // Frozen terms (migration 078): removed with the order by its ON DELETE CASCADE, the only way the
      // terms guard allows for an issued order.
      { table: 'purchase_order_terms', where: 'po_id = $1', params: [id], order: 'id', cascade: true },
      { table: 'purchase_order_terms_revisions', where: 'po_id = $1', params: [id], order: 'revision', cascade: true },
      { table: 'supplier_mapping_exceptions', where: 'po_id = $1', params: [id], order: 'id' },
      // URS forms of Direct lines (migration 148): removed with their lines by ON DELETE CASCADE; kept in the snapshot.
      { table: 'urs_forms', where: `po_id = $1 OR po_line_id IN ${lineIds}`, params: [id], order: 'id', cascade: true },
    ],
    ledgerWhere: null,
    links: holdCount > 0
      ? [{ table: 'store_grn_link_holds', where: `po_id = $1 OR po_line_id IN ${lineIds}`, params: [id], order: 'id' }]
      : [],
    itemCodes: await itemCodesOf(tx, 'purchase_order_lines', 'po_id', id, ['line_no', 'id']),
    recomputeIndents,
  };
}

async function collectGrn(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM grn_headers WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('grn', id, h, String(h.grn_no), String(h.status), true);
  const lineIds = `(SELECT id FROM grn_lines WHERE grn_id = $1)`;
  const mlns = `(SELECT mln_no FROM grn_line_mlns WHERE (grn_id = $1 OR grn_line_id IN ${lineIds}) AND COALESCE(mln_no, '') <> '')`;
  const ledgerWhere = { where: `sl.reference_type = 'GRN' AND sl.reference_id = $1`, params: [id] };

  if (!['DRAFT', 'CANCELLED'].includes(String(h.status))) {
    plan.blockers.push(`GRN ${h.grn_no} is ${nameStatus(h.status)}: its material is in stock and counts as received on its `
      + 'purchase order. Cancel it first (GRN → Cancel reverses its stock and its stock ledger entries); '
      + 'only a draft or cancelled GRN can be deleted permanently.');
  }
  const qc = await txQuery<{ id: number; item_code: string; status: string }>(
    tx, `SELECT id, item_code, status FROM qc_inspections WHERE grn_id = $1 OR grn_line_id IN ${lineIds} ORDER BY id`, [id],
  );
  const qcDocs: DependentDocument[] = qc.map((q) => ({ type: 'qc', label: 'QC inspection', docNo: `QC-${q.id}`, status: q.status }));
  if (qc.length > 0) {
    plan.blockers.push(`${qc.length} quality inspection record(s) are recorded against this GRN: `
      + `${qc.map((q) => `QC-${q.id} (${q.item_code}, ${nameStatus(q.status)})`).join(', ')}. `
      + 'Delete them first (Quality Control tab).');
  }
  const issues = await txQuery<{ type: PermanentDeleteType | null; label: string; doc_no: string; status: string | null }>(
    tx,
    `SELECT 'requisition-issue' AS type, 'Requisition issue slip' AS label, ri.issue_slip_no AS doc_no, ri.status
       FROM requisition_issue_lines ril JOIN requisition_issues ri ON ri.id = ril.requisition_issue_id
      WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(ril.mln_allocations) = 'array'
                                   THEN ril.mln_allocations ELSE '[]'::jsonb END) a WHERE a->>'mlnNo' IN ${mlns})
     UNION
     SELECT 'direct-issue', 'Direct issue', dh.issue_no, dh.status
       FROM direct_issue_lines dl JOIN direct_issue_headers dh ON dh.id = dl.direct_issue_id
      WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(dl.mln_allocations) = 'array'
                                   THEN dl.mln_allocations ELSE '[]'::jsonb END) a WHERE a->>'mlnNo' IN ${mlns})
     UNION
     SELECT CASE sl.reference_type WHEN 'REQUISITION' THEN 'requisition-issue' WHEN 'DIRECT_ISSUE' THEN 'direct-issue' END,
            CASE sl.reference_type WHEN 'REQUISITION' THEN 'Requisition issue slip' WHEN 'DIRECT_ISSUE' THEN 'Direct issue'
                 ELSE sl.reference_type END,
            sl.reference_no, NULL
       FROM stock_ledger sl
      WHERE (sl.mln_no IN ${mlns} OR sl.grn_line_id IN ${lineIds})
        AND NOT (sl.reference_type = 'GRN' AND sl.reference_id = $1)
      ORDER BY 3`,
    [id],
  );
  const issueDocs = new Map<string, DependentDocument>();
  for (const r of issues) {
    const key = `${r.label}|${r.doc_no}`;
    const prev = issueDocs.get(key);
    if (!prev || (prev.status == null && r.status != null)) {
      issueDocs.set(key, { type: r.type, label: r.label, docNo: r.doc_no, status: r.status });
    }
  }
  if (issueDocs.size > 0) {
    plan.blockers.push(`${issueDocs.size} issue(s) drew material from this GRN's MLNs or lines: `
      + `${[...issueDocs.values()].map((d) => `${d.label} ${d.docNo}${d.status ? ` (${nameStatus(d.status)})` : ''}`).join(', ')}. `
      + 'Delete those issues first (a posted one is reversed or cancelled before it can be deleted).');
  }
  plan.dependents = [...qcDocs, ...issueDocs.values()];

  const stock = await stockOf(tx, ledgerWhere);
  plan.stock = {
    ledgerRows: stock.ledgerRows, items: stock.items,
    rule: stock.ledgerRows === 0
      ? 'No stock ledger entries: this GRN never put material into stock.'
      : `Its ${stock.ledgerRows} stock ledger entr${stock.ledgerRows === 1 ? 'y' : 'ies'} (receipt and reversal) net to zero for every item `
        + 'and are deleted with it: live stock and every ledger balance stay exactly as they are.',
  };
  if (stock.unbalanced.length > 0) {
    plan.blockers.push(`Its stock ledger entries do not net to zero (${stock.unbalanced.map((i) => `${i.itemCode} ${i.netQty}`).join(', ')}): `
      + 'its stock effect has not been fully reversed, so deleting it would change stock. Nothing can be deleted until '
      + 'the receipt is reversed through GRN → Cancel.');
  }
  const holds = await txQuery<{ n: number }>(
    tx, `SELECT COUNT(*)::int AS n FROM store_grn_link_holds WHERE grn_id = $1 OR grn_line_id IN ${lineIds}`, [id],
  );
  if (Number(holds[0]?.n ?? 0) > 0) {
    plan.effects.push(`${holds[0]!.n} store receipt hold record(s) of this GRN are deleted with it (they are in the snapshot).`);
  }
  return {
    plan, header: h,
    parts: [
      { table: 'grn_headers', where: 'id = $1', params: [id], order: 'id' },
      { table: 'grn_lines', where: 'grn_id = $1', params: [id], order: 'line_no, id' },
      { table: 'grn_line_mlns', where: `grn_id = $1 OR grn_line_id IN ${lineIds}`, params: [id], order: 'id' },
      { table: 'store_grn_link_holds', where: `grn_id = $1 OR grn_line_id IN ${lineIds}`, params: [id], order: 'id' },
      { table: 'supplier_mapping_exceptions', where: 'grn_id = $1', params: [id], order: 'id' },
    ],
    ledgerWhere,
    links: [],
    itemCodes: await itemCodesOf(tx, 'grn_lines', 'grn_id', id, ['line_no', 'id']),
    recomputeIndents: [],
  };
}

async function collectQc(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM qc_inspections WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('qc', id, h, `QC-${id}`, String(h.status), false);
  const grn = await txQueryOne<{ grn_no: string; status: string }>(tx, 'SELECT grn_no, status FROM grn_headers WHERE id = $1', [h.grn_id]);
  if (grn && !['DRAFT', 'CANCELLED'].includes(grn.status)) {
    plan.blockers.push(`QC-${id} (${h.item_code}) belongs to GRN ${grn.grn_no}, which is ${nameStatus(grn.status)}: the inspection `
      + 'is part of that live receipt (its decision releases or holds the material in stock). Cancel the GRN first '
      + '(its cancel reverses whatever the inspection released); then the inspection can be deleted.');
  }
  plan.stock.rule = 'An inspection has no stock entries of its own: stock it released is on its GRN\'s ledger, reversed when the GRN was cancelled.';
  plan.warnings.push(`GRN ${grn?.grn_no ?? `#${String(h.grn_id)}`} is kept; only this inspection record is removed.`);
  return {
    plan, header: h,
    parts: [{ table: 'qc_inspections', where: 'id = $1', params: [id], order: 'id' }],
    ledgerWhere: null, links: [],
    itemCodes: [norm(h.item_code)].filter(Boolean),
    recomputeIndents: [],
  };
}

async function collectRequisition(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM requisition_headers WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('requisition', id, h, String(h.requisition_no), String(h.status), true);
  const slips = await txQuery<{ issue_slip_no: string; status: string }>(
    tx, 'SELECT issue_slip_no, status FROM requisition_issues WHERE requisition_id = $1 ORDER BY id', [id],
  );
  plan.dependents = slips.map((s) => ({ type: 'requisition-issue', label: 'Requisition issue slip', docNo: s.issue_slip_no, status: s.status }));
  if (slips.length > 0) {
    plan.blockers.push(`${slips.length} issue slip(s) were issued against this requisition: ${listDocs(plan.dependents)}. `
      + 'Delete those slips first (a posted slip is reversed before it can be deleted).');
  }
  const moves = await txQuery<{ reference_no: string }>(
    tx,
    `SELECT DISTINCT reference_no FROM stock_ledger WHERE reference_type = 'REQUISITION' AND reference_id = $1
        AND reference_no NOT IN (SELECT issue_slip_no FROM requisition_issues WHERE requisition_id = $1)`,
    [id],
  );
  if (moves.length > 0) {
    plan.blockers.push(`Stock movements are recorded against this requisition under ${moves.map((m) => m.reference_no).join(', ')}, `
      + 'which is not one of its issue slips. Nothing can be deleted while they stand.');
  }
  plan.warnings.push('The Requisition sheet rows the ERP wrote for it are marked "DELETED IN ERP" by the sheet write-back.');
  return {
    plan, header: h,
    parts: [
      { table: 'requisition_headers', where: 'id = $1', params: [id], order: 'id' },
      { table: 'requisition_lines', where: 'requisition_id = $1', params: [id], order: 'line_no, id' },
      { table: 'requisition_approvals', where: 'requisition_id = $1', params: [id], order: 'id' },
    ],
    ledgerWhere: null, links: [],
    itemCodes: await itemCodesOf(tx, 'requisition_lines', 'requisition_id', id, ['line_no', 'id']),
    recomputeIndents: [],
  };
}

async function collectRequisitionIssue(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM requisition_issues WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('requisition-issue', id, h, String(h.issue_slip_no), String(h.status), true);
  const ledgerWhere = {
    where: `sl.reference_type = 'REQUISITION' AND sl.reference_id = $1 AND sl.reference_no = $2`,
    params: [h.requisition_id, h.issue_slip_no],
  };
  if (h.status !== 'REVERSED') {
    plan.blockers.push(`Issue slip ${h.issue_slip_no} is ${nameStatus(h.status)}: its material left stock. Reverse it first `
      + '(Requisition → issue slip → Reverse gives the stock back); only a reversed slip can be deleted permanently.');
  }
  const stock = await stockOf(tx, ledgerWhere);
  plan.stock = {
    ledgerRows: stock.ledgerRows, items: stock.items,
    rule: stock.ledgerRows === 0
      ? 'No stock ledger entries.'
      : `Its ${stock.ledgerRows} stock ledger entr${stock.ledgerRows === 1 ? 'y' : 'ies'} (issue and reversal) net to zero for every item `
        + 'and are deleted with it: live stock and every ledger balance stay exactly as they are.',
  };
  if (stock.unbalanced.length > 0) {
    plan.blockers.push(`Its stock ledger entries do not net to zero (${stock.unbalanced.map((i) => `${i.itemCode} ${i.netQty}`).join(', ')}): `
      + 'its stock effect has not been fully reversed.');
  }
  const req = await txQueryOne<{ requisition_no: string }>(tx, 'SELECT requisition_no FROM requisition_headers WHERE id = $1', [h.requisition_id]);
  plan.warnings.push(`Requisition ${req?.requisition_no ?? ''} is kept; a reversed slip no longer counts in what it has been issued.`);
  return {
    plan, header: h,
    parts: [
      { table: 'requisition_issues', where: 'id = $1', params: [id], order: 'id' },
      { table: 'requisition_issue_lines', where: 'requisition_issue_id = $1', params: [id], order: 'id' },
    ],
    ledgerWhere, links: [],
    itemCodes: await itemCodesOf(tx, 'requisition_issue_lines', 'requisition_issue_id', id, ['id']),
    recomputeIndents: [],
  };
}

async function collectDirectIssue(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM direct_issue_headers WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('direct-issue', id, h, String(h.issue_no), String(h.status), true);
  const ledgerWhere = { where: `sl.reference_type = 'DIRECT_ISSUE' AND sl.reference_id = $1`, params: [id] };
  const stock = await stockOf(tx, ledgerWhere);
  if (h.status !== 'CANCELLED') {
    plan.blockers.push(`Direct issue ${h.issue_no} is ${nameStatus(h.status)}: its material left stock `
      + `(${stock.ledgerRows} stock ledger movement(s)). Cancel it first (Direct issue → Cancel returns the stock); `
      + 'only a cancelled direct issue can be deleted permanently.');
  }
  plan.stock = {
    ledgerRows: stock.ledgerRows, items: stock.items,
    rule: stock.ledgerRows === 0
      ? 'No stock ledger entries.'
      : `Its ${stock.ledgerRows} stock ledger entr${stock.ledgerRows === 1 ? 'y' : 'ies'} (issue and reversal) net to zero for every item `
        + 'and are deleted with it: live stock and every ledger balance stay exactly as they are.',
  };
  if (h.status === 'CANCELLED' && stock.unbalanced.length > 0) {
    plan.blockers.push(`Its stock ledger entries do not net to zero (${stock.unbalanced.map((i) => `${i.itemCode} ${i.netQty}`).join(', ')}): `
      + 'its stock effect has not been fully reversed.');
  }
  return {
    plan, header: h,
    parts: [
      { table: 'direct_issue_headers', where: 'id = $1', params: [id], order: 'id' },
      { table: 'direct_issue_lines', where: 'direct_issue_id = $1', params: [id], order: 'line_no, id' },
    ],
    ledgerWhere, links: [],
    itemCodes: await itemCodesOf(tx, 'direct_issue_lines', 'direct_issue_id', id, ['line_no', 'id']),
    recomputeIndents: [],
  };
}

async function collectAutoIndent(tx: Queryable, id: number, lock: boolean): Promise<Collected | null> {
  const h = await txQueryOne<Row>(tx, `SELECT * FROM auto_indents WHERE id = $1${lockSql(lock)}`, [id]);
  if (!h) return null;
  const plan = emptyPlan('auto-indent', id, h, `AUTO-${id}`, String(h.status), false);
  if (h.indent_id != null || (h.indent_no != null && String(h.indent_no).trim() !== '')) {
    plan.warnings.push(`It was converted into indent ${String(h.indent_no ?? `#${String(h.indent_id)}`)}: that indent is kept.`);
  }
  return {
    plan, header: h,
    parts: [{ table: 'auto_indents', where: 'id = $1', params: [id], order: 'id' }],
    ledgerWhere: null, links: [],
    itemCodes: [norm(h.item_code)].filter(Boolean),
    recomputeIndents: [],
  };
}

const COLLECTORS: Record<PermanentDeleteType, (tx: Queryable, id: number, lock: boolean) => Promise<Collected | null>> = {
  indent: collectIndent,
  po: collectPo,
  grn: collectGrn,
  qc: collectQc,
  requisition: collectRequisition,
  'requisition-issue': collectRequisitionIssue,
  'direct-issue': collectDirectIssue,
  'auto-indent': collectAutoIndent,
};

async function collect(tx: Queryable, type: PermanentDeleteType, id: number, lock: boolean): Promise<Collected> {
  const c = await COLLECTORS[type](tx, id, lock);
  if (!c) throw NotFoundError(META[type].label);
  // Row counts, the ledger included.
  const rows: { table: string; count: number }[] = [];
  for (const p of c.parts) {
    const n = await txQueryOne<{ n: number }>(tx, `SELECT COUNT(*)::int AS n FROM ${p.table} WHERE ${p.where}`, p.params);
    if (Number(n?.n ?? 0) > 0) rows.push({ table: p.table, count: Number(n!.n) });
  }
  if (c.plan.stock.ledgerRows > 0) rows.push({ table: 'stock_ledger', count: c.plan.stock.ledgerRows });
  c.plan.rows = rows;
  if (c.plan.wasSheetOwned) {
    c.plan.warnings.push('It came from the Google Sheet import (no ERP creator). A tombstone is kept so the importer does not bring it '
      + 'back while its sheet rows carry this number with any of the same items; the sheet rows themselves are not changed.');
  }
  c.plan.canDelete = c.plan.blockers.length === 0;
  return c;
}

/* ── Public API ───────────────────────────────────────────────────────────────── */

export function isPermanentDeleteType(v: unknown): v is PermanentDeleteType {
  return typeof v === 'string' && (PERMANENT_DELETE_TYPES as readonly string[]).includes(v);
}

/** What a delete would do, read in one snapshot; nothing is written or locked. */
export async function planPermanentDelete(type: PermanentDeleteType, id: number): Promise<PermanentDeletePlan> {
  return withSnapshot(async (tx) => (await collect(tx, type, id, false)).plan);
}

export interface PermanentDeleteContext {
  actor: AuditActor;
  reason: string;
  /** The typed document number; null when the caller has its own confirmation (Data Management, test cleanup). */
  confirmNo: string | null;
  /** Names the route in the audit message (e.g. "Data Management hard delete"). */
  via?: string;
  /**
   * Test data (coordinator, 3-Dec-2026): the document was test data and its number belongs to a genuine
   * sheet document. The snapshot is written as always; the tombstone says allow_reimport = TRUE, which the
   * sheet importer ignores, so the real document with this number imports. Default FALSE.
   */
  allowReimport?: boolean;
}

export interface PermanentDeleteResult {
  type: PermanentDeleteType;
  id: number;
  docNo: string;
  auditLogId: number;
  tombstoneId: number;
  rowsDeleted: { table: string; count: number }[];
  ledgerRowsDeleted: number;
  /** The tombstone lets the importer bring a genuine sheet document with this number in (test data). */
  allowReimport: boolean;
  message: string;
}

/**
 * Deletes one document inside the caller's transaction, or throws (422 with the plan's blockers,
 * 404, 422 on a wrong confirmation) having written nothing of its own.
 */
export async function permanentlyDeleteIn(
  tx: Queryable, type: PermanentDeleteType, id: number, ctx: PermanentDeleteContext,
): Promise<PermanentDeleteResult> {
  const c = await collect(tx, type, id, true);
  const { plan } = c;
  if (ctx.confirmNo !== null && norm(ctx.confirmNo) !== norm(plan.confirmText)) {
    throw ValidationError(`Type the document number ${plan.confirmText} exactly to confirm the permanent delete.`, [
      { field: 'confirmNo', message: `Type ${plan.confirmText} to confirm.` },
    ]);
  }
  if (!plan.canDelete) {
    throw BusinessRuleError(
      `${plan.label} ${plan.docNo} cannot be deleted permanently. ${plan.blockers.join(' ')}`,
      { blockers: plan.blockers, dependents: plan.dependents, stock: plan.stock },
    );
  }

  // The snapshot: every row, in restore order; the ledger rows; the links the database will clear.
  const tables: Record<string, Row[]> = {};
  const restoreOrder: string[] = [];
  for (const p of c.parts) {
    const rows = await txQuery<Row>(tx, `SELECT * FROM ${p.table} WHERE ${p.where} ORDER BY ${p.order}`, p.params);
    if (rows.length) { tables[p.table] = rows; restoreOrder.push(p.table); }
  }
  let ledger: Row[] = [];
  if (c.ledgerWhere) {
    ledger = await txQuery<Row>(tx, `SELECT sl.* FROM stock_ledger sl WHERE ${c.ledgerWhere.where} ORDER BY sl.id`, c.ledgerWhere.params);
    if (ledger.length) { tables.stock_ledger = ledger; restoreOrder.push('stock_ledger'); }
  }
  const linksCleared: Record<string, Row[]> = {};
  for (const l of c.links) {
    const rows = await txQuery<Row>(tx, `SELECT * FROM ${l.table} WHERE ${l.where} ORDER BY ${l.order}`, l.params);
    if (rows.length) linksCleared[l.table] = rows;
  }

  // Stock before: every item the ledger rows touch (the rule says nothing may move).
  const itemIds = [...new Set(ledger.map((r) => Number(r.item_id)))];
  const stockBefore = itemIds.length
    ? await txQuery<{ id: number; live: string; ledger: string }>(
      tx,
      `SELECT i.id, i.live_stock_qty::text AS live,
              (SELECT COALESCE(SUM(inward_qty - outward_qty), 0) FROM stock_ledger WHERE item_id = i.id)::text AS ledger
         FROM items i WHERE i.id = ANY($1::bigint[]) ORDER BY i.id FOR UPDATE`,
      [itemIds],
    )
    : [];

  // Delete: the ledger rows first, then children before parents (a cascade part goes with its parent).
  if (ledger.length) {
    const del = await txQuery(tx, 'DELETE FROM stock_ledger WHERE id = ANY($1::bigint[]) RETURNING id', [ledger.map((r) => r.id)]);
    if (del.length !== ledger.length) throw new Error('stock ledger rows changed while deleting');
  }
  for (const p of [...c.parts].reverse()) {
    if (p.cascade) continue;
    const del = await txQuery(tx, `DELETE FROM ${p.table} WHERE ${p.where} RETURNING 1 AS x`, p.params);
    const expected = tables[p.table]?.length ?? 0;
    if (del.length !== expected) {
      throw new Error(`${p.table}: ${del.length} row(s) deleted, ${expected} in the snapshot`);
    }
  }
  for (const p of c.parts.filter((x) => x.cascade)) {
    const left = await txQueryOne<{ n: number }>(tx, `SELECT COUNT(*)::int AS n FROM ${p.table} WHERE ${p.where}`, p.params);
    if (Number(left?.n ?? 0) !== 0) throw new Error(`${p.table}: ${String(left?.n)} row(s) left after the delete`);
  }
  // Every snapshotted row is gone (checked above): the counts in restore order, the ledger rows last.
  const rowsDeleted = restoreOrder.map((t) => ({ table: t, count: tables[t]!.length }));

  // Stock after: unchanged, or nothing is committed.
  for (const b of stockBefore) {
    const a = await txQueryOne<{ live: string; ledger: string }>(
      tx,
      `SELECT i.live_stock_qty::text AS live,
              (SELECT COALESCE(SUM(inward_qty - outward_qty), 0) FROM stock_ledger WHERE item_id = i.id)::text AS ledger
         FROM items i WHERE i.id = $1`,
      [b.id],
    );
    if (!a || !dec(a.live).eq(dec(b.live)) || !dec(a.ledger).eq(dec(b.ledger))) {
      throw BusinessRuleError(`Deleting ${plan.docNo} would change the stock of item #${b.id}; nothing was deleted.`);
    }
  }

  // An indent whose quantity a deleted (not cancelled) order held is re-derived (closed -> approved).
  for (const indentId of c.recomputeIndents) await recomputeIndentClosure(tx, indentId);

  const reason = ctx.reason.trim();
  const allowReimport = ctx.allowReimport === true;
  const auditLogId = await auditInReturningId(tx, {
    actor: ctx.actor, action: 'DELETE', entity: META[type].auditEntity, entityId: id, entityLabel: plan.docNo,
    before: {
      kind: 'PERMANENT_DELETE_SNAPSHOT', version: 1,
      documentType: type, documentId: id, documentNo: plan.docNo, status: plan.status,
      restoreOrder, tables, linksCleared,
    },
    after: {
      permanentDelete: true, reason, via: ctx.via ?? 'Permanent delete',
      rowsDeleted, ledgerRowsDeleted: ledger.length, stockRule: plan.stock.rule, effects: plan.effects,
      wasSheetOwned: plan.wasSheetOwned, allowReimport,
    },
    message: `Permanently deleted ${plan.label} ${plan.docNo} (${nameStatus(plan.status)})`
      + (allowReimport ? ' as test data (the sheet importer may import a genuine document with this number)' : '')
      + `: ${reason}`,
  });

  const tomb = await txQueryOne<{ id: string | number }>(
    tx,
    `INSERT INTO deleted_document_tombstones
       (doc_type, doc_no, doc_no_norm, item_codes, was_sheet_owned, deleted_by, audit_log_id, reason, allow_reimport,
        financial_year)
     VALUES ($1, $2, $3, $4::text[], $5, $6, $7, $8, $9, $10) RETURNING id`,
    [META[type].tombstone, plan.docNo, norm(plan.docNo), c.itemCodes, plan.wasSheetOwned,
      ctx.actor.userId ?? null, auditLogId, reason, allowReimport,
      // The deleted Indent / PO / GRN's financial year (migration 120); NULL for a document of no FY.
      c.header.financial_year == null ? null : String(c.header.financial_year)],
  );

  return {
    type, id, docNo: plan.docNo, auditLogId, tombstoneId: Number(tomb!.id), rowsDeleted, ledgerRowsDeleted: ledger.length,
    allowReimport,
    message: `${plan.label} ${plan.docNo} has been permanently deleted`
      + (ledger.length ? ` with its ${ledger.length} stock ledger entr${ledger.length === 1 ? 'y' : 'ies'} (net zero; stock unchanged)` : '')
      + '. A full snapshot is in the audit log.',
  };
}

/** permanentlyDeleteIn in its own transaction. */
export function permanentlyDelete(type: PermanentDeleteType, id: number, ctx: PermanentDeleteContext): Promise<PermanentDeleteResult> {
  return withTransaction((tx) => permanentlyDeleteIn(tx, type, id, ctx));
}

/* ── Batch: several documents in ONE transaction, dependants first ─────────────── */

/**
 * The order a batch deletes in, so that a document's dependants named in the same batch are gone before
 * its guard looks: QC inspections, issue slips and direct issues, GRNs, purchase orders, indents,
 * requisitions, auto-indent suggestions. A dependant NOT in the batch still blocks, and then nothing of
 * the batch is deleted.
 */
export const BATCH_ORDER: readonly PermanentDeleteType[] = [
  'qc', 'requisition-issue', 'direct-issue', 'grn', 'po', 'indent', 'requisition', 'auto-indent',
];

/** Where a document's number lives (QC inspections and auto-indent suggestions are named QC-<id> / AUTO-<id>). */
const NUMBER_COLUMN: Partial<Record<PermanentDeleteType, { table: string; column: string }>> = {
  indent: { table: 'purchase_indent_headers', column: 'indent_no' },
  po: { table: 'purchase_order_headers', column: 'po_no' },
  grn: { table: 'grn_headers', column: 'grn_no' },
  requisition: { table: 'requisition_headers', column: 'requisition_no' },
  'requisition-issue': { table: 'requisition_issues', column: 'issue_slip_no' },
  'direct-issue': { table: 'direct_issue_headers', column: 'issue_no' },
};

export interface BatchDocumentRef {
  type: PermanentDeleteType; id?: number; docNo?: string;
  /** With docNo: the financial year (YYYY-YY) of an Indent / PO / GRN whose number several FYs carry. */
  financialYear?: string;
}

/** The documents numbered by financial year (migration 120), with their date column. */
const FY_DATE_COLUMN: Partial<Record<PermanentDeleteType, string>> = { indent: 'indent_date', po: 'po_date', grn: 'grn_date' };

export interface PermanentDeleteBatchResult {
  dryRun: boolean;
  /** In the order they were (or would be) deleted. */
  deleted: PermanentDeleteResult[];
  ledgerRowsDeleted: number;
  message: string;
}

async function resolveRef(tx: Queryable, ref: BatchDocumentRef): Promise<number> {
  if (ref.id != null) return ref.id;
  const no = String(ref.docNo ?? '').trim();
  const where = NUMBER_COLUMN[ref.type];
  if (!where) {
    const prefix = ref.type === 'qc' ? 'QC-' : 'AUTO-';
    const n = norm(no).startsWith(prefix) ? Number(norm(no).slice(prefix.length)) : NaN;
    if (!Number.isInteger(n) || n <= 0) {
      throw ValidationError(`${META[ref.type].label} "${no}": give its id, or its number as ${prefix}<id>.`);
    }
    return n;
  }
  const dateColumn = FY_DATE_COLUMN[ref.type];
  const fy = ref.financialYear?.trim() || null;
  if (fy && !dateColumn) {
    throw ValidationError(`${META[ref.type].label} numbers do not restart by financial year: name ${no} without a financialYear.`,
      [{ field: 'financialYear', message: 'Only an Indent, PO or GRN takes a financial year.' }]);
  }
  if (fy && !isFinancialYearLabel(fy)) {
    throw ValidationError(`Invalid financial year '${fy}'.`, [{ field: 'financialYear', message: 'Use YYYY-YY, e.g. 2026-27.' }]);
  }
  const rows = await txQuery<{ id: number; financial_year: string | null; doc_date: string | null }>(
    tx,
    `SELECT id, ${dateColumn ? `financial_year, ${dateColumn}::text` : 'NULL::text AS financial_year, NULL::text'} AS doc_date
       FROM ${where.table}
      WHERE upper(btrim(${where.column})) = $1${fy ? ' AND financial_year = $2' : ''}
      ORDER BY ${dateColumn ? `${dateColumn}, ` : ''}id`,
    fy ? [norm(no), fy] : [norm(no)],
  );
  if (rows.length === 0) throw NotFoundError(`${META[ref.type].label} ${no}${fy ? ` of ${fyDisplay(fy)}` : ''}`);
  if (rows.length > 1) {
    // Never one of several silently: the number restarts every 1 April, so two financial years may carry it.
    const matches = rows.map((r) => ({ id: Number(r.id), financialYear: r.financial_year, date: r.doc_date }));
    const listed = matches.map((m) => `#${m.id}${m.financialYear ? ` (${fyDisplay(m.financialYear)}, dated ${m.date})` : ''}`).join(', ');
    throw BusinessRuleError(
      `${rows.length} ${META[ref.type].label} records carry the number ${no}: ${listed}. `
        + `Name the one to delete by its id${dateColumn && !fy ? ' or its financialYear' : ''}. Nothing was deleted.`,
      { ids: matches.map((m) => m.id), matches },
    );
  }
  return Number(rows[0]!.id);
}

class DryRunRollback extends Error {
  constructor(readonly deleted: PermanentDeleteResult[]) { super('dry run: rolled back'); }
}

/**
 * Deletes several documents in one transaction, every rule of permanentlyDeleteIn applying to each, in
 * BATCH_ORDER — or none of them. With dryRun the whole batch runs and is rolled back: the answer says
 * exactly what a real run would delete, or which document refuses and why.
 */
export async function permanentlyDeleteBatch(
  refs: BatchDocumentRef[], ctx: Omit<PermanentDeleteContext, 'confirmNo'>, dryRun: boolean,
): Promise<PermanentDeleteBatchResult> {
  const run = async (tx: Queryable): Promise<PermanentDeleteResult[]> => {
    const docs: { type: PermanentDeleteType; id: number; at: number }[] = [];
    const seen = new Set<string>();
    for (const [at, ref] of refs.entries()) {
      const id = await resolveRef(tx, ref);
      const key = `${ref.type}:${id}`;
      if (seen.has(key)) throw ValidationError(`${META[ref.type].label} #${id} is listed twice.`);
      seen.add(key);
      docs.push({ type: ref.type, id, at });
    }
    docs.sort((a, b) => BATCH_ORDER.indexOf(a.type) - BATCH_ORDER.indexOf(b.type) || a.at - b.at);
    const deleted: PermanentDeleteResult[] = [];
    for (const d of docs) deleted.push(await permanentlyDeleteIn(tx, d.type, d.id, { ...ctx, confirmNo: null }));
    return deleted;
  };
  const summary = (deleted: PermanentDeleteResult[], dry: boolean): PermanentDeleteBatchResult => {
    const ledgerRowsDeleted = deleted.reduce((a, d) => a + d.ledgerRowsDeleted, 0);
    const ledgerWords = ledgerRowsDeleted
      ? ` with ${ledgerRowsDeleted} net-zero stock ledger entr${ledgerRowsDeleted === 1 ? 'y' : 'ies'} (stock unchanged)` : '';
    return {
      dryRun: dry,
      // A dry run's audit and tombstone rows were rolled back: no ids to point at.
      deleted: dry
        ? deleted.map((d) => ({ ...d, auditLogId: 0, tombstoneId: 0, message: d.message.replace(' has been permanently deleted', ' would be permanently deleted') }))
        : deleted,
      ledgerRowsDeleted,
      message: `${dry ? 'Dry run: would permanently delete' : 'Permanently deleted'} ${deleted.length} document(s)${ledgerWords}`
        + (ctx.allowReimport ? ', as test data (their tombstones allow re-import)' : '')
        + (dry ? '. Nothing was written.' : '.'),
    };
  };
  if (!dryRun) return summary(await withTransaction(run), false);
  try {
    await withTransaction(async (tx) => { throw new DryRunRollback(await run(tx)); });
  } catch (err) {
    if (err instanceof DryRunRollback) return summary(err.deleted, true);
    throw err;
  }
  throw new Error('dry run: the transaction was not rolled back');
}

/* ── Routes (/api/v1/admin/permanent-delete) ──────────────────────────────────── */

const router = Router();
router.use(requirePermission(PERMANENT_DELETE_RIGHT));

const typeParam = (raw: unknown): PermanentDeleteType => {
  if (!isPermanentDeleteType(raw)) {
    throw ValidationError(`Unknown document type. Use one of: ${PERMANENT_DELETE_TYPES.join(', ')}.`);
  }
  return raw;
};

router.get(
  '/:type/:id',
  asyncHandler(async (req, res) => {
    sendOk(res, await planPermanentDelete(typeParam(req.params.type), idParam(req)));
  }),
);

const reasonSchema = z.string().trim().max(500).optional().default('');

const batchSchema = z.object({
  documents: z.array(z.object({
    type: z.enum(PERMANENT_DELETE_TYPES),
    id: z.coerce.number().int().positive().optional(),
    docNo: z.string().trim().min(1).max(100).optional(),
    /** With docNo: the financial year (YYYY-YY) of an Indent / PO / GRN whose number several FYs carry. */
    financialYear: z.string().trim().regex(/^\d{4}-\d{2}$/, 'Use YYYY-YY, e.g. 2026-27.').optional(),
  }).refine((d) => d.id != null || d.docNo != null, { message: 'Give the document id or its number.' }))
    .min(1, 'List at least one document.').max(500),
  reason: reasonSchema,
  /** Test data: the tombstones say allow_reimport, so the importer brings the genuine sheet documents in. */
  allowReimport: z.boolean().default(false),
  /** Default: a dry run (everything is done, then rolled back). */
  dryRun: z.boolean().default(true),
  /** Required for a real run: "DELETE <n> DOCUMENTS", n = how many are listed. */
  confirm: z.string().trim().max(100).optional(),
});

/**
 * POST /admin/permanent-delete/batch — several documents in one transaction, dependants first
 * (BATCH_ORDER), all or nothing; a dry run unless dryRun is false. For a chain of test documents
 * (QC → GRN → purchase order → indent) in one request.
 */
router.post(
  '/batch',
  validateBody(batchSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as z.infer<typeof batchSchema>;
    const expected = `DELETE ${body.documents.length} DOCUMENTS`;
    if (!body.dryRun && norm(body.confirm) !== expected) {
      throw ValidationError(`Type "${expected}" to confirm the permanent delete of the listed documents.`, [
        { field: 'confirm', message: `Type ${expected} to confirm.` },
      ]);
    }
    const result = await permanentlyDeleteBatch(body.documents, {
      actor: actorFrom(req), reason: body.reason, allowReimport: body.allowReimport, via: 'Permanent delete (batch)',
    }, body.dryRun);
    sendOk(res, result);
  }),
);

const deleteSchema = z.object({
  confirmNo: z.string().trim().min(1, 'Type the document number to confirm.').max(100),
  reason: reasonSchema,
  /** Test data: the tombstone says allow_reimport, which the sheet importer ignores (default false). */
  allowReimport: z.boolean().default(false),
});

router.post(
  '/:type/:id',
  validateBody(deleteSchema),
  asyncHandler(async (req, res) => {
    const type = typeParam(req.params.type);
    const { confirmNo, reason, allowReimport } = req.body as z.infer<typeof deleteSchema>;
    const result = await permanentlyDelete(type, idParam(req), { actor: actorFrom(req), reason, confirmNo, allowReimport });
    sendOk(res, result);
  }),
);

export default router;
