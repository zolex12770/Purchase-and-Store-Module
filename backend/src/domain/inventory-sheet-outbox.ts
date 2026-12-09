/**
 * The inventory sheet outbox (migration 080): every ERP stock movement records, IN ITS OWN
 * TRANSACTION, the row the inventory workbooks must receive. The movement and its outbox entry
 * commit or roll back together, so no movement is ever lost on its way to the sheets and none is
 * written for a movement that did not happen.
 *
 * Owner, 2-Dec-2026: "whatever is issued or whatever GRN is made, its live stock must be updated in
 * all Google Sheets". One entry per movement LINE: an issue split over several MLNs writes several
 * ledger rows but one sheet row. Only the facts are recorded here; which workbook and tab the row
 * goes to is decided by the writer (modules/inventory-writeback), outside the store's transaction.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import type { MovementType } from '../modules/inventory/writeback-model.js';

export interface SheetMovement {
  type: MovementType;
  itemId: number;
  /** + adds to stock, - takes out: the net of the line's ledger rows. */
  signedQty: string | number;
  /** stock_ledger.reference_type of the movement. */
  docType: 'REQUISITION' | 'DIRECT_ISSUE' | 'STOCK_ADJUSTMENT' | 'GRN' | 'INVENTORY';
  /** stock_ledger.reference_id (requisition, direct issue, adjustment, GRN); null for an inventory-screen movement. */
  docId: number | null;
  /** stock_ledger.reference_no: the inventory sync matches the entry to the ledger by it. */
  docNo: string;
  /** The line within the document; a reversal without one takes its original's. */
  lineRef?: string | number | null;
  /** YYYY-MM-DD; today when omitted. */
  docDate?: string | null;
  userId: number | null;
  /** What the sheet row says besides the quantity (findings, reason, the counted figures ...). */
  details?: Record<string, unknown>;
}

/** The movement a reversal or correction undoes: it is written only after that one is on the sheet. */
const ORIGINAL_OF: Partial<Record<MovementType, MovementType>> = {
  REQ_ISSUE_REVERSAL: 'REQ_ISSUE',
  DIRECT_ISSUE_REVERSAL: 'DIRECT_ISSUE',
  STOCK_ADJUSTMENT_REVERSAL: 'STOCK_ADJUSTMENT',
  GRN_REVERSAL: 'GRN_RECEIPT',
  GRN_CORRECTION: 'GRN_RECEIPT',
  INVENTORY_REVERSAL: 'INVENTORY_MOVEMENT',
};

/** Records one movement line in the outbox. Never throws for a movement the sheets do not take. */
export async function enqueueSheetMovement(tx: Queryable, m: SheetMovement): Promise<void> {
  const qty = Math.round(Number(m.signedQty) * 10000) / 10000;
  if (!Number.isFinite(qty) || qty === 0) return;
  // Only GRNs created in the ERP are ERP movements: a store GRN reaches the sheets through the store GRN
  // master, as the inventory sync's own rule (erp-pending.ts) counts it.
  if (m.docType === 'GRN') {
    const h = await txQueryOne<{ erp: boolean }>(tx, 'SELECT created_by IS NOT NULL AS erp FROM grn_headers WHERE id = $1', [m.docId]);
    if (!h?.erp) return;
  }
  const item = await txQueryOne<{ item_code: string; item_description: string; uom: string | null }>(
    tx,
    'SELECT i.item_code, i.item_description, u.code AS uom FROM items i LEFT JOIN lookups u ON u.id = i.uom_id WHERE i.id = $1',
    [m.itemId],
  );
  if (!item) return;

  const originalType = ORIGINAL_OF[m.type];
  const suffix = m.type === 'GRN_CORRECTION' ? 'CORR' : originalType ? 'REV' : '';
  let original: { id: string; movement_key: string; marker: string; line_ref: string } | undefined;
  if (originalType) {
    const candidates = await txQuery<{ id: string; movement_key: string; marker: string; line_ref: string; reversed: boolean }>(
      tx,
      `SELECT o.id, o.movement_key, o.marker, o.line_ref,
              EXISTS (SELECT 1 FROM inventory_sheet_outbox r WHERE r.reverses_id = o.id AND r.movement_type = $4) AS reversed
         FROM inventory_sheet_outbox o
        WHERE o.movement_type = $1 AND o.doc_no = $2 AND upper(o.item_code) = upper($3)
        ORDER BY o.id`,
      [originalType, m.docNo, item.item_code, m.type],
    );
    const line = m.lineRef === undefined || m.lineRef === null ? null : String(m.lineRef);
    const open = (c: (typeof candidates)[number]) => m.type === 'GRN_CORRECTION' || !c.reversed;
    original = candidates.find((c) => c.line_ref === line && open(c)) ?? candidates.find(open);
  }
  const lineRef = original?.line_ref ?? String(m.lineRef ?? 1);
  const baseKey = original ? `${original.movement_key}:${suffix}` : `${m.docType}:${m.docNo}:${lineRef}${suffix ? `:${suffix}` : ''}`;
  const baseMarker = original ? `${original.marker}/${suffix}` : `ERP-${m.docNo}/${lineRef}${suffix ? `/${suffix}` : ''}`;

  // The same line moving twice in one document (a correction repeated, a line listed twice) is a
  // second movement: it gets its own entry, numbered.
  for (let n = 1; n <= 50; n += 1) {
    const tag = n === 1 ? '' : `#${n}`;
    const inserted = await txQueryOne<{ id: string }>(
      tx,
      `INSERT INTO inventory_sheet_outbox (movement_key, movement_type, reverses_id, item_id, item_code, item_name, uom,
                                           signed_qty, doc_type, doc_id, doc_no, line_ref, doc_date, details, marker, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::date, CURRENT_DATE), $14, $15, $16)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        `${baseKey}${tag}`, m.type, original?.id ?? null, m.itemId, item.item_code, item.item_description, item.uom,
        qty, m.docType, m.docId, m.docNo, lineRef, m.docDate ?? null, JSON.stringify(m.details ?? {}), `${baseMarker}${tag}`,
        m.userId,
      ],
    );
    if (inserted) return;
  }
  throw new Error(`Could not record the sheet entry of ${m.docNo} (${item.item_code}): too many movements of one line.`);
}
