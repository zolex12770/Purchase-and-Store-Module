/**
 * What an inward form fetches for a reference code (package p3-jw): the original outward line
 * with its job worker, item, original quantity + unit, date + reference, base unit + factors,
 * the receipts so far and the pending quantity, all from the ERP (never from the client).
 *
 * assertInwardAllowed refuses, with a message saying why, a code of another module, another job
 * worker or another item than the form expects, and a line that is cancelled, closed or has
 * nothing pending. It never silently loads a different line.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { BusinessRuleError, NotFoundError } from '../../core/errors.js';
import { MODULE_LABEL, type JwRefModule } from './refcodes.js';
import { loadItemUnits, normUom, alternatives, round4, type ItemUnits } from './units.js';

export interface FetchedReceipt {
  receiptNo: string;
  date: unknown;
  enteredQty: number | null;
  enteredUom: string | null;
  /** In the line's reconciliation unit; null when it cannot be converted (counted, not subtracted). */
  baseQty: number | null;
  source: string;
}

export interface FetchedOutward {
  module: JwRefModule;
  moduleLabel: string;
  recordId: number;
  refCode: string | null;
  registered: boolean;
  docNo: string;
  lineCode: string | null;
  date: unknown;
  source: string;
  dcType: string | null;
  supplier: { id: number | null; name: string; gstin: string | null; state: string | null; address: string | null; linked: boolean };
  item: { id: number | null; code: string | null; description: string; linked: boolean };
  original: { qty: number; uom: string; qtyNos?: number; weightKg?: number };
  base: { uom: string | null; sentQty: number; enteredPerBase: number; factors: { uom: string; factor: number }[]; baseSource: string | null };
  received: { baseQty: number; count: number; unconverted: number; receipts: FetchedReceipt[]; nos?: number; kg?: number };
  /** baseQty is what can still be received (0 once the line is closed); balanceBase = sent - received, closed or not. */
  pending: { baseQty: number; balanceBase: number; inOriginalUnit: number; alternatives: { uom: string; qty: number }[]; nos?: number; kg?: number };
  status: { computed: string; isClosed: boolean; erpStatus: string | null; fullyReceived: boolean };
  requestedBy: string | null;
  tolerancePct: number;
  warnings: string[];
}

async function itemUnitsOf(tx: Queryable, itemId: number | null, itemCode: string | null): Promise<ItemUnits | null> {
  const r = await txQueryOne<{ id: string | null }>(tx, 'SELECT jw_item_id_of($1::bigint, $2::text)::text AS id', [itemId, itemCode]);
  return r?.id ? loadItemUnits(tx, Number(r.id)) : null;
}

async function supplierOf(tx: Queryable, id: number | null, name: string | null): Promise<FetchedOutward['supplier']> {
  if (!id) return { id: null, name: name || '', gstin: null, state: null, address: null, linked: false };
  const s = await txQueryOne<{ supplier_name: string; gst_no: string | null; state: string | null; address: string | null }>(
    tx, 'SELECT supplier_name, gst_no, state, address FROM suppliers WHERE id = $1', [id],
  );
  return {
    id, name: s?.supplier_name || name || '', gstin: s?.gst_no?.trim() || null, state: s?.state?.trim() || null,
    address: s?.address?.trim() || null, linked: Boolean(s),
  };
}

async function tolerance(tx: Queryable): Promise<number> {
  const r = await txQueryOne<{ value: unknown }>(tx, "SELECT value FROM app_settings WHERE key = 'jobwork.receipt_tolerance_pct'");
  const n = Number(r?.value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function fetchOutward(tx: Queryable, module: JwRefModule, recordId: number, registered = true): Promise<FetchedOutward> {
  const warnings: string[] = [];
  const tol = await tolerance(tx);
  if (module === 'conversion') {
    const v = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM v_jw_conversion_balance WHERE id = $1', [recordId]);
    if (!v) throw NotFoundError(MODULE_LABEL.conversion);
    const units = await itemUnitsOf(tx, v.item_id, v.item_code);
    const rec = await txQuery<Record<string, any>>(
      tx,
      `SELECT r.receipt_no, r.receipt_date, r.received_qty, r.uom, r.source,
              CASE WHEN r.base_qty IS NOT NULL AND jw_norm_uom(r.base_uom) = $2 THEN r.base_qty
                   WHEN jw_norm_uom(r.uom) = $2 THEN r.received_qty
                   ELSE jw_convert_qty(COALESCE(jw_item_id_of(r.item_id, r.item_code),
                          CASE WHEN COALESCE(btrim(r.item_code), '') = '' OR upper(btrim(r.item_code)) = upper(btrim(COALESCE($3, ''))) THEN jw_item_id_of($4::bigint, $3) END),
                        r.received_qty, r.uom, $2) END AS base_qty
         FROM jw_conversion_inward r WHERE r.challan_no = $1 ORDER BY r.receipt_date, r.id`,
      [v.challan_no, v.base_uom, v.item_code, v.item_id],
    );
    const base = v.base_uom as string | null;
    if (!base) warnings.push(`The challan's unit "${v.uom}" is not a unit of measure; receipts cannot be reconciled.`);
    if (Number(v.unconverted_receipts) > 0) {
      warnings.push(`${v.unconverted_receipts} earlier receipt(s) are in a unit that cannot be converted to ${base} without a conversion factor (${v.unconverted_detail}); they are not subtracted from the pending quantity.`);
    }
    if (!units) warnings.push('The item is not linked to the Item Master: only receipts in the same unit can be reconciled.');
    const pendingBase = Number(v.pending_base_qty);
    return {
      module, moduleLabel: MODULE_LABEL[module], recordId, refCode: v.ref_code ?? null, registered, docNo: v.challan_no, lineCode: v.challan_no,
      date: v.outward_date, source: v.source, dcType: v.dc_type ?? null,
      supplier: await supplierOf(tx, v.supplier_id, v.vendor_name),
      item: { id: units?.itemId ?? null, code: v.item_code ?? null, description: v.item_name, linked: Boolean(units) },
      original: { qty: Number(v.outward_qty), uom: v.uom },
      base: {
        uom: base, sentQty: Number(v.base_sent_qty), enteredPerBase: Number(v.uom_factor),
        factors: units && units.baseUom === base ? units.factors.map((f) => ({ uom: f.uom, factor: f.factor })) : [],
        baseSource: units?.baseSource ?? null,
      },
      received: {
        baseQty: Number(v.base_received_qty), count: Number(v.inward_count), unconverted: Number(v.unconverted_receipts),
        receipts: rec.map((r) => ({ receiptNo: r.receipt_no, date: r.receipt_date, enteredQty: Number(r.received_qty), enteredUom: r.uom, baseQty: r.base_qty === null ? null : Number(r.base_qty), source: r.source })),
      },
      pending: {
        baseQty: pendingBase, balanceBase: round4(Math.max(Number(v.base_sent_qty) - Number(v.base_received_qty), 0)), inOriginalUnit: Number(v.pending_qty),
        alternatives: base ? alternatives(units, pendingBase, base) : [],
      },
      status: { computed: v.computed_status, isClosed: Boolean(v.is_closed), erpStatus: v.erp_status ?? null, fullyReceived: Boolean(v.fully_received) },
      requestedBy: v.requested_by ?? null, tolerancePct: tol, warnings,
    };
  }
  if (module === 'fms') {
    const v = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM v_jw_fms_balance WHERE id = $1', [recordId]);
    if (!v) throw NotFoundError(MODULE_LABEL.fms);
    const units = await itemUnitsOf(tx, v.item_id, v.item_code);
    const rec = await txQuery<Record<string, any>>(
      tx, 'SELECT receipt_no, receipt_date, received_qty, net_weight, entered_qty, entered_uom, source FROM jw_fms_inward WHERE unique_code = $1 ORDER BY receipt_date, id', [v.unique_code],
    );
    const basis = v.basis_uom === 'Kg' ? 'KG' : 'NOS';
    const sent = basis === 'KG' ? Number(v.weight_kg) : Number(v.qty_nos);
    const got = basis === 'KG' ? Number(v.total_received_weight) : Number(v.total_received_qty);
    const pendingBase = Number(v.outstanding);
    if (!units) warnings.push('The item is not linked to the Item Master: a receipt is reconciled only in the measures the line was sent in (Nos / Kg).');
    return {
      module, moduleLabel: MODULE_LABEL[module], recordId, refCode: v.ref_code ?? null, registered, docNo: v.dc_no, lineCode: v.unique_code,
      date: v.issue_actual_date || v.entry_date, source: v.source, dcType: v.dc_type ?? null,
      supplier: await supplierOf(tx, v.supplier_id, v.vendor_name),
      item: { id: units?.itemId ?? null, code: v.item_code ?? null, description: v.item_name, linked: Boolean(units) },
      original: {
        qty: Number(v.qty_nos) > 0 ? Number(v.qty_nos) : Number(v.weight_kg), uom: Number(v.qty_nos) > 0 ? 'NOS' : 'KG',
        qtyNos: Number(v.qty_nos), weightKg: Number(v.weight_kg),
      },
      base: {
        uom: basis, sentQty: sent, enteredPerBase: 1,
        factors: units && units.baseUom === basis ? units.factors.map((f) => ({ uom: f.uom, factor: f.factor })) : [],
        baseSource: units?.baseSource ?? null,
      },
      received: {
        baseQty: got, count: Number(v.inward_count), unconverted: 0, nos: Number(v.total_received_qty), kg: Number(v.total_received_weight),
        receipts: rec.map((r) => ({
          receiptNo: r.receipt_no, date: r.receipt_date,
          enteredQty: r.entered_qty !== null ? Number(r.entered_qty) : Number(r.received_qty) > 0 ? Number(r.received_qty) : Number(r.net_weight),
          enteredUom: r.entered_uom ?? (Number(r.received_qty) > 0 ? 'NOS' : 'KG'),
          baseQty: basis === 'KG' ? Number(r.net_weight) : Number(r.received_qty), source: r.source,
        })),
      },
      pending: {
        baseQty: pendingBase, balanceBase: round4(Math.max(sent - got, 0)), inOriginalUnit: Number(v.qty_nos) > 0 ? Number(v.pending_qty) : Number(v.pending_weight),
        alternatives: alternatives(units, pendingBase, basis), nos: Number(v.pending_qty), kg: Number(v.pending_weight),
      },
      status: {
        computed: v.computed_status, isClosed: Boolean(v.is_closed), erpStatus: v.erp_status ?? null,
        fullyReceived: (Number(v.qty_nos) > 0 && Number(v.total_received_qty) >= Number(v.qty_nos)) || (Number(v.weight_kg) > 0 && Number(v.total_received_weight) >= Number(v.weight_kg)),
      },
      requestedBy: v.requested_by ?? null, tolerancePct: tol, warnings,
    };
  }
  const v = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM v_jw_gate_pass_balance WHERE id = $1', [recordId]);
  if (!v) throw NotFoundError(MODULE_LABEL.rgp);
  const units = await itemUnitsOf(tx, v.item_id, v.item_code);
  const rec = await txQuery<Record<string, any>>(
    tx, 'SELECT receipt_no, receive_date, receive_qty, entered_qty, entered_uom, source FROM jw_gate_pass_inward WHERE unique_code = $1 ORDER BY receive_date, id', [v.unique_code],
  );
  const base = normUom(v.uom);
  if (!base) warnings.push(`The gate pass unit "${v.uom}" is not a unit of measure.`);
  const pendingBase = Number(v.pending_qty);
  return {
    module, moduleLabel: MODULE_LABEL.rgp, recordId, refCode: v.ref_code ?? null, registered, docNo: v.gate_pass_no, lineCode: v.unique_code,
    date: v.gate_pass_issue_date || v.item_entry_date, source: v.source, dcType: v.dc_type ?? null,
    supplier: await supplierOf(tx, v.supplier_id, v.supplier_name),
    item: { id: units?.itemId ?? null, code: v.item_code ?? null, description: v.item_description, linked: Boolean(units) },
    original: { qty: Number(v.issue_qty), uom: v.uom },
    base: {
      uom: base, sentQty: Number(v.issue_qty), enteredPerBase: 1,
      factors: units && units.baseUom === base ? units.factors.map((f) => ({ uom: f.uom, factor: f.factor })) : [],
      baseSource: units?.baseSource ?? null,
    },
    received: {
      baseQty: Number(v.inward_qty), count: Number(v.inward_count), unconverted: 0,
      receipts: rec.map((r) => ({
        receiptNo: r.receipt_no, date: r.receive_date, enteredQty: r.entered_qty !== null ? Number(r.entered_qty) : Number(r.receive_qty),
        enteredUom: r.entered_uom ?? v.uom, baseQty: Number(r.receive_qty), source: r.source,
      })),
    },
    pending: {
      baseQty: pendingBase, balanceBase: round4(Math.max(Number(v.issue_qty) - Number(v.inward_qty), 0)), inOriginalUnit: pendingBase,
      alternatives: base ? alternatives(units, pendingBase, base) : [],
    },
    status: { computed: v.computed_status, isClosed: Boolean(v.is_closed), erpStatus: v.erp_status ?? null, fullyReceived: Number(v.inward_qty) >= Number(v.issue_qty) },
    requestedBy: v.requested_by ?? null, tolerancePct: tol, warnings,
  };
}

export interface InwardExpectation {
  module?: JwRefModule; supplierId?: number | null; itemId?: number | null;
  /** 'view' fetches a line whatever its state (the reason is in status); 'inward' (default) refuses a closed one. */
  purpose?: 'inward' | 'view';
}

/** Refuses a code the form must not load, with the reason. */
export function assertInwardAllowed(f: FetchedOutward, expect: InwardExpectation): void {
  const ref = f.refCode ?? f.lineCode ?? `#${f.recordId}`;
  if (expect.module && expect.module !== f.module) {
    throw BusinessRuleError(`${ref} is a ${f.moduleLabel}, not a ${MODULE_LABEL[expect.module]}. Record its receipt in the ${f.moduleLabel} inward form.`,
      { code: 'WRONG_MODULE', module: f.module, recordId: f.recordId });
  }
  if (expect.supplierId && f.supplier.id && expect.supplierId !== f.supplier.id) {
    throw BusinessRuleError(`${ref} was sent to ${f.supplier.name}, not to the job worker selected on this form. It was not loaded.`,
      { code: 'WRONG_SUPPLIER', supplierId: f.supplier.id });
  }
  if (expect.supplierId && !f.supplier.id) {
    throw BusinessRuleError(`${ref} is not linked to a supplier of the master (job worker "${f.supplier.name}" as typed in the sheet), so it cannot be matched to the job worker selected on this form. Link it first (supplier linking).`,
      { code: 'SUPPLIER_NOT_LINKED' });
  }
  if (expect.itemId && f.item.id && expect.itemId !== f.item.id && f.module !== 'conversion') {
    throw BusinessRuleError(`${ref} is for ${f.item.code ?? ''} ${f.item.description}, not for the item selected on this form. It was not loaded.`,
      { code: 'WRONG_ITEM', itemId: f.item.id });
  }
  if (expect.purpose === 'view') return;
  if (f.status.erpStatus === 'CANCELLED' || f.status.computed === 'Cancelled') {
    throw BusinessRuleError(`${ref} is cancelled; nothing can be received against it.`, { code: 'CANCELLED' });
  }
  if (f.status.isClosed) {
    if (f.status.fullyReceived) {
      throw BusinessRuleError(`${ref} is fully received (${f.status.computed}): nothing is pending, so no further receipt can be recorded. ` +
        'To change an earlier ERP receipt, correct that receipt (Receipt register > Correct); a sheet receipt is corrected in its sheet.', { code: 'EXHAUSTED' });
    }
    throw BusinessRuleError(`${ref} is ${f.status.computed}; no further receipt can be recorded against it unless an authorised user reopens it (with a reason).`,
      { code: 'CLOSED' });
  }
  if (f.pending.baseQty <= 0 && f.tolerancePct <= 0) {
    throw BusinessRuleError(`${ref} has nothing pending.`, { code: 'EXHAUSTED' });
  }
}

export const pendingAfter = (f: FetchedOutward, incomingBase: number): number => round4(Math.max(f.pending.baseQty - incomingBase, 0));
