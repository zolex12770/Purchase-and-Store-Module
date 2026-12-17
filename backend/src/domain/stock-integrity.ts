/**
 * Centralized Stock Integrity & QC Stock Separation Service.
 *
 * Business rules enforced across GRN, QC, Inventory, Requisitions, Auto-Reorder & Exports:
 *  1. Usable Live Stock includes ONLY QC-accepted valid inward quantities minus valid outward
 *     movements (issues, loss/destruction/scrap, NRGP, valid adjustments).
 *  2. Excluded from Usable Stock:
 *       - QC_FAILED (rejected quantities)
 *       - ON_HOLD (quarantined / held quantities)
 *       - REWORK (awaiting rework & re-inspection; only newly accepted qty enters usable stock on re-pass)
 *       - PENDING_QC / QC_IN_PROGRESS (awaiting inspection)
 *       - CANCELLED GRNs and voided GRN lines
 *  3. Physical GRN Received Quantity is NEVER deleted or altered in GRN Register / history;
 *     every receipt and item breakdown separates:
 *       - PO Quantity
 *       - Physical GRN Received Quantity
 *       - QC Accepted Quantity
 *       - QC Rejected Quantity
 *       - QC Hold Quantity
 *       - Rework Quantity
 *       - Pending QC Quantity
 *       - Usable Live Stock Quantity
 *  4. Google Sheet GRN Inward imports (`inventory_transactions` with origin='SHEET') are cross-checked
 *     against ERP GRNs & QC decisions so any uninspected/rejected/held/rework/cancelled GRN qty
 *     present in sheet tabs cannot inflate `inventory_items` usable stock or `items.live_stock_qty`,
 *     while checking existing sheet outward rejection/RTV rows so nothing is ever double-deducted.
 */
import { query, txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { dec, toQty } from './money.js';
import { invalidateItemCache } from '../core/cache.js';

export const ROUND4 = (n: number): number => Math.round(n * 10000) / 10000;

export interface GrnLineQcInput {
  grnStatus: string;
  voidedAt: string | null;
  qcRequired: boolean;
  grnQty: number;
  lineAcceptedQty: number | null;
  lineRejectedQty: number | null;
  qiStatus: string | null;
  qiAcceptedQty: number | null;
  qiRejectedQty: number | null;
  qiHoldQty: number | null;
  qiReworkQty: number | null;
}

export interface GrnLineQcBreakdown {
  physicalQty: number;
  acceptedQty: number;
  rejectedQty: number;
  holdQty: number;
  reworkQty: number;
  pendingQcQty: number;
  usableQty: number;
  excludedQty: number;
}

/**
 * Authoritative breakdown of a single GRN line into physical vs QC buckets vs usable stock.
 */
export function classifyGrnLineQuantities(input: GrnLineQcInput): GrnLineQcBreakdown {
  const physical = ROUND4(Math.max(0, Number(input.grnQty || 0)));
  if (input.voidedAt != null || input.grnStatus === 'CANCELLED' || input.grnStatus === 'DRAFT' || physical <= 0) {
    return {
      physicalQty: input.voidedAt != null ? 0 : physical,
      acceptedQty: 0,
      rejectedQty: 0,
      holdQty: 0,
      reworkQty: 0,
      pendingQcQty: 0,
      usableQty: 0,
      excludedQty: input.grnStatus === 'POSTED' && input.voidedAt == null ? physical : 0,
    };
  }

  const hasQc = input.qcRequired || input.qiStatus != null;
  if (!hasQc) {
    return {
      physicalQty: physical,
      acceptedQty: physical,
      rejectedQty: 0,
      holdQty: 0,
      reworkQty: 0,
      pendingQcQty: 0,
      usableQty: physical,
      excludedQty: 0,
    };
  }

  const status = input.qiStatus ?? 'PENDING_QC';
  if (status === 'CANCELLED') {
    return {
      physicalQty: physical,
      acceptedQty: 0,
      rejectedQty: 0,
      holdQty: 0,
      reworkQty: 0,
      pendingQcQty: 0,
      usableQty: 0,
      excludedQty: physical,
    };
  }

  if (status === 'QC_PASSED' || status === 'ACCEPTED_WITH_DEVIATION') {
    const acc = ROUND4(Math.max(0, Math.min(physical, Number(input.lineAcceptedQty ?? input.qiAcceptedQty ?? 0))));
    const rej = ROUND4(Math.max(0, Number(input.lineRejectedQty ?? input.qiRejectedQty ?? ROUND4(physical - acc))));
    return {
      physicalQty: physical,
      acceptedQty: acc,
      rejectedQty: rej,
      holdQty: 0,
      reworkQty: 0,
      pendingQcQty: 0,
      usableQty: acc,
      excludedQty: ROUND4(Math.max(0, physical - acc)),
    };
  }

  if (status === 'QC_FAILED') {
    const rej = ROUND4(Math.max(0, Math.min(physical, Number(input.lineRejectedQty ?? input.qiRejectedQty ?? physical))));
    const finalRej = rej > 0 ? rej : physical;
    return {
      physicalQty: physical,
      acceptedQty: 0,
      rejectedQty: finalRej,
      holdQty: 0,
      reworkQty: 0,
      pendingQcQty: 0,
      usableQty: 0,
      excludedQty: physical,
    };
  }

  if (status === 'REWORK') {
    const rej = ROUND4(Math.max(0, Number(input.qiRejectedQty ?? 0)));
    const hold = ROUND4(Math.max(0, Number(input.qiHoldQty ?? 0)));
    const rwRaw = Number(input.qiReworkQty ?? 0);
    const rw = ROUND4(rwRaw > 0 ? Math.min(physical, rwRaw) : Math.max(0, physical - rej - hold));
    return {
      physicalQty: physical,
      acceptedQty: 0,
      rejectedQty: rej,
      holdQty: hold,
      reworkQty: rw,
      pendingQcQty: 0,
      usableQty: 0,
      excludedQty: physical,
    };
  }

  if (status === 'ON_HOLD') {
    const rej = ROUND4(Math.max(0, Number(input.qiRejectedQty ?? 0)));
    const rw = ROUND4(Math.max(0, Number(input.qiReworkQty ?? 0)));
    const holdRaw = Number(input.qiHoldQty ?? 0);
    const hold = ROUND4(holdRaw > 0 ? Math.min(physical, holdRaw) : Math.max(0, physical - rej - rw));
    return {
      physicalQty: physical,
      acceptedQty: 0,
      rejectedQty: rej,
      holdQty: hold,
      reworkQty: rw,
      pendingQcQty: 0,
      usableQty: 0,
      excludedQty: physical,
    };
  }

  // PENDING_QC / QC_IN_PROGRESS -> completely withheld from usable stock until decided
  return {
    physicalQty: physical,
    acceptedQty: 0,
    rejectedQty: 0,
    holdQty: 0,
    reworkQty: 0,
    pendingQcQty: physical,
    usableQty: 0,
    excludedQty: physical,
  };
}

export interface SheetQcExclusionResult {
  /** key `${category}\u0000${UPPER(item_code)}` -> total sheet qty excluded because of QC reject/hold/rework/pending or cancelled GRN */
  byCategoryCode: Map<string, {
    excludedQty: number;
    rejectedQty: number;
    holdQty: number;
    reworkQty: number;
    pendingQcQty: number;
    details: Array<{ txnId: number; grnNo: string; excludedQty: number; status: string }>;
  }>;
  /** item_id -> QC totals across all ERP inspections (even when not yet synced to sheet) */
  byItemId: Map<number, {
    itemCode: string;
    physicalGrnQty: number;
    acceptedGrnQty: number;
    rejectedQty: number;
    holdQty: number;
    reworkQty: number;
    pendingQcQty: number;
    returnedToVendorQty: number;
    sheetExcludedQty: number;
  }>;
  updatedTxnCount: number;
}

/**
 * Cross-references all POSTED sheet inward transactions (`GRN_INWARD`, `INVENTORY_IN`)
 * against ERP GRNs & QC inspections, annotates `inventory_transactions.qc_excluded_qty` /
 * `qc_status_ref` / `qc_inspection_id` idempotently, and computes per-(category, itemCode)
 * exclusions after checking whether any corresponding outward rejection/return/reversal
 * already exists on the sheet (so nothing is ever double-deducted).
 */
export async function computeSheetQcExclusions(
  tx: Queryable,
  opts: { category?: string; persistAnnotations?: boolean } = {},
): Promise<SheetQcExclusionResult> {
  const byCategoryCode: SheetQcExclusionResult['byCategoryCode'] = new Map();
  const byItemId: SheetQcExclusionResult['byItemId'] = new Map();

  // 1. Fetch all ERP GRN lines with QC activity or Cancelled/Voided state in a single small scan.
  const qcLines = await txQuery<{
    grn_id: string;
    grn_no: string;
    financial_year: string;
    grn_status: string;
    grn_qc_status: string;
    item_id: string;
    item_code: string;
    voided: boolean;
    qc_required: boolean;
    grn_qty: string;
    line_accepted: string | null;
    line_rejected: string | null;
    qi_id: string | null;
    qi_status: string | null;
    qi_accepted: string | null;
    qi_rejected: string | null;
    qi_hold: string | null;
    qi_rework: string | null;
    rtv_qty: string;
  }>(
    tx,
    `SELECT gh.id AS grn_id, gh.grn_no, gh.financial_year, gh.status AS grn_status, gh.qc_status AS grn_qc_status,
            gl.item_id, gl.item_code, (gl.voided_at IS NOT NULL) AS voided,
            COALESCE(gl.qc_required, FALSE) AS qc_required,
            gl.grn_qty::text, gl.accepted_qty::text AS line_accepted, gl.rejected_qty::text AS line_rejected,
            qi.id AS qi_id, qi.status AS qi_status, qi.accepted_qty::text AS qi_accepted,
            qi.rejected_qty::text AS qi_rejected, qi.hold_qty::text AS qi_hold, qi.rework_qty::text AS qi_rework,
            COALESCE(qi.returned_to_vendor_qty, 0)::text AS rtv_qty
       FROM grn_lines gl
       JOIN grn_headers gh ON gh.id = gl.grn_id
       LEFT JOIN LATERAL (
         SELECT q.id, q.status, q.accepted_qty, q.rejected_qty, q.hold_qty, q.rework_qty, q.returned_to_vendor_qty
           FROM qc_inspections q
          WHERE q.grn_line_id = gl.id
          ORDER BY q.id DESC
          LIMIT 1
       ) qi ON TRUE
      WHERE gh.status = 'CANCELLED'
         OR gl.voided_at IS NOT NULL
         OR COALESCE(gl.qc_required, FALSE) = TRUE
         OR qi.id IS NOT NULL`,
  );

  // Build item-level QC totals and group GRN lines that have non-usable qty by (grnNoUpper, itemCodeUpper)
  interface GrnItemSummary {
    grnId: number;
    grnNo: string;
    fy: string;
    grnStatus: string;
    grnQcStatus: string;
    itemId: number;
    itemCode: string;
    voidedOnly: boolean;
    physicalSum: number;
    usableSum: number;
    rejectedSum: number;
    holdSum: number;
    reworkSum: number;
    pendingSum: number;
    latestQiId: number | null;
    latestQiStatus: string | null;
  }
  const byDocFyItem = new Map<string, GrnItemSummary>();
  const nonUsableGrnNos = new Set<string>();

  for (const r of qcLines) {
    const itemId = Number(r.item_id);
    const b = classifyGrnLineQuantities({
      grnStatus: r.grn_status,
      voidedAt: r.voided ? 'voided' : null,
      qcRequired: r.qc_required,
      grnQty: Number(r.grn_qty || 0),
      lineAcceptedQty: r.line_accepted != null ? Number(r.line_accepted) : null,
      lineRejectedQty: r.line_rejected != null ? Number(r.line_rejected) : null,
      qiStatus: r.qi_status,
      qiAcceptedQty: r.qi_accepted != null ? Number(r.qi_accepted) : null,
      qiRejectedQty: r.qi_rejected != null ? Number(r.qi_rejected) : null,
      qiHoldQty: r.qi_hold != null ? Number(r.qi_hold) : null,
      qiReworkQty: r.qi_rework != null ? Number(r.qi_rework) : null,
    });

    if (!r.voided && (r.qc_required || r.qi_id != null)) {
      const ib = byItemId.get(itemId) ?? {
        itemCode: r.item_code, physicalGrnQty: 0, acceptedGrnQty: 0,
        rejectedQty: 0, holdQty: 0, reworkQty: 0, pendingQcQty: 0, returnedToVendorQty: 0, sheetExcludedQty: 0,
      };
      if (r.grn_status === 'POSTED') {
        ib.physicalGrnQty = ROUND4(ib.physicalGrnQty + b.physicalQty);
        ib.acceptedGrnQty = ROUND4(ib.acceptedGrnQty + b.acceptedQty);
        ib.rejectedQty = ROUND4(ib.rejectedQty + b.rejectedQty);
        ib.holdQty = ROUND4(ib.holdQty + b.holdQty);
        ib.reworkQty = ROUND4(ib.reworkQty + b.reworkQty);
        ib.pendingQcQty = ROUND4(ib.pendingQcQty + b.pendingQcQty);
      }
      ib.returnedToVendorQty = ROUND4(ib.returnedToVendorQty + Number(r.rtv_qty || 0));
      byItemId.set(itemId, ib);
    }

    const grnUpper = r.grn_no.trim().toUpperCase();
    const codeUpper = r.item_code.trim().toUpperCase();
    const key = `${grnUpper}\u0000${r.financial_year}\u0000${codeUpper}`;
    const g = byDocFyItem.get(key) ?? {
      grnId: Number(r.grn_id),
      grnNo: r.grn_no,
      fy: r.financial_year,
      grnStatus: r.grn_status,
      grnQcStatus: r.grn_qc_status,
      itemId,
      itemCode: r.item_code,
      voidedOnly: true,
      physicalSum: 0,
      usableSum: 0,
      rejectedSum: 0,
      holdSum: 0,
      reworkSum: 0,
      pendingSum: 0,
      latestQiId: null,
      latestQiStatus: null,
    };
    if (!r.voided) g.voidedOnly = false;
    g.physicalSum = ROUND4(g.physicalSum + b.physicalQty);
    g.usableSum = ROUND4(g.usableSum + b.usableQty);
    g.rejectedSum = ROUND4(g.rejectedSum + b.rejectedQty);
    g.holdSum = ROUND4(g.holdSum + b.holdQty);
    g.reworkSum = ROUND4(g.reworkSum + b.reworkQty);
    g.pendingSum = ROUND4(g.pendingSum + b.pendingQcQty);
    if (r.qi_id != null && (g.latestQiId == null || Number(r.qi_id) > g.latestQiId)) {
      g.latestQiId = Number(r.qi_id);
      g.latestQiStatus = r.qi_status;
    }
    byDocFyItem.set(key, g);

    if (r.grn_status !== 'POSTED' || r.voided || b.excludedQty > 0.0001) {
      nonUsableGrnNos.add(grnUpper);
    }
  }

  // Also include any sheet transactions that currently have qc_excluded_qty > 0 so cleared holds/repasses unset cleanly
  const prevAnnotated = await txQuery<{ ref_upper: string }>(
    tx,
    `SELECT DISTINCT upper(btrim(reference_doc_no)) AS ref_upper
       FROM inventory_transactions
      WHERE qc_excluded_qty > 0 AND reference_doc_no IS NOT NULL${opts.category ? ' AND category = $1' : ''}`,
    opts.category ? [opts.category] : [],
  );
  for (const p of prevAnnotated) nonUsableGrnNos.add(p.ref_upper);

  const grnNoList = [...nonUsableGrnNos];
  let updatedTxnCount = 0;

  if (grnNoList.length > 0) {
    const catSql = opts.category ? 'AND it.category = $2' : '';
    const sheetTxns = await txQuery<{
      txn_id: string;
      category: string;
      item_id: string | null;
      item_code: string;
      txn_type: string;
      direction: string;
      quantity: string;
      txn_fy: string;
      reference_doc_no: string;
      notes: string | null;
      cur_excluded: string;
      cur_qc_ref: string | null;
      cur_qi_id: string | null;
    }>(
      tx,
      `SELECT it.id AS txn_id, it.category, it.item_id, it.item_code, it.txn_type, it.direction,
              it.quantity::text, zolex_fy_label(it.txn_date::date) AS txn_fy,
              it.reference_doc_no, it.notes,
              COALESCE(it.qc_excluded_qty, 0)::text AS cur_excluded,
              it.qc_status_ref AS cur_qc_ref,
              it.qc_inspection_id::text AS cur_qi_id
         FROM inventory_transactions it
        WHERE it.origin = 'SHEET'
          AND it.status = 'POSTED'
          AND upper(btrim(it.reference_doc_no)) = ANY($1::text[])
          ${catSql}
        ORDER BY it.id`,
      opts.category ? [grnNoList, opts.category] : [grnNoList],
    );

    const reversedByDoc = new Map<string, number>();
    const inwards: typeof sheetTxns = [];
    for (const t of sheetTxns) {
      if (t.direction === 'IN' && (t.txn_type === 'GRN_INWARD' || t.txn_type === 'INVENTORY_IN')) {
        inwards.push(t);
      } else if (
        t.direction === 'OUT'
        && (
          /(REJECT|RTV|RETURN|REVERSAL)/i.test(t.txn_type)
          || /(reject|rtv|return to vendor|qc fail|cancel)/i.test(t.notes ?? '')
        )
      ) {
        const k = `${t.category}\u0000${t.item_code.trim().toUpperCase()}\u0000${t.reference_doc_no.trim().toUpperCase()}`;
        reversedByDoc.set(k, ROUND4((reversedByDoc.get(k) ?? 0) + Number(t.quantity || 0)));
      }
    }

    const txnUpdates: Array<{ id: number; excludedQty: number; qcRef: string | null; qiId: number | null }> = [];
    const docBudgetUsed = new Map<string, number>();

    for (const t of inwards) {
      const grnUpper = t.reference_doc_no.trim().toUpperCase();
      const codeUpper = t.item_code.trim().toUpperCase();
      // Match exact FY first, fallback to any FY summary for same (grn_no, item_code)
      let summary = byDocFyItem.get(`${grnUpper}\u0000${t.txn_fy}\u0000${codeUpper}`);
      if (!summary) {
        for (const v of byDocFyItem.values()) {
          if (v.grnNo.trim().toUpperCase() === grnUpper && v.itemCode.trim().toUpperCase() === codeUpper) {
            summary = v;
            break;
          }
        }
      }
      if (!summary) {
        // Clear stale annotation if no longer matching
        if (Number(t.cur_excluded || 0) > 0 || t.cur_qc_ref != null || t.cur_qi_id != null) {
          txnUpdates.push({ id: Number(t.txn_id), excludedQty: 0, qcRef: null, qiId: null });
        }
        continue;
      }

      const txnQty = ROUND4(Number(t.quantity || 0));
      let effectiveStatus: string | null = null;
      if (summary.grnStatus === 'CANCELLED' || summary.voidedOnly) effectiveStatus = 'CANCELLED';
      else if (summary.latestQiStatus) effectiveStatus = summary.latestQiStatus;
      else if (summary.grnQcStatus && summary.grnQcStatus !== 'NOT_APPLICABLE') effectiveStatus = summary.grnQcStatus;

      const docKey = `${t.category}\u0000${codeUpper}\u0000${grnUpper}`;
      const revOut = reversedByDoc.get(docKey) ?? 0;
      const allowedOnSheet = ROUND4(summary.usableSum + revOut);
      const prevUsed = docBudgetUsed.get(docKey) ?? 0;
      const remainingAllowed = ROUND4(Math.max(0, allowedOnSheet - prevUsed));
      const usableForThisTxn = ROUND4(Math.min(txnQty, remainingAllowed));
      docBudgetUsed.set(docKey, ROUND4(prevUsed + usableForThisTxn));

      const hasNonUsable = summary.grnStatus !== 'POSTED' || summary.voidedOnly || summary.usableSum < summary.physicalSum - 0.0001;
      const excludedQty = hasNonUsable ? ROUND4(Math.max(0, txnQty - usableForThisTxn)) : 0;
      const qiId = summary.latestQiId;
      const curExcl = ROUND4(Number(t.cur_excluded || 0));

      if (
        Math.abs(curExcl - excludedQty) > 0.0001
        || (t.cur_qc_ref ?? null) !== effectiveStatus
        || (t.cur_qi_id ? Number(t.cur_qi_id) : null) !== qiId
      ) {
        txnUpdates.push({ id: Number(t.txn_id), excludedQty, qcRef: effectiveStatus, qiId });
      }

      if (excludedQty > 0.0001) {
        const catCodeKey = `${t.category}\u0000${codeUpper}`;
        const bucket = byCategoryCode.get(catCodeKey) ?? {
          excludedQty: 0, rejectedQty: 0, holdQty: 0, reworkQty: 0, pendingQcQty: 0, details: [],
        };
        bucket.excludedQty = ROUND4(bucket.excludedQty + excludedQty);
        bucket.rejectedQty = ROUND4(bucket.rejectedQty + Math.min(excludedQty, summary.rejectedSum));
        bucket.holdQty = ROUND4(bucket.holdQty + Math.min(excludedQty, summary.holdSum));
        bucket.reworkQty = ROUND4(bucket.reworkQty + Math.min(excludedQty, summary.reworkSum));
        bucket.pendingQcQty = ROUND4(bucket.pendingQcQty + Math.min(excludedQty, summary.pendingSum));
        bucket.details.push({
          txnId: Number(t.txn_id),
          grnNo: summary.grnNo,
          excludedQty,
          status: effectiveStatus ?? 'PENDING_QC',
        });
        byCategoryCode.set(catCodeKey, bucket);
      }
    }

    if (opts.persistAnnotations !== false && txnUpdates.length > 0) {
      for (const u of txnUpdates) {
        await tx.query(
          `UPDATE inventory_transactions
              SET qc_excluded_qty = $2, qc_status_ref = $3, qc_inspection_id = $4
            WHERE id = $1`,
          [u.id, u.excludedQty, u.qcRef, u.qiId],
        );
        updatedTxnCount += 1;
      }
    }
  }

  // Propagate total sheetExcludedQty into each item's byItemId summary
  for (const ib of byItemId.values()) {
    const codeKey = ib.itemCode.trim().toUpperCase();
    let sheetExcludedQty = 0;
    for (const [k, v] of byCategoryCode) {
      if (k.endsWith(`\u0000${codeKey}`)) sheetExcludedQty = ROUND4(sheetExcludedQty + v.excludedQty);
    }
    ib.sheetExcludedQty = sheetExcludedQty;
  }

  return { byCategoryCode, byItemId, updatedTxnCount };
}

/**
 * Syncs `inventory_items` QC columns (`qc_excluded_qty`, `qc_rejected_qty`, `qc_hold_qty`,
 * `qc_rework_qty`, `qc_pending_qty`) so every category register & overview reflects the exact
 * excluded QC/cancelled sheet inflows and live quarantine/rework counts without altering raw
 * `sheet_live_stock_qty`.
 */
export async function syncInventoryItemsQcBuckets(
  tx: Queryable,
  exclusions: SheetQcExclusionResult,
  category?: string,
): Promise<number> {
  const catSql = category ? 'WHERE ii.deleted_at IS NULL AND ii.category = $1' : 'WHERE ii.deleted_at IS NULL';
  const rows = await txQuery<{
    id: string; category: string; item_code: string; item_id: string | null;
    qc_excluded_qty: string; qc_rejected_qty: string; qc_hold_qty: string; qc_rework_qty: string; qc_pending_qty: string;
  }>(
    tx,
    `SELECT ii.id, ii.category, ii.item_code, itm.id AS item_id,
            COALESCE(ii.qc_excluded_qty, 0) AS qc_excluded_qty,
            COALESCE(ii.qc_rejected_qty, 0) AS qc_rejected_qty,
            COALESCE(ii.qc_hold_qty, 0) AS qc_hold_qty,
            COALESCE(ii.qc_rework_qty, 0) AS qc_rework_qty,
            COALESCE(ii.qc_pending_qty, 0) AS qc_pending_qty
       FROM inventory_items ii
       LEFT JOIN items itm ON upper(btrim(itm.item_code)) = upper(btrim(ii.item_code)) AND itm.deleted_at IS NULL
      ${catSql}`,
    category ? [category] : [],
  );

  let updated = 0;
  for (const r of rows) {
    const codeKey = r.item_code.trim().toUpperCase();
    const sheetBucket = exclusions.byCategoryCode.get(`${r.category}\u0000${codeKey}`);
    const itemBucket = r.item_id ? exclusions.byItemId.get(Number(r.item_id)) : undefined;

    const wantExcl = ROUND4(sheetBucket?.excludedQty ?? 0);
    const wantRej = ROUND4(itemBucket?.rejectedQty ?? sheetBucket?.rejectedQty ?? 0);
    const wantHold = ROUND4(itemBucket?.holdQty ?? sheetBucket?.holdQty ?? 0);
    const wantRw = ROUND4(itemBucket?.reworkQty ?? sheetBucket?.reworkQty ?? 0);
    const wantPend = ROUND4(itemBucket?.pendingQcQty ?? sheetBucket?.pendingQcQty ?? 0);

    if (
      Math.abs(wantExcl - Number(r.qc_excluded_qty || 0)) > 0.0001
      || Math.abs(wantRej - Number(r.qc_rejected_qty || 0)) > 0.0001
      || Math.abs(wantHold - Number(r.qc_hold_qty || 0)) > 0.0001
      || Math.abs(wantRw - Number(r.qc_rework_qty || 0)) > 0.0001
      || Math.abs(wantPend - Number(r.qc_pending_qty || 0)) > 0.0001
    ) {
      await tx.query(
        `UPDATE inventory_items
            SET qc_excluded_qty = $2,
                qc_rejected_qty = $3,
                qc_hold_qty = $4,
                qc_rework_qty = $5,
                qc_pending_qty = $6,
                updated_at = now()
          WHERE id = $1`,
        [r.id, wantExcl, wantRej, wantHold, wantRw, wantPend],
      );
      updated += 1;
    }
  }
  return updated;
}

export interface ItemStockBreakdown {
  itemId: number;
  itemCode: string;
  usableLiveStockQty: number;
  physicalGrnQty: number;
  qcAcceptedQty: number;
  qcRejectedQty: number;
  qcHoldQty: number;
  qcReworkQty: number;
  pendingQcQty: number;
  returnedToVendorQty: number;
  sheetExcludedQty: number;
}

/**
 * Computes authoritative item-wise live stock + QC breakdown for a list of item IDs
 * (or all items with GRN/QC activity). Used by Item Master, Stock Overview, Exports & APIs.
 */
export async function getAuthoritativeItemStockBreakdown(
  db?: Queryable,
  itemIds?: number[],
): Promise<Map<number, ItemStockBreakdown>> {
  const idFilter = itemIds && itemIds.length > 0 ? 'AND i.id = ANY($1::bigint[])' : '';
  const params = itemIds && itemIds.length > 0 ? [itemIds] : [];
  type BreakdownRow = {
    item_id: string;
    item_code: string;
    live_stock_qty: string;
    physical_grn_qty: string;
    accepted_grn_qty: string;
    rejected_qty: string;
    hold_qty: string;
    rework_qty: string;
    pending_qc_qty: string;
    rtv_qty: string;
    sheet_excluded_qty: string;
  };
  const sql = `SELECT i.id AS item_id,
            i.item_code,
            COALESCE(i.live_stock_qty, 0) AS live_stock_qty,
            COALESCE(qc_agg.physical_grn_qty, 0) AS physical_grn_qty,
            COALESCE(qc_agg.accepted_grn_qty, 0) AS accepted_grn_qty,
            COALESCE(qc_agg.rejected_qty, 0) AS rejected_qty,
            COALESCE(qc_agg.hold_qty, 0) AS hold_qty,
            COALESCE(qc_agg.rework_qty, 0) AS rework_qty,
            COALESCE(qc_agg.pending_qc_qty, 0) AS pending_qc_qty,
            COALESCE(qc_agg.rtv_qty, 0) AS rtv_qty,
            COALESCE(inv_excl.sheet_excluded_qty, 0) AS sheet_excluded_qty
       FROM items i
       LEFT JOIN (
         SELECT gl.item_id,
                SUM(CASE WHEN gh.status = 'POSTED' AND gl.voided_at IS NULL THEN gl.grn_qty ELSE 0 END) AS physical_grn_qty,
                SUM(
                  CASE
                    WHEN gh.status <> 'POSTED' OR gl.voided_at IS NOT NULL THEN 0
                    WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
                    WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
                    ELSE 0
                  END
                ) AS accepted_grn_qty,
                SUM(
                  CASE
                    WHEN gh.status <> 'POSTED' OR gl.voided_at IS NOT NULL THEN 0
                    WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.rejected_qty, qi.rejected_qty, 0)
                    WHEN qi.status = 'QC_FAILED' THEN COALESCE(NULLIF(gl.rejected_qty, 0), NULLIF(qi.rejected_qty, 0), gl.grn_qty)
                    WHEN qi.status IN ('REWORK', 'ON_HOLD') THEN COALESCE(qi.rejected_qty, 0)
                    ELSE 0
                  END
                ) AS rejected_qty,
                SUM(
                  CASE
                    WHEN gh.status = 'POSTED' AND gl.voided_at IS NULL AND qi.status = 'ON_HOLD'
                    THEN CASE WHEN COALESCE(qi.hold_qty, 0) > 0 THEN qi.hold_qty ELSE GREATEST(0, gl.grn_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.rework_qty, 0)) END
                    ELSE 0
                  END
                ) AS hold_qty,
                SUM(
                  CASE
                    WHEN gh.status = 'POSTED' AND gl.voided_at IS NULL AND qi.status = 'REWORK'
                    THEN CASE WHEN COALESCE(qi.rework_qty, 0) > 0 THEN qi.rework_qty ELSE GREATEST(0, gl.grn_qty - COALESCE(qi.rejected_qty, 0) - COALESCE(qi.hold_qty, 0)) END
                    ELSE 0
                  END
                ) AS rework_qty,
                SUM(
                  CASE
                    WHEN gh.status = 'POSTED' AND gl.voided_at IS NULL
                     AND (COALESCE(gl.qc_required, FALSE) = TRUE OR qi.id IS NOT NULL)
                     AND COALESCE(qi.status, 'PENDING_QC') IN ('PENDING_QC', 'QC_IN_PROGRESS')
                    THEN gl.grn_qty
                    ELSE 0
                  END
                ) AS pending_qc_qty,
                SUM(COALESCE(qi.returned_to_vendor_qty, 0)) AS rtv_qty
           FROM grn_lines gl
           JOIN grn_headers gh ON gh.id = gl.grn_id
           LEFT JOIN LATERAL (
             SELECT q.id, q.status, q.accepted_qty, q.rejected_qty, q.hold_qty, q.rework_qty, q.returned_to_vendor_qty
               FROM qc_inspections q
              WHERE q.grn_line_id = gl.id
              ORDER BY q.id DESC
              LIMIT 1
           ) qi ON TRUE
          WHERE gl.voided_at IS NULL
          GROUP BY gl.item_id
       ) qc_agg ON qc_agg.item_id = i.id
       LEFT JOIN (
         SELECT upper(btrim(ii.item_code)) AS code_key,
                SUM(COALESCE(ii.qc_excluded_qty, 0)) AS sheet_excluded_qty
           FROM inventory_items ii
          WHERE ii.deleted_at IS NULL
          GROUP BY upper(btrim(ii.item_code))
       ) inv_excl ON inv_excl.code_key = upper(btrim(i.item_code))
      WHERE i.deleted_at IS NULL
        ${idFilter}`;
  const rows = db ? await txQuery<BreakdownRow>(db, sql, params) : await query<BreakdownRow>(sql, params);

  const out = new Map<number, ItemStockBreakdown>();
  for (const r of rows) {
    const id = Number(r.item_id);
    out.set(id, {
      itemId: id,
      itemCode: r.item_code,
      usableLiveStockQty: ROUND4(Number(r.live_stock_qty || 0)),
      physicalGrnQty: ROUND4(Number(r.physical_grn_qty || 0)),
      qcAcceptedQty: ROUND4(Number(r.accepted_grn_qty || 0)),
      qcRejectedQty: ROUND4(Number(r.rejected_qty || 0)),
      qcHoldQty: ROUND4(Number(r.hold_qty || 0)),
      qcReworkQty: ROUND4(Number(r.rework_qty || 0)),
      pendingQcQty: ROUND4(Number(r.pending_qc_qty || 0)),
      returnedToVendorQty: ROUND4(Number(r.rtv_qty || 0)),
      sheetExcludedQty: ROUND4(Number(r.sheet_excluded_qty || 0)),
    });
  }
  return out;
}

export interface ReconcileQcStockReport {
  updatedTxnAnnotations: number;
  updatedInventoryItems: number;
  correctedItemsCount: number;
  corrections: Array<{
    itemId: number;
    itemCode: string;
    beforeLiveStock: number;
    afterLiveStock: number;
    excludedQty: number;
    source: string;
    details: string;
  }>;
}

/**
 * Historical & live self-healing reconciliation:
 *  1. Computes exact per-transaction & per-item QC/cancelled GRN exclusions on sheet GRN inflows.
 *  2. Updates `inventory_transactions.qc_excluded_qty` and `inventory_items.qc_*` buckets.
 *  3. Verifies two possible sources of inflation on `items.live_stock_qty` without double-deducting:
 *       a) `SHEET_SYNC` / sheet GRN inward inflated `items.live_stock_qty` by `excludedQty`
 *          (i.e. item's current `live_stock_qty` still equals or exceeds usable sheet + ERP pending,
 *           or previous `SHEET_SYNC` specifically synced raw `sheetQty` containing that GRN!).
 *       b) Any ERP GRN line (`stock_ledger` `GRN_INWARD` - `GRN_REVERSAL`) whose net ledger balance
 *          exceeds `usableQty` for that `grn_line_id`.
 *  4. Applies exact `QC_REJECTION_CORRECTION` ledger entries idempotently (locked with `FOR UPDATE`)
 *     and records a before/after audit row in `qc_stock_reconciliation_log`.
 */
export async function reconcileAndCorrectQcStock(
  tx: Queryable,
  opts: { userId?: number | null; reason?: string } = {},
): Promise<ReconcileQcStockReport> {
  const excl = await computeSheetQcExclusions(tx, { persistAnnotations: true });
  const updatedInventoryItems = await syncInventoryItemsQcBuckets(tx, excl);
  const corrections: ReconcileQcStockReport['corrections'] = [];

  // A. Check ERP GRN ledger net vs usable_qty (direct ERP GRN posting discrepancy, if any)
  const erpLineMismatches = await txQuery<{
    grn_id: string;
    grn_no: string;
    grn_line_id: string;
    item_id: string;
    item_code: string;
    uom_id: string | null;
    grn_status: string;
    qi_status: string | null;
    voided: boolean;
    usable_qty: string;
    ledger_net: string;
  }>(
    tx,
    `SELECT gh.id AS grn_id, gh.grn_no, gl.id AS grn_line_id, gl.item_id, gl.item_code, gl.uom_id,
            gh.status AS grn_status, qi.status AS qi_status, (gl.voided_at IS NOT NULL) AS voided,
            CASE
              WHEN gh.status <> 'POSTED' OR gl.voided_at IS NOT NULL THEN 0
              WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
              WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
              ELSE 0
            END AS usable_qty,
            COALESCE(sl_agg.net_qty, 0) AS ledger_net
       FROM grn_lines gl
       JOIN grn_headers gh ON gh.id = gl.grn_id
       LEFT JOIN LATERAL (
         SELECT q.id, q.status, q.accepted_qty FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
       ) qi ON TRUE
       JOIN (
         SELECT grn_line_id, SUM(inward_qty - outward_qty) AS net_qty
           FROM stock_ledger
          WHERE grn_line_id IS NOT NULL
          GROUP BY grn_line_id
       ) sl_agg ON sl_agg.grn_line_id = gl.id
      WHERE ABS(
        COALESCE(sl_agg.net_qty, 0) - CASE
          WHEN gh.status <> 'POSTED' OR gl.voided_at IS NOT NULL THEN 0
          WHEN COALESCE(gl.qc_required, FALSE) = FALSE AND qi.id IS NULL THEN gl.grn_qty
          WHEN qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION') THEN COALESCE(gl.accepted_qty, qi.accepted_qty, 0)
          ELSE 0
        END
      ) > 0.0001`,
  );

  for (const m of erpLineMismatches) {
    const excess = ROUND4(Number(m.ledger_net) - Number(m.usable_qty));
    if (excess <= 0.0001) continue;
    const item = await txQueryOne<{ id: string; item_code: string; live_stock_qty: string; uom_id: string | null }>(
      tx,
      `SELECT id, item_code, live_stock_qty, uom_id FROM items WHERE id = $1 FOR UPDATE`,
      [m.item_id],
    );
    if (!item) continue;
    const before = ROUND4(Number(item.live_stock_qty || 0));
    const deduct = ROUND4(Math.min(before, excess));
    const after = ROUND4(Math.max(0, before - deduct));
    await tx.query(
      `UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1`,
      [item.id, toQty(after)],
    );
    if (deduct > 0.0001) {
      await tx.query(
        `INSERT INTO stock_ledger (
           item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id,
           inward_qty, outward_qty, balance_qty, uom_id, txn_date, remarks, created_by
         ) VALUES ($1, 'QC_REJECTION_CORRECTION', 'GRN', $2, $3, $4, 0, $5, $6, $7, CURRENT_DATE, $8, $9)`,
        [
          item.id, m.grn_id, m.grn_no, m.grn_line_id,
          toQty(deduct), toQty(after), item.uom_id ?? m.uom_id,
          `ERP GRN line ${m.grn_no} QC/cancelled excess inward correction (${m.qi_status ?? m.grn_status})`,
          opts.userId ?? null,
        ],
      );
      await tx.query(
        `INSERT INTO qc_stock_reconciliation_log (
           item_id, item_code, grn_id, grn_no, before_live_stock, after_live_stock,
           excluded_qty, qc_status, reason, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          item.id, item.item_code, m.grn_id, m.grn_no, toQty(before), toQty(after),
          toQty(deduct), m.qi_status ?? m.grn_status,
          opts.reason ?? 'ERP GRN line excess over usable QC quantity',
          opts.userId ?? null,
        ],
      );
      corrections.push({
        itemId: Number(item.id),
        itemCode: item.item_code,
        beforeLiveStock: before,
        afterLiveStock: after,
        excludedQty: deduct,
        source: 'ERP_GRN_LEDGER',
        details: `${m.grn_no} (${m.qi_status ?? m.grn_status}): ledger net ${m.ledger_net}, usable ${m.usable_qty}`,
      });
      invalidateItemCache();
    }
  }

  // B. Check sheet-imported GRN_INWARD inflation (e.g. CPCB004 ZG/PM/0638 synced via Google Sheet before/despite QC failure)
  if (excl.byCategoryCode.size > 0) {
    const affectedCodes = [...new Set([...excl.byCategoryCode.keys()].map((k) => k.split('\u0000')[1]!))];
    const itemRows = await txQuery<{
      id: string; item_code: string; live_stock_qty: string; uom_id: string | null;
      uom_code: string | null; category: string; sheet_uom: string | null;
      raw_sheet_qty: string; qc_excl_qty: string;
    }>(
      tx,
      `SELECT i.id, i.item_code, i.live_stock_qty::text AS live_stock_qty, i.uom_id, u.code AS uom_code,
              ii.category, ii.primary_uom AS sheet_uom, ii.live_stock_qty::text AS raw_sheet_qty,
              COALESCE(ii.qc_excluded_qty, 0)::text AS qc_excl_qty
         FROM items i
         JOIN inventory_items ii ON upper(btrim(ii.item_code)) = upper(btrim(i.item_code))
          AND ii.deleted_at IS NULL AND ii.source_tab IS NOT NULL AND ii.source_row_index IS NOT NULL
         LEFT JOIN lookups u ON u.id = i.uom_id
        WHERE i.deleted_at IS NULL AND upper(btrim(i.item_code)) = ANY($1::text[])
        ORDER BY i.id`,
      [affectedCodes],
    );

    const listingsByItem = new Map<number, typeof itemRows>();
    for (const r of itemRows) {
      const id = Number(r.id);
      const arr = listingsByItem.get(id) ?? [];
      arr.push(r);
      listingsByItem.set(id, arr);
    }

    for (const [itemId, listings] of listingsByItem) {
      const itemLock = await txQueryOne<{ id: string; item_code: string; live_stock_qty: string; uom_id: string | null }>(
        tx,
        `SELECT id, item_code, live_stock_qty, uom_id FROM items WHERE id = $1 FOR UPDATE`,
        [itemId],
      );
      if (!itemLock) continue;
      const currentLive = ROUND4(Number(itemLock.live_stock_qty || 0));

      const rawSheetTotal = ROUND4(listings.reduce((s, l) => s + Number(l.raw_sheet_qty || 0), 0));
      const totalQcExcl = ROUND4(listings.reduce((s, l) => s + Number(l.qc_excl_qty || 0), 0));
      if (totalQcExcl <= 0.0001) continue;

      // Also include any unconfirmed ERP outward/inward delta already applied to `items.live_stock_qty`
      // since the last SHEET_SYNC so we only remove the QC-excluded amount once!
      const alreadyCorrected = await txQueryOne<{ sum_out: string }>(
        tx,
        `SELECT COALESCE(SUM(outward_qty - inward_qty), 0) AS sum_out
           FROM stock_ledger
          WHERE item_id = $1 AND txn_type = 'QC_REJECTION_CORRECTION'`,
        [itemId],
      );
      const lastSheetSync = await txQueryOne<{ created_at: string; balance_qty: string }>(
        tx,
        `SELECT created_at::text AS created_at, balance_qty::text AS balance_qty
           FROM stock_ledger
          WHERE item_id = $1 AND txn_type IN ('SHEET_SYNC', 'STOCK_ALIGNMENT')
          ORDER BY id DESC LIMIT 1`,
        [itemId],
      );
      const priorCorrOut = ROUND4(Number(alreadyCorrected?.sum_out ?? 0));
      // Target usable stock when raw sheet contained `rawSheetTotal` with `totalQcExcl` uninspected/rejected:
      // Calculate post-sync ERP net deltas (requisitions/issues/loss after the latest SHEET_SYNC) so
      // recent valid ERP deductions stay subtracted cleanly.
      let postSyncNet = 0;
      if (lastSheetSync) {
        const postRows = await txQueryOne<{ net_qty: string }>(
          tx,
          `SELECT COALESCE(SUM(inward_qty - outward_qty), 0) AS net_qty
             FROM stock_ledger
            WHERE item_id = $1
              AND txn_type NOT IN ('SHEET_SYNC', 'STOCK_ALIGNMENT', 'QC_REJECTION_CORRECTION')
              AND created_at > $2::timestamptz`,
          [itemId, lastSheetSync.created_at],
        );
        postSyncNet = ROUND4(Number(postRows?.net_qty ?? 0));
      }

      const expectedUsableFromSheet = ROUND4(Math.max(0, rawSheetTotal - totalQcExcl + postSyncNet));
      // Idempotent guard: only reduce down to expectedUsableFromSheet if currentLive is inflated above it,
      // and never subtract more than (totalQcExcl - priorCorrOut) or below zero.
      const maxRemainingCorr = ROUND4(Math.max(0, totalQcExcl - priorCorrOut));
      const excessOverUsable = ROUND4(Math.max(0, currentLive - expectedUsableFromSheet));
      const deduct = ROUND4(Math.min(excessOverUsable, maxRemainingCorr, currentLive));

      if (deduct > 0.0001) {
        const after = ROUND4(Math.max(0, currentLive - deduct));
        const catDetails = listings
          .flatMap((l) => excl.byCategoryCode.get(`${l.category}\u0000${l.item_code.trim().toUpperCase()}`)?.details ?? []);
        const refDocNo = catDetails.map((d) => d.grnNo).slice(0, 3).join(', ');
        const statusSummary = catDetails.map((d) => `${d.grnNo}:${d.status}`).join('; ');

        await tx.query(
          `UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1`,
          [itemId, toQty(after)],
        );
        await tx.query(
          `INSERT INTO stock_ledger (
             item_id, txn_type, reference_type, reference_id, reference_no,
             inward_qty, outward_qty, balance_qty, uom_id, txn_date, remarks, created_by
           ) VALUES ($1, 'QC_REJECTION_CORRECTION', 'QC_STOCK_AUDIT', $2, $3, 0, $4, $5, $6, CURRENT_DATE, $7, $8)`,
          [
            itemId, itemId, refDocNo || itemLock.item_code,
            toQty(deduct), toQty(after), itemLock.uom_id,
            `Excluded non-usable QC/cancelled sheet GRN inward (${statusSummary}) — usable stock reconciled ${toQty(currentLive)} -> ${toQty(after)}`,
            opts.userId ?? null,
          ],
        );
        await tx.query(
          `INSERT INTO qc_stock_reconciliation_log (
             item_id, item_code, grn_no, before_live_stock, after_live_stock,
             excluded_qty, qc_status, reason, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            itemId, itemLock.item_code, refDocNo || null,
            toQty(currentLive), toQty(after), toQty(deduct),
            statusSummary || 'QC_EXCLUDED',
            opts.reason ?? `Excluded QC-rejected/held/pending sheet GRN inward (${statusSummary})`,
            opts.userId ?? null,
          ],
        );
        corrections.push({
          itemId,
          itemCode: itemLock.item_code,
          beforeLiveStock: currentLive,
          afterLiveStock: after,
          excludedQty: deduct,
          source: 'SHEET_GRN_QC_EXCLUSION',
          details: statusSummary,
        });
        invalidateItemCache();
      }
    }
  }

  return {
    updatedTxnAnnotations: excl.updatedTxnCount,
    updatedInventoryItems,
    correctedItemsCount: corrections.length,
    corrections,
  };
}
