/**
 * Correction of an ERP-recorded Job Work receipt (package p3-jw).
 *
 * Only a receipt the ERP recorded (source ERP) is corrected here; a sheet receipt is corrected in
 * its sheet (the ingest would write it back). The receipt keeps its number and its outward
 * reference (code, challan / line); the quantity (and the unit for conversion / RGP) is re-entered,
 * converted again through the item's factor, checked against what the outward still allows
 * (sent - every OTHER receipt, plus the approved tolerance), and saved with an audit row carrying
 * the values before and after and the reason. Pending is recalculated by the balance views.
 */
import { txQueryOne, type Queryable } from '../../db/index.js';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../core/errors.js';
import { auditIn, type AuditActor } from '../../core/audit.js';
import { fetchOutward } from './outward-fetch.js';
import { loadItemUnits, convertQty, normUom, round4 } from './units.js';
import type { JwRefModule } from './refcodes.js';

export interface CorrectionInput { qty: number; uom?: string | null; netWeight?: number | null; reason: string }

function within(label: string, sent: number, others: number, incoming: number, tol: number, unit: string): void {
  const allowed = sent * (1 + tol / 100);
  if (others + incoming > allowed + 1e-9) {
    throw BusinessRuleError(
      `${label}: ${incoming} ${unit} would take the receipts past what was sent (sent ${sent} ${unit}, other receipts ${round4(others)} ${unit}` +
      `${tol > 0 ? `, tolerance ${tol} %` : ''}).`,
    );
  }
}

export async function correctReceipt(tx: Queryable, actor: AuditActor, module: JwRefModule, receiptId: number, input: CorrectionInput) {
  const reason = (input.reason || '').trim();
  if (!(input.qty > 0) && !(module === 'fms' && Number(input.netWeight) > 0)) {
    throw ValidationError('Enter the corrected quantity (above 0).', [{ field: 'qty', message: 'Required.' }]);
  }
  if (module === 'conversion') {
    const r = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_conversion_inward WHERE id = $1 FOR UPDATE', [receiptId]);
    if (!r) throw NotFoundError('Conversion receipt');
    if (r.source !== 'ERP') throw BusinessRuleError(`Receipt ${r.receipt_no} comes from the Google Sheet; correct it in the sheet.`);
    const out = await txQueryOne<{ id: number }>(tx, 'SELECT id FROM jw_conversion_outward WHERE challan_no = $1 FOR UPDATE', [r.challan_no]);
    if (!out) throw NotFoundError('Outward challan of this receipt');
    const f = await fetchOutward(tx, 'conversion', Number(out.id));
    const base = f.base.uom!;
    const uom = (input.uom || r.uom || '').trim();
    const units = r.item_id ? await loadItemUnits(tx, Number(r.item_id)) : null;
    const conv = convertQty(units, input.qty, uom, base, 'corrected quantity');
    const thisBase = r.base_qty !== null && normUom(r.base_uom) === base ? Number(r.base_qty) : normUom(r.uom) === base ? Number(r.received_qty) : 0;
    within(`Receipt ${r.receipt_no}`, f.base.sentQty, f.received.baseQty - thisBase, conv.qty, f.tolerancePct, base);
    const after = await txQueryOne<Record<string, unknown>>(
      tx,
      `UPDATE jw_conversion_inward SET received_qty = $2, uom = $3, base_qty = $4, base_uom = $5, uom_factor = $6, updated_at = now(),
              remarks = concat_ws(' | ', NULLIF(remarks, ''), $7::text)
        WHERE id = $1 RETURNING *`,
      [receiptId, input.qty, uom, conv.qty, base, conv.fromPerTo, `Corrected ${new Date().toISOString().slice(0, 10)}: ${reason}`],
    );
    await auditIn(tx, {
      actor, action: 'UPDATE', entity: 'jw_conversion_inward', entityId: receiptId, entityLabel: r.receipt_no,
      before: { received_qty: Number(r.received_qty), uom: r.uom, base_qty: thisBase, base_uom: base },
      after: { received_qty: input.qty, uom, base_qty: conv.qty, base_uom: base },
      message: `Receipt ${r.receipt_no} against ${f.refCode ?? r.challan_no} corrected: ${Number(r.received_qty)} ${r.uom} -> ${input.qty} ${uom}` +
        `${normUom(uom) !== base ? ` (= ${conv.qty} ${base})` : ''}. Reason: ${reason}`,
    });
    return after!;
  }
  if (module === 'rgp') {
    const r = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_gate_pass_inward WHERE id = $1 FOR UPDATE', [receiptId]);
    if (!r) throw NotFoundError('Gate pass return');
    if (r.source !== 'ERP') throw BusinessRuleError(`Return ${r.receipt_no} comes from the Google Sheet; correct it in the sheet.`);
    const out = await txQueryOne<{ id: number; uom: string }>(tx, 'SELECT id, uom FROM jw_gate_pass_outward WHERE unique_code = $1 FOR UPDATE', [r.unique_code]);
    if (!out) throw NotFoundError('Gate pass line of this return');
    const f = await fetchOutward(tx, 'rgp', Number(out.id));
    const base = f.base.uom!;
    const uom = (input.uom || r.entered_uom || out.uom).trim();
    const units = f.item.id ? await loadItemUnits(tx, f.item.id) : null;
    const conv = convertQty(units, input.qty, uom, base, 'corrected quantity');
    within(`Return ${r.receipt_no}`, f.base.sentQty, f.received.baseQty - Number(r.receive_qty), conv.qty, f.tolerancePct, base);
    const after = await txQueryOne<Record<string, unknown>>(
      tx,
      `UPDATE jw_gate_pass_inward SET receive_qty = $2, entered_qty = $3, entered_uom = $4, uom_factor = $5, updated_at = now(),
              remarks = concat_ws(' | ', NULLIF(remarks, ''), $6::text)
        WHERE id = $1 RETURNING *`,
      [receiptId, conv.qty, input.qty, uom, conv.fromPerTo, `Corrected ${new Date().toISOString().slice(0, 10)}: ${reason}`],
    );
    await auditIn(tx, {
      actor, action: 'UPDATE', entity: 'jw_gate_pass_inward', entityId: receiptId, entityLabel: r.receipt_no,
      before: { receive_qty: Number(r.receive_qty), entered_qty: r.entered_qty, entered_uom: r.entered_uom },
      after: { receive_qty: conv.qty, entered_qty: input.qty, entered_uom: uom },
      message: `Return ${r.receipt_no} against ${f.refCode ?? r.unique_code} corrected: ${Number(r.receive_qty)} -> ${conv.qty} ${base}. Reason: ${reason}`,
    });
    return after!;
  }
  // FMS: Nos and/or Kg, each checked against what the line was sent in.
  const r = await txQueryOne<Record<string, any>>(tx, 'SELECT * FROM jw_fms_inward WHERE id = $1 FOR UPDATE', [receiptId]);
  if (!r) throw NotFoundError('FMS receipt');
  if (r.source !== 'ERP') throw BusinessRuleError(`Receipt ${r.receipt_no} comes from the Google Sheet; correct it in the sheet.`);
  const out = await txQueryOne<{ id: number; qty_nos: string; weight_kg: string }>(tx, 'SELECT id, qty_nos, weight_kg FROM jw_fms_outward WHERE unique_code = $1 FOR UPDATE', [r.unique_code]);
  if (!out) throw NotFoundError('FMS line of this receipt');
  const f = await fetchOutward(tx, 'fms', Number(out.id));
  const nos = Number(input.qty) > 0 ? Number(input.qty) : 0;
  const kg = Number(input.netWeight) > 0 ? Number(input.netWeight) : 0;
  const sentNos = Number(out.qty_nos ?? 0);
  const sentKg = Number(out.weight_kg ?? 0);
  if (nos > 0 && !(sentNos > 0) && !(kg > 0)) throw BusinessRuleError('This line was sent by weight only; correct the net weight.');
  within(`Receipt ${r.receipt_no}`, sentNos, Number(f.received.nos ?? 0) - Number(r.received_qty), sentNos > 0 ? nos : 0, f.tolerancePct, 'Nos');
  if (sentKg > 0) within(`Receipt ${r.receipt_no}`, sentKg, Number(f.received.kg ?? 0) - Number(r.net_weight), kg, f.tolerancePct, 'Kg');
  const after = await txQueryOne<Record<string, unknown>>(
    tx,
    `UPDATE jw_fms_inward SET received_qty = $2, net_weight = $3, entered_qty = $4, entered_uom = $5, updated_at = now(),
            remarks = concat_ws(' | ', NULLIF(remarks, ''), $6::text)
      WHERE id = $1 RETURNING *`,
    [receiptId, nos, kg, nos > 0 ? nos : kg, nos > 0 ? 'NOS' : 'KG', `Corrected ${new Date().toISOString().slice(0, 10)}: ${reason}`],
  );
  await auditIn(tx, {
    actor, action: 'UPDATE', entity: 'jw_fms_inward', entityId: receiptId, entityLabel: r.receipt_no,
    before: { received_qty: Number(r.received_qty), net_weight: Number(r.net_weight) }, after: { received_qty: nos, net_weight: kg },
    message: `FMS receipt ${r.receipt_no} against ${f.refCode ?? r.unique_code} corrected: ${Number(r.received_qty)} Nos / ${Number(r.net_weight)} Kg -> ${nos} Nos / ${kg} Kg. Reason: ${reason}`,
  });
  return after!;
}
