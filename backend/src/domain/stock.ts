/**
 * Stock inward, MLN issuance and the stock ledger (GRN reconstruction, Part 2/6/9).
 *
 * The single place that moves `items.live_stock_qty` and appends to
 * `stock_ledger` — GRN post/cancel are the only two callers today, and every
 * future outward movement (issue, transfer, consumption, adjustment) is meant
 * to go through the same `moveStock()` shape, not invent its own update.
 *
 * MLN generation uses a native PostgreSQL SEQUENCE (`mln_number_seq`), which
 * is lock-free and safe under concurrent posting by construction — two
 * transactions calling `nextval()` at the same instant are always handed
 * different numbers, with no risk of the duplicate-under-concurrency failure
 * a hand-rolled counter row would need extra locking to avoid.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { dec, toQty } from './money.js';
import { isIntegerUom } from './uom.js';
import { BusinessRuleError } from '../core/errors.js';
// Owner, 2-Dec-2026: every ERP stock movement also reaches the inventory workbooks (migration 080).
import { enqueueSheetMovement } from './inventory-sheet-outbox.js';
import { syncItemRackStock } from '../modules/rack/sync.js';

export interface MlnAllocationInput {
  mlnNo: string;
  qty: string | number;
}

export interface ResolvedMlnAllocation {
  mlnNo: string;
  qty: string;
  batchNo: string;
  location: string;
  grnNo: string;
}

export interface EligibleMln {
  mlnId: number;
  mlnNo: string;
  grnId: number;
  grnNo: string;
  grnDate: string | null;
  inwardAt: string;
  batchNo: string;
  location: string;
  originalQty: string;
  alreadyIssuedQty: string;
  availableQty: string;
  qcStatus: string;
}

export async function ensureMlnIssueColumns(_tx?: Queryable): Promise<void> {
  // Columns are created via migration 040_mln_issue_allocations.sql
}

export async function getEligibleMlnsForItem(
  tx: Queryable,
  itemId: number,
  filterLocation?: string,
): Promise<EligibleMln[]> {
  const rows = await txQuery<{
    mln_id: number;
    mln_no: string;
    grn_id: number;
    grn_no: string;
    grn_date: string | null;
    inward_at: string;
    batch_no: string;
    location: string;
    original_qty: string;
    qc_status: string | null;
    already_issued_qty: string;
    available_qty: string;
  }>(
    tx,
    `SELECT
       m.id AS mln_id,
       m.mln_no,
       m.grn_id,
       gh.grn_no,
       gh.grn_date::text AS grn_date,
       m.issued_at::text AS inward_at,
       COALESCE(m.batch_no, gl.batch_no, '') AS batch_no,
       COALESCE(m.location, gl.receipt_location, '') AS location,
       m.qty::text AS original_qty,
       COALESCE(gh.qc_status, 'QC_PASSED') AS qc_status,
       COALESCE(outward.issued_qty, 0)::text AS already_issued_qty,
       (m.qty - COALESCE(outward.issued_qty, 0))::text AS available_qty
     FROM grn_line_mlns m
     -- the lot of a line removed from its GRN (migration 147) holds 0 and is never offered for issue
     JOIN grn_lines gl ON gl.id = m.grn_line_id AND gl.voided_at IS NULL
     JOIN grn_headers gh ON gh.id = m.grn_id
     LEFT JOIN (
       SELECT mln_no, SUM(outward_qty - inward_qty) AS issued_qty
         FROM stock_ledger
        WHERE item_id = $1 AND mln_no IS NOT NULL AND mln_no <> ''
          AND txn_type NOT IN ('GRN_INWARD', 'GRN_REVERSAL')
        GROUP BY mln_no
     ) outward ON outward.mln_no = m.mln_no
     LEFT JOIN LATERAL (
       SELECT q.status FROM qc_inspections q WHERE q.grn_line_id = gl.id ORDER BY q.id DESC LIMIT 1
     ) qi ON TRUE
     WHERE m.item_id = $1
       AND gh.status = 'POSTED'
       AND (COALESCE(gl.qc_required, FALSE) = FALSE OR qi.status IN ('QC_PASSED', 'ACCEPTED_WITH_DEVIATION'))
       AND (m.qty - COALESCE(outward.issued_qty, 0)) > 0
     ORDER BY COALESCE(gh.grn_date, m.issued_at::date) ASC, m.issued_at ASC, m.id ASC`,
    [itemId],
  );

  let filtered = rows;
  if (filterLocation && filterLocation.trim()) {
    const locLower = filterLocation.trim().toLowerCase();
    filtered = rows.filter((r) => r.location.toLowerCase() === locLower);
  }

  return filtered.map((r) => ({
    mlnId: Number(r.mln_id),
    mlnNo: r.mln_no,
    grnId: Number(r.grn_id),
    grnNo: r.grn_no,
    grnDate: r.grn_date ? r.grn_date.slice(0, 10) : null,
    inwardAt: r.inward_at,
    batchNo: r.batch_no,
    location: r.location,
    originalQty: toQty(r.original_qty),
    alreadyIssuedQty: toQty(r.already_issued_qty),
    availableQty: toQty(r.available_qty),
    qcStatus: r.qc_status ?? 'QC_PASSED',
  }));
}

export function allocateFifo(
  mlns: EligibleMln[],
  requestedQty: ReturnType<typeof dec>,
): { allocations: ResolvedMlnAllocation[]; unallocatedQty: ReturnType<typeof dec> } {
  let remaining = requestedQty;
  const allocations: ResolvedMlnAllocation[] = [];

  for (const m of mlns) {
    if (remaining.lessThanOrEqualTo(0)) break;
    const avail = dec(m.availableQty);
    if (avail.lessThanOrEqualTo(0)) continue;

    const toTake = avail.lessThanOrEqualTo(remaining) ? avail : remaining;
    allocations.push({
      mlnNo: m.mlnNo,
      qty: toQty(toTake),
      batchNo: m.batchNo,
      location: m.location,
      grnNo: m.grnNo,
    });
    remaining = remaining.minus(toTake);
  }

  return { allocations, unallocatedQty: remaining };
}

/**
 * Refuses a manual allocation that names one MLN more than once. Each entry is checked
 * against the MLN's balance before this issue, so two entries of 3 from an MLN holding
 * 4 both passed and the MLN was over-drawn.
 */
function assertEachMlnOnce(allocations: MlnAllocationInput[]): void {
  const seen = new Set<string>();
  for (const a of allocations) {
    const key = String(a.mlnNo).trim().toUpperCase();
    if (seen.has(key)) {
      throw BusinessRuleError(
        `MLN ${a.mlnNo} is listed more than once. List each MLN once, with the full quantity to take from it.`,
      );
    }
    seen.add(key);
  }
}

const MLN_PREFIX = 'P';
const MLN_PAD = 12;

/** Reserves and returns the next MLN. MUST be called inside a transaction. */
export async function nextMln(tx: Queryable): Promise<string> {
  const row = await txQueryOne<{ n: string }>(tx, "SELECT nextval('mln_number_seq') AS n");
  return `${MLN_PREFIX}${String(row?.n ?? '0').padStart(MLN_PAD, '0')}`;
}

/**
 * True while Requisitions have a NET quantity of this item issued out of the
 * pooled balance: their REQUISITION_ISSUE ledger rows minus the
 * REQUISITION_REVERSAL rows that took issues back (real, already-existing
 * `stock_ledger` rows — not an invented relationship). Stock is pooled per
 * item, not lot-tracked to a specific GRN (Part 12/14:
 * `requisition_issue_lines` carries no GRN-specific identifier), so this is
 * genuinely the finest-grained signal available that "this item's stock has
 * been consumed downstream" — used by GRN's edit-lock and cancel guard
 * (grn/routes.ts) to protect exactly the fields that would corrupt a
 * Requisition that relies on the pooled balance, without inventing a fake
 * per-GRN foreign key to Requisition.
 *
 * Net, not "any issue row ever written": counting rows kept GRN-20261014-0001
 * (production test chain) uncancellable forever, even once the issue that
 * consumed it was reversed.
 */
export async function hasRequisitionConsumption(tx: Queryable, itemId: number): Promise<boolean> {
  const row = await txQueryOne<{ net: string }>(
    tx,
    `SELECT COALESCE(SUM(outward_qty - inward_qty), 0) AS net FROM stock_ledger
      WHERE item_id = $1 AND txn_type IN ('REQUISITION_ISSUE', 'REQUISITION_REVERSAL')`,
    [itemId],
  );
  return dec(row?.net ?? '0').greaterThan(0);
}

/**
 * Applies a signed correction to a previously-posted GRN line's usable
 * quantity (a receiving mistake caught after posting) — the delta counterpart
 * to `inwardGrnLine`/`reverseGrnLine`. The line's own `grn_line_mlns` row is
 * updated in place (the lot NUMBER is immutable and never reissued — only its
 * recorded quantity is corrected to match reality) and the ledger gains one
 * more row (an extra GRN_INWARD for a positive correction, a GRN_REVERSAL for
 * a negative one) rather than rewriting history. Refuses to move the item
 * balance negative, exactly like every other stock movement.
 */
export async function adjustGrnLineStock(
  tx: Queryable,
  line: GrnLineForStock,
  deltaQty: string,
  ctx: { grnId: number; grnNo: string; grnDate: string; supplierId: number | null; userId: number | null },
): Promise<{ newBalance: string }> {
  const delta = dec(deltaQty);
  if (delta.isZero()) {
    const current = await txQueryOne<{ live_stock_qty: string }>(tx, 'SELECT live_stock_qty FROM items WHERE id = $1', [line.item_id]);
    return { newBalance: toQty(current?.live_stock_qty ?? '0') };
  }

  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string }>(
    tx, 'SELECT id, item_code, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while correcting stock inward.`);

  const newBalance = dec(item.live_stock_qty).plus(delta);
  if (newBalance.isNegative()) {
    throw BusinessRuleError(
      `Reducing this line's quantity would take ${item.item_code}'s stock below zero (current balance: ${toQty(item.live_stock_qty)}).`,
      { itemCode: item.item_code, currentBalance: toQty(item.live_stock_qty) },
    );
  }
  const finalBalance = toQty(newBalance);
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, finalBalance]);

  const mlnRow = await txQueryOne<{ mln_no: string }>(tx, 'SELECT mln_no FROM grn_line_mlns WHERE grn_line_id = $1', [line.id]);
  await tx.query('UPDATE grn_line_mlns SET qty = qty + $2 WHERE grn_line_id = $1', [line.id, toQty(delta)]);

  const isInward = delta.isPositive();
  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id,
        supplier_id, inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
     VALUES ($1,$2,'GRN',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      line.item_id, isInward ? 'GRN_INWARD' : 'GRN_REVERSAL', ctx.grnId, ctx.grnNo, line.id, mlnRow?.mln_no ?? '',
      line.po_line_id, ctx.supplierId,
      isInward ? toQty(delta) : 0, isInward ? 0 : toQty(delta.abs()),
      finalBalance, line.uom_id, line.receipt_location, line.batch_no, ctx.grnDate, ctx.userId,
    ],
  );
  await enqueueSheetMovement(tx, {
    type: 'GRN_CORRECTION', itemId: line.item_id, signedQty: toQty(delta), docType: 'GRN', docId: ctx.grnId,
    docNo: ctx.grnNo, lineRef: line.id, docDate: ctx.grnDate, userId: ctx.userId,
    details: { findings: `ERP GRN correction ${ctx.grnNo}` },
  });

  return { newBalance: finalBalance };
}

export interface GrnLineForStock {
  id: number; // grn_lines.id
  item_id: number;
  po_line_id: number | null;
  grn_qty: string;
  accepted_qty: string | null;
  uom_id: number | null;
  batch_no: string;
  receipt_location: string;
}

/** The quantity that actually becomes usable stock — rejected/damaged never counts (Part 15). */
export function usableQtyOf(line: { grn_qty: string; accepted_qty: string | null }): string {
  return line.accepted_qty == null || line.accepted_qty === '' ? line.grn_qty : line.accepted_qty;
}

/**
 * Posts one GRN line's stock inward: locks the item row, adds the usable
 * quantity, appends a stock_ledger row, and issues its MLN. Called once per
 * line when a GRN is posted — never for a draft (Part 2/6: "posting is what
 * assigns/finalises the MLN and moves stock").
 */
export async function inwardGrnLine(
  tx: Queryable,
  line: GrnLineForStock,
  ctx: { grnId: number; grnNo: string; grnDate: string; supplierId: number | null; srNo: number; userId: number | null },
): Promise<{ mlnNo: string; newBalance: string }> {
  const item = await txQueryOne<{ id: number; live_stock_qty: string }>(
    tx, 'SELECT id, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while posting stock inward.`);

  const usable = usableQtyOf(line);
  const newBalance = toQty(dec(item.live_stock_qty).plus(dec(usable)));

  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  const mlnNo = await nextMln(tx);
  await tx.query(
    `INSERT INTO grn_line_mlns (mln_no, grn_line_id, grn_id, item_id, sr_no, qty, uom_id, batch_no, location, issued_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [mlnNo, line.id, ctx.grnId, line.item_id, ctx.srNo, toQty(usable), line.uom_id, line.batch_no, line.receipt_location, ctx.userId],
  );

  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id,
        supplier_id, inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
     VALUES ($1,'GRN_INWARD','GRN',$2,$3,$4,$5,$6,$7,$8,0,$9,$10,$11,$12,$13,$14)`,
    [
      line.item_id, ctx.grnId, ctx.grnNo, line.id, mlnNo, line.po_line_id,
      ctx.supplierId, toQty(usable), newBalance, line.uom_id, line.receipt_location, line.batch_no,
      ctx.grnDate, ctx.userId,
    ],
  );
  await enqueueSheetMovement(tx, {
    type: 'GRN_RECEIPT', itemId: line.item_id, signedQty: toQty(usable), docType: 'GRN', docId: ctx.grnId,
    docNo: ctx.grnNo, lineRef: line.id, docDate: ctx.grnDate, userId: ctx.userId,
    details: { lineNo: ctx.srNo, issueType: 'ERP GRN Receipt' },
  });
  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: toQty(usable),
    referenceType: 'GRN',
    referenceId: ctx.grnId,
    referenceNo: ctx.grnNo,
    userId: ctx.userId,
    notes: `GRN inward ${ctx.grnNo}`,
  });

  return { mlnNo, newBalance };
}

/**
 * What each line of a GRN actually put into stock: the net of its GRN ledger
 * entries (the inward at posting or at QC release, plus any later correction).
 * Not `usableQtyOf`: a line held for quality inspection put in nothing until QC
 * passed it, and then only what QC accepted, so its received quantity says
 * nothing about stock (A7 F04). Lines that put nothing in are absent.
 */
export async function stockReceivedByGrnLine(tx: Queryable, grnId: number): Promise<Map<number, string>> {
  const rows = await txQuery<{ grn_line_id: number; qty: string }>(
    tx,
    `SELECT grn_line_id, SUM(inward_qty - outward_qty) AS qty
       FROM stock_ledger
      WHERE reference_type = 'GRN' AND reference_id = $1 AND grn_line_id IS NOT NULL
      GROUP BY grn_line_id
     HAVING SUM(inward_qty - outward_qty) > 0`,
    [grnId],
  );
  return new Map(rows.map((r) => [Number(r.grn_line_id), toQty(r.qty)]));
}

/**
 * Refuses a GRN cancel, before anything is written, when an item no longer has
 * the stock the cancel would take back out. The received stock can have left
 * through a direct issue, a count adjustment or an inventory-sheet sync, none of
 * which the requisition guard sees; the cancel then used to fail half-way on
 * chk_items_live_stock_nonneg with a bare data-rule error (A7 F04). Lines of
 * the same item are added up, and the item rows stay locked for the reversal.
 */
export async function assertGrnCancelCovered(
  tx: Queryable,
  grnNo: string,
  lines: { item_id: number; qty: string }[],
): Promise<void> {
  const needed = new Map<number, ReturnType<typeof dec>>();
  for (const l of lines) needed.set(Number(l.item_id), (needed.get(Number(l.item_id)) ?? dec(0)).plus(dec(l.qty)));
  if (needed.size === 0) return;

  const items = await txQuery<{ id: number; item_code: string; live_stock_qty: string }>(
    tx,
    'SELECT id, item_code, live_stock_qty FROM items WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE',
    [[...needed.keys()]],
  );
  const short = items
    .map((i) => ({ itemCode: i.item_code, inStock: dec(i.live_stock_qty), takesOut: needed.get(Number(i.id))! }))
    .filter((i) => i.inStock.lessThan(i.takesOut));
  if (short.length === 0) return;

  const first = short[0]!;
  throw BusinessRuleError(
    `${grnNo} cannot be cancelled: it would take ${toQty(first.takesOut)} of ${first.itemCode} back out of stock, ` +
    `but only ${toQty(first.inStock)} is in stock now, so the stock would go below zero. ` +
    `Part of this receipt has already left the store (an issue, an adjustment or a stock sync). ` +
    `Bring that stock back first, or correct the GRN's details instead of cancelling it.` +
    (short.length > 1 ? ` ${short.length - 1} more item(s) on this GRN are short as well.` : ''),
    {
      items: short.map((s) => ({
        itemCode: s.itemCode, inStock: toQty(s.inStock), cancelTakesOut: toQty(s.takesOut),
        shortBy: toQty(s.takesOut.minus(s.inStock)),
      })),
    },
  );
}

/**
 * Reverses a previously-posted GRN line's stock inward on cancellation
 * (Part 8) — takes out exactly `qty`, what the line put in
 * (`stockReceivedByGrnLine`), so a cancel-right-after-post always returns the
 * item to its pre-receipt balance.
 * The MLN itself is NEVER deleted (Part 2: immutable once issued) — its
 * "still active" status is answered by joining to grn_headers.status, not by
 * any column on grn_line_mlns.
 */
export async function reverseGrnLine(
  tx: Queryable,
  line: GrnLineForStock,
  qty: string,
  ctx: { grnId: number; grnNo: string; grnDate: string; supplierId: number | null; userId: number | null },
): Promise<{ newBalance: string }> {
  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string }>(
    tx, 'SELECT id, item_code, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while reversing stock inward.`);

  const usable = toQty(qty);
  const after = dec(item.live_stock_qty).minus(dec(usable));
  // assertGrnCancelCovered has refused this already; kept so no caller can trip
  // chk_items_live_stock_nonneg as a bare data-rule error.
  if (after.isNegative()) {
    throw BusinessRuleError(
      `Cancelling ${ctx.grnNo} would take ${item.item_code}'s stock below zero ` +
      `(stock now ${toQty(item.live_stock_qty)}, this receipt ${toQty(usable)}).`,
      { itemCode: item.item_code, currentStock: toQty(item.live_stock_qty), receiptQty: toQty(usable) },
    );
  }
  const newBalance = toQty(after);

  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  const mlnRow = await txQueryOne<{ mln_no: string }>(
    tx, 'SELECT mln_no FROM grn_line_mlns WHERE grn_line_id = $1', [line.id],
  );

  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id,
        supplier_id, inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
     VALUES ($1,'GRN_REVERSAL','GRN',$2,$3,$4,$5,$6,$7,0,$8,$9,$10,$11,$12,$13,$14)`,
    [
      line.item_id, ctx.grnId, ctx.grnNo, line.id, mlnRow?.mln_no ?? '', line.po_line_id,
      ctx.supplierId, toQty(usable), newBalance, line.uom_id, line.receipt_location, line.batch_no,
      ctx.grnDate, ctx.userId,
    ],
  );
  await enqueueSheetMovement(tx, {
    type: 'GRN_REVERSAL', itemId: line.item_id, signedQty: `-${usable}`, docType: 'GRN', docId: ctx.grnId,
    docNo: ctx.grnNo, lineRef: line.id, docDate: ctx.grnDate, userId: ctx.userId,
    details: { findings: `ERP GRN cancelled ${ctx.grnNo}` },
  });
  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: `-${toQty(usable)}`,
    referenceType: 'GRN_REVERSAL',
    referenceId: ctx.grnId,
    referenceNo: ctx.grnNo,
    userId: ctx.userId,
    notes: `GRN cancelled ${ctx.grnNo}`,
  });

  return { newBalance };
}

/**
 * Deducts one requisition issue line's quantity from live stock — the
 * OUTWARD counterpart to `inwardGrnLine`. Called once per issue line inside
 * the SAME transaction that creates its `requisition_issue_lines` row
 * (requisition/routes.ts), so a stock deduction and its issue record always
 * commit or roll back together (Rule 28).
 *
 * The item row is locked and re-read INSIDE this function, and the ONLY
 * ceiling checked is current available stock — NEVER the requisition's
 * requested quantity (Rules 1/7/8/9/23/24/26: over-issue against the
 * request is a deliberately supported business rule; only running out of
 * physical stock is refused). This is also what makes concurrent store
 * issues against the same item safe: two transactions racing to lock the
 * same item row serialise on that lock, so the second one always
 * re-validates against the balance the first one actually left behind —
 * final stock can never go negative.
 */
export async function issueRequisitionLine(
  tx: Queryable,
  line: { item_id: number; uom_id: number | null },
  issueQty: string,
  ctx: {
    requisitionId: number; requisitionNo: string; issueId: number; issueSlipNo: string;
    issueDate: string; requisitionLineId: number; userId: number | null;
    mlnAllocations?: MlnAllocationInput[];
  },
): Promise<{ newBalance: string; resolvedAllocations?: ResolvedMlnAllocation[] }> {
  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string; uom_code: string | null }>(
    tx,
    `SELECT i.id, i.item_code, i.live_stock_qty, u.code AS uom_code
       FROM items i LEFT JOIN lookups u ON u.id = i.uom_id
      WHERE i.id = $1 FOR UPDATE OF i`,
    [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while issuing stock.`);

  const issueD = dec(issueQty);
  const available = dec(item.live_stock_qty);
  if (issueD.greaterThan(available)) {
    throw BusinessRuleError(
      `Insufficient stock for ${item.item_code}. Available: ${toQty(available)}, requested issue: ${toQty(issueD)}.`,
      { itemCode: item.item_code, availableQty: toQty(available), issueQty: toQty(issueD) },
    );
  }

  // Integer UOM validation
  if (isIntegerUom(item.uom_code) && !dec(issueQty).isInteger()) {
    throw BusinessRuleError(
      `${item.item_code} is counted in ${item.uom_code ?? 'units'} — whole numbers only (got ${issueQty}).`,
    );
  }

  const newBalance = toQty(available.minus(issueD));
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  // Resolve MLN allocations
  let resolvedAllocations: ResolvedMlnAllocation[] | undefined;

  if (ctx.mlnAllocations && ctx.mlnAllocations.length > 0) {
    // Manual MLN allocation — validate and use as given
    assertEachMlnOnce(ctx.mlnAllocations);
    const eligible = await getEligibleMlnsForItem(tx, line.item_id);
    const mlnMap = new Map(eligible.map((m) => [m.mlnNo, m]));
    let allocSum = dec(0);

    for (const a of ctx.mlnAllocations) {
      const m = mlnMap.get(a.mlnNo);
      if (!m) throw BusinessRuleError(`MLN ${a.mlnNo} is not eligible for item ${item.item_code} (not found, QC pending, or no stock).`);
      const aQty = dec(toQty(a.qty)); // compared and stored as the 4-decimal value (lines F8)
      if (aQty.lessThanOrEqualTo(0)) throw BusinessRuleError(`MLN ${a.mlnNo}: allocation quantity must be positive.`);
      if (aQty.greaterThan(dec(m.availableQty))) {
        throw BusinessRuleError(`MLN ${a.mlnNo}: allocation ${toQty(aQty)} exceeds available ${m.availableQty}.`);
      }
      if (isIntegerUom(item.uom_code) && !aQty.isInteger()) {
        throw BusinessRuleError(`MLN ${a.mlnNo}: ${item.uom_code} requires whole numbers (got ${toQty(aQty)}).`);
      }
      allocSum = allocSum.plus(aQty);
    }

    if (!allocSum.eq(dec(toQty(issueD)))) {
      throw BusinessRuleError(
        `MLN allocations total ${toQty(allocSum)} but issue quantity is ${toQty(issueD)}. They must match.`,
      );
    }

    resolvedAllocations = [];
    for (const a of ctx.mlnAllocations) {
      const m = mlnMap.get(a.mlnNo)!;
      const aQty = toQty(a.qty);
      resolvedAllocations.push({ mlnNo: m.mlnNo, qty: aQty, batchNo: m.batchNo, location: m.location, grnNo: m.grnNo });

      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no, mln_no,
            inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
         VALUES ($1,'REQUISITION_ISSUE','REQUISITION',$2,$3,$4,0,$5,$6,$7,$8,$9,$10,$11)`,
        [line.item_id, ctx.requisitionId, ctx.issueSlipNo, m.mlnNo, aQty, newBalance,
         line.uom_id, m.location, m.batchNo, ctx.issueDate, ctx.userId],
      );
    }
  } else {
    // Auto-FIFO allocation (or no MLNs available — still issue from pooled stock)
    const eligible = await getEligibleMlnsForItem(tx, line.item_id);
    if (eligible.length > 0) {
      const { allocations, unallocatedQty } = allocateFifo(eligible, issueD);
      resolvedAllocations = allocations;

      for (const a of allocations) {
        await tx.query(
          `INSERT INTO stock_ledger
             (item_id, txn_type, reference_type, reference_id, reference_no, mln_no,
              inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
           VALUES ($1,'REQUISITION_ISSUE','REQUISITION',$2,$3,$4,0,$5,$6,$7,$8,$9,$10,$11)`,
          [line.item_id, ctx.requisitionId, ctx.issueSlipNo, a.mlnNo, a.qty, newBalance,
           line.uom_id, a.location, a.batchNo, ctx.issueDate, ctx.userId],
        );
      }

      // Remaining qty not covered by MLNs (stock from inventory sync, adjustments, etc.)
      if (unallocatedQty.greaterThan(0)) {
        await tx.query(
          `INSERT INTO stock_ledger
             (item_id, txn_type, reference_type, reference_id, reference_no,
              inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
           VALUES ($1,'REQUISITION_ISSUE','REQUISITION',$2,$3,0,$4,$5,$6,$7,$8)`,
          [line.item_id, ctx.requisitionId, ctx.issueSlipNo, toQty(unallocatedQty), newBalance,
           line.uom_id, ctx.issueDate, ctx.userId],
        );
      }
    } else {
      // No MLNs at all — single ledger entry (legacy path)
      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no,
            inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
         VALUES ($1,'REQUISITION_ISSUE','REQUISITION',$2,$3,0,$4,$5,$6,$7,$8)`,
        [line.item_id, ctx.requisitionId, ctx.issueSlipNo, toQty(issueD), newBalance,
         line.uom_id, ctx.issueDate, ctx.userId],
      );
    }
  }
  // One sheet row per issue line, however many MLNs it was taken from.
  await enqueueSheetMovement(tx, {
    type: 'REQ_ISSUE', itemId: line.item_id, signedQty: `-${toQty(issueD)}`, docType: 'REQUISITION',
    docId: ctx.requisitionId, docNo: ctx.issueSlipNo, lineRef: ctx.requisitionLineId, docDate: ctx.issueDate,
    userId: ctx.userId, details: { issueType: 'Consumption - Issue with Requisition', reference: ctx.requisitionNo },
  });
  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: `-${toQty(issueD)}`,
    referenceType: 'REQUISITION_ISSUE',
    referenceId: ctx.requisitionId,
    referenceNo: ctx.issueSlipNo,
    userId: ctx.userId,
    notes: `Requisition issue ${ctx.issueSlipNo}`,
  });

  return { newBalance, resolvedAllocations };
}

/**
 * Reverses one previously-issued requisition-issue line (a controlled
 * correction, not a silent edit — the issue line/slip itself is never
 * deleted, exactly like a GRN reversal). Adds the quantity back to live
 * stock and records the reversal in the ledger.
 */
export async function reverseRequisitionIssueLine(
  tx: Queryable,
  line: { item_id: number; uom_id: number | null },
  issueQty: string,
  ctx: {
    requisitionId: number;
    issueSlipNo: string;
    issueDate: string;
    userId: number | null;
    mlnAllocations?: ResolvedMlnAllocation[];
    /** The requisition line the slip line issued against (finds the sheet row it reverses). */
    requisitionLineId?: number;
    reason?: string;
  },
): Promise<{ newBalance: string }> {
  const item = await txQueryOne<{ id: number; live_stock_qty: string }>(
    tx, 'SELECT id, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while reversing a stock issue.`);

  const newBalance = toQty(dec(item.live_stock_qty).plus(dec(issueQty)));
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  if (ctx.mlnAllocations && ctx.mlnAllocations.length > 0) {
    let reversedSum = dec(0);
    for (const a of ctx.mlnAllocations) {
      reversedSum = reversedSum.plus(dec(a.qty));
      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no, mln_no,
            inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
         VALUES ($1,'REQUISITION_REVERSAL','REQUISITION',$2,$3,$4,$5,0,$6,$7,$8,$9,$10,$11)`,
        [line.item_id, ctx.requisitionId, ctx.issueSlipNo, a.mlnNo,
         toQty(a.qty), newBalance, line.uom_id, a.location, a.batchNo, ctx.issueDate, ctx.userId],
      );
    }
    const remainder = dec(issueQty).minus(reversedSum);
    if (remainder.greaterThan(0)) {
      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no,
            inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
         VALUES ($1,'REQUISITION_REVERSAL','REQUISITION',$2,$3,$4,0,$5,$6,$7,$8)`,
        [line.item_id, ctx.requisitionId, ctx.issueSlipNo, toQty(remainder), newBalance, line.uom_id, ctx.issueDate, ctx.userId],
      );
    }
  } else {
    await tx.query(
      `INSERT INTO stock_ledger
         (item_id, txn_type, reference_type, reference_id, reference_no,
          inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
       VALUES ($1,'REQUISITION_REVERSAL','REQUISITION',$2,$3,$4,0,$5,$6,$7,$8)`,
      [line.item_id, ctx.requisitionId, ctx.issueSlipNo, toQty(issueQty), newBalance, line.uom_id, ctx.issueDate, ctx.userId],
    );
  }
  await enqueueSheetMovement(tx, {
    type: 'REQ_ISSUE_REVERSAL', itemId: line.item_id, signedQty: toQty(issueQty), docType: 'REQUISITION',
    docId: ctx.requisitionId, docNo: ctx.issueSlipNo, lineRef: ctx.requisitionLineId ?? null, docDate: ctx.issueDate,
    userId: ctx.userId, details: { findings: `ERP issue reversed ${ctx.issueSlipNo}`, reason: ctx.reason },
  });
  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: toQty(issueQty),
    referenceType: 'REQUISITION_REVERSAL',
    referenceId: ctx.requisitionId,
    referenceNo: ctx.issueSlipNo,
    userId: ctx.userId,
    notes: `Requisition reversal ${ctx.issueSlipNo}`,
  });

  return { newBalance };
}

/**
 * Deducts one direct store issue line's quantity from live stock.
 * Atomically locks item row with FOR UPDATE, checks available stock,
 * decrements `items.live_stock_qty`, and inserts a `DIRECT_ISSUE` entry into `stock_ledger`.
 */
export async function issueDirectStoreLine(
  tx: Queryable,
  line: { item_id: number; uom_id: number | null },
  issueQty: string,
  ctx: {
    directIssueId: number;
    issueNo: string;
    issueDate: string;
    userId: number | null;
    mlnAllocations?: MlnAllocationInput[];
    /** The line's number on the issue (its sheet row is "ERP-<issue no>/<line no>"). */
    lineNo?: number;
  },
): Promise<{ newBalance: string; resolvedAllocations?: ResolvedMlnAllocation[] }> {
  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string; uom_code: string | null }>(
    tx,
    `SELECT i.id, i.item_code, i.live_stock_qty, u.code AS uom_code
       FROM items i LEFT JOIN lookups u ON u.id = i.uom_id
      WHERE i.id = $1 FOR UPDATE OF i`,
    [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while issuing direct stock.`);

  const issueD = dec(issueQty);
  const available = dec(item.live_stock_qty);
  if (issueD.greaterThan(available)) {
    throw BusinessRuleError(
      `Insufficient stock for ${item.item_code}. Available: ${toQty(available)}, requested direct issue: ${toQty(issueD)}.`,
      { itemCode: item.item_code, availableQty: toQty(available), issueQty: toQty(issueD) },
    );
  }

  // Integer UOM validation
  if (isIntegerUom(item.uom_code) && !dec(issueQty).isInteger()) {
    throw BusinessRuleError(
      `${item.item_code} is counted in ${item.uom_code ?? 'units'} — whole numbers only (got ${issueQty}).`,
    );
  }

  const newBalance = toQty(available.minus(issueD));
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  let resolvedAllocations: ResolvedMlnAllocation[] | undefined;

  if (ctx.mlnAllocations && ctx.mlnAllocations.length > 0) {
    assertEachMlnOnce(ctx.mlnAllocations);
    const eligible = await getEligibleMlnsForItem(tx, line.item_id);
    const mlnMap = new Map(eligible.map((m) => [m.mlnNo, m]));
    let allocSum = dec(0);

    for (const a of ctx.mlnAllocations) {
      const m = mlnMap.get(a.mlnNo);
      if (!m) throw BusinessRuleError(`MLN ${a.mlnNo} is not eligible for item ${item.item_code} (not found, QC pending, or no stock).`);
      const aQty = dec(toQty(a.qty)); // compared and stored as the 4-decimal value (lines F8)
      if (aQty.lessThanOrEqualTo(0)) throw BusinessRuleError(`MLN ${a.mlnNo}: allocation quantity must be positive.`);
      if (aQty.greaterThan(dec(m.availableQty))) {
        throw BusinessRuleError(`MLN ${a.mlnNo}: allocation ${toQty(aQty)} exceeds available ${m.availableQty}.`);
      }
      if (isIntegerUom(item.uom_code) && !aQty.isInteger()) {
        throw BusinessRuleError(`MLN ${a.mlnNo}: ${item.uom_code} requires whole numbers (got ${toQty(aQty)}).`);
      }
      allocSum = allocSum.plus(aQty);
    }

    if (!allocSum.eq(dec(toQty(issueD)))) {
      throw BusinessRuleError(
        `MLN allocations total ${toQty(allocSum)} but direct issue quantity is ${toQty(issueD)}. They must match.`,
      );
    }

    resolvedAllocations = [];
    for (const a of ctx.mlnAllocations) {
      const m = mlnMap.get(a.mlnNo)!;
      const aQty = toQty(a.qty);
      resolvedAllocations.push({ mlnNo: m.mlnNo, qty: aQty, batchNo: m.batchNo, location: m.location, grnNo: m.grnNo });

      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no, mln_no,
            inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
         VALUES ($1,'DIRECT_ISSUE','DIRECT_ISSUE',$2,$3,$4,0,$5,$6,$7,$8,$9,$10,$11)`,
        [line.item_id, ctx.directIssueId, ctx.issueNo, m.mlnNo, aQty, newBalance,
         line.uom_id, m.location, m.batchNo, ctx.issueDate, ctx.userId],
      );
    }
  } else {
    const eligible = await getEligibleMlnsForItem(tx, line.item_id);
    if (eligible.length > 0) {
      const { allocations, unallocatedQty } = allocateFifo(eligible, issueD);
      resolvedAllocations = allocations;

      for (const a of allocations) {
        await tx.query(
          `INSERT INTO stock_ledger
             (item_id, txn_type, reference_type, reference_id, reference_no, mln_no,
              inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
           VALUES ($1,'DIRECT_ISSUE','DIRECT_ISSUE',$2,$3,$4,0,$5,$6,$7,$8,$9,$10,$11)`,
          [line.item_id, ctx.directIssueId, ctx.issueNo, a.mlnNo, a.qty, newBalance,
           line.uom_id, a.location, a.batchNo, ctx.issueDate, ctx.userId],
        );
      }

      if (unallocatedQty.greaterThan(0)) {
        await tx.query(
          `INSERT INTO stock_ledger
             (item_id, txn_type, reference_type, reference_id, reference_no,
              inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
           VALUES ($1,'DIRECT_ISSUE','DIRECT_ISSUE',$2,$3,0,$4,$5,$6,$7,$8)`,
          [line.item_id, ctx.directIssueId, ctx.issueNo, toQty(unallocatedQty), newBalance,
           line.uom_id, ctx.issueDate, ctx.userId],
        );
      }
    } else {
      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no,
            inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
         VALUES ($1,'DIRECT_ISSUE','DIRECT_ISSUE',$2,$3,0,$4,$5,$6,$7,$8)`,
        [line.item_id, ctx.directIssueId, ctx.issueNo, toQty(issueD), newBalance,
         line.uom_id, ctx.issueDate, ctx.userId],
      );
    }
  }
  await enqueueSheetMovement(tx, {
    type: 'DIRECT_ISSUE', itemId: line.item_id, signedQty: `-${toQty(issueD)}`, docType: 'DIRECT_ISSUE',
    docId: ctx.directIssueId, docNo: ctx.issueNo, lineRef: ctx.lineNo ?? null, docDate: ctx.issueDate,
    userId: ctx.userId, details: { issueType: 'Consumption - Issue', lineNo: ctx.lineNo },
  });
  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: `-${toQty(issueD)}`,
    referenceType: 'DIRECT_ISSUE',
    referenceId: ctx.directIssueId,
    referenceNo: ctx.issueNo,
    userId: ctx.userId,
    notes: `Direct issue ${ctx.issueNo}`,
  });

  return { newBalance, resolvedAllocations };
}

/**
 * Returns one line of a CANCELLED direct issue to stock: adds the quantity back to
 * `items.live_stock_qty` and records a `DIRECT_ISSUE_REVERSAL` ledger entry that
 * references the same issue — the original DIRECT_ISSUE entry is never edited.
 */
export async function reverseDirectStoreLine(
  tx: Queryable,
  line: { item_id: number; uom_id: number | null },
  issueQty: string,
  ctx: {
    directIssueId: number;
    issueNo: string;
    date: string;
    userId: number | null;
    mlnAllocations?: ResolvedMlnAllocation[];
    lineNo?: number;
    reason?: string;
  },
): Promise<{ newBalance: string }> {
  const item = await txQueryOne<{ id: number; live_stock_qty: string }>(
    tx, 'SELECT id, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found while cancelling a direct issue.`);
  const newBalance = toQty(dec(item.live_stock_qty).plus(dec(issueQty)));
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  if (ctx.mlnAllocations && ctx.mlnAllocations.length > 0) {
    let reversedSum = dec(0);
    for (const a of ctx.mlnAllocations) {
      reversedSum = reversedSum.plus(dec(a.qty));
      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no, mln_no,
            inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
         VALUES ($1,'DIRECT_ISSUE_REVERSAL','DIRECT_ISSUE',$2,$3,$4,$5,0,$6,$7,$8,$9,$10,$11)`,
        [line.item_id, ctx.directIssueId, ctx.issueNo, a.mlnNo,
         toQty(a.qty), newBalance, line.uom_id, a.location, a.batchNo, ctx.date, ctx.userId],
      );
    }
    const remainder = dec(issueQty).minus(reversedSum);
    if (remainder.greaterThan(0)) {
      await tx.query(
        `INSERT INTO stock_ledger
           (item_id, txn_type, reference_type, reference_id, reference_no,
            inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
         VALUES ($1,'DIRECT_ISSUE_REVERSAL','DIRECT_ISSUE',$2,$3,$4,0,$5,$6,$7,$8)`,
        [line.item_id, ctx.directIssueId, ctx.issueNo, toQty(remainder), newBalance, line.uom_id, ctx.date, ctx.userId],
      );
    }
  } else {
    await tx.query(
      `INSERT INTO stock_ledger
         (item_id, txn_type, reference_type, reference_id, reference_no,
          inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
       VALUES ($1,'DIRECT_ISSUE_REVERSAL','DIRECT_ISSUE',$2,$3,$4,0,$5,$6,$7,$8)`,
      [line.item_id, ctx.directIssueId, ctx.issueNo, toQty(dec(issueQty)), newBalance, line.uom_id, ctx.date, ctx.userId],
    );
  }
  await enqueueSheetMovement(tx, {
    type: 'DIRECT_ISSUE_REVERSAL', itemId: line.item_id, signedQty: toQty(issueQty), docType: 'DIRECT_ISSUE',
    docId: ctx.directIssueId, docNo: ctx.issueNo, lineRef: ctx.lineNo ?? null, docDate: ctx.date, userId: ctx.userId,
    details: { findings: `ERP direct issue cancelled ${ctx.issueNo}`, reason: ctx.reason },
  });
  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: toQty(issueQty),
    referenceType: 'DIRECT_ISSUE_REVERSAL',
    referenceId: ctx.directIssueId,
    referenceNo: ctx.issueNo,
    userId: ctx.userId,
    notes: `Direct issue cancelled ${ctx.issueNo}`,
  });

  return { newBalance };
}

/** `location` of a ledger-only void row: the ledger has no remarks column, and the row must say what it is. */
export const LEDGER_ONLY_VOID_LOCATION = 'Ledger-only void: stock already excluded by the sheet';

export interface LedgerOnlyReversal {
  itemId: number;
  txnType: 'GRN_REVERSAL' | 'REQUISITION_REVERSAL' | 'DIRECT_ISSUE_REVERSAL';
  referenceType: 'GRN' | 'REQUISITION' | 'DIRECT_ISSUE';
  referenceId: number;
  referenceNo: string;
  inwardQty: string;
  outwardQty: string;
  /** The running LEDGER balance after this row — not live stock, which this never touches. */
  balanceQty: string;
  uomId: number | null;
  grnLineId: number | null;
  mlnNo: string;
  poLineId: number | null;
  supplierId: number | null;
  batchNo: string;
  txnDate: string;
  userId: number | null;
}

/**
 * Appends a reversal entry WITHOUT moving `items.live_stock_qty` — only for the
 * admin void of test documents whose stock effect live stock already excludes.
 * Production 2026-10-15/16: the old inventory sync set item 1161480001 to its
 * sheet figure (3) without a ledger row, taking the test chain's +14 out of live
 * stock but not out of the ledger (17). A normal reversal would remove it a
 * second time (3 - 14 < 0). The caller proves first that ledger sum plus the
 * void equals live stock (admin/void-test-documents.ts).
 */
export async function appendLedgerOnlyReversal(tx: Queryable, r: LedgerOnlyReversal): Promise<void> {
  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id,
        supplier_id, inward_qty, outward_qty, balance_qty, uom_id, location, batch_no, txn_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      r.itemId, r.txnType, r.referenceType, r.referenceId, r.referenceNo, r.grnLineId, r.mlnNo, r.poLineId,
      r.supplierId, r.inwardQty, r.outwardQty, r.balanceQty, r.uomId, LEDGER_ONLY_VOID_LOCATION, r.batchNo,
      r.txnDate, r.userId,
    ],
  );
}

/**
 * Undoes a physical-count adjustment: moves the item's stock back by the
 * adjustment's own difference and records `STOCK_ADJUSTMENT_REVERSAL`. Refuses
 * when that would take the stock below zero (it has since been issued).
 */
export async function reverseStockAdjustment(
  tx: Queryable,
  itemRef: { item_id: number; uom_id: number | null },
  adjustmentQty: string,
  ctx: { adjustmentId: number; adjustmentNo: string; date: string; userId: number | null; reason?: string },
): Promise<{ previousBalance: string; newBalance: string }> {
  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string }>(
    tx, 'SELECT id, item_code, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [itemRef.item_id],
  );
  if (!item) throw new Error(`Item ${itemRef.item_id} not found while reversing an adjustment.`);
  const current = dec(item.live_stock_qty ?? '0');
  const delta = dec(adjustmentQty);
  const after = current.minus(delta);
  if (after.isNegative()) {
    throw BusinessRuleError(
      `Reversing ${ctx.adjustmentNo} would take ${item.item_code}'s stock below zero (stock now ${toQty(current)}, adjustment ${toQty(delta)}).`,
      { itemCode: item.item_code, currentStock: toQty(current), adjustmentQty: toQty(delta) },
    );
  }
  const newBalance = toQty(after);
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [itemRef.item_id, newBalance]);
  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no,
        inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
     VALUES ($1, 'STOCK_ADJUSTMENT_REVERSAL', 'STOCK_ADJUSTMENT', $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      itemRef.item_id, ctx.adjustmentId, ctx.adjustmentNo,
      delta.isNegative() ? toQty(delta.abs()) : 0,
      delta.isPositive() ? toQty(delta) : 0,
      newBalance, itemRef.uom_id, ctx.date, ctx.userId,
    ],
  );
  await enqueueSheetMovement(tx, {
    type: 'STOCK_ADJUSTMENT_REVERSAL', itemId: itemRef.item_id, signedQty: toQty(delta.negated()), docType: 'STOCK_ADJUSTMENT',
    docId: ctx.adjustmentId, docNo: ctx.adjustmentNo, lineRef: 1, docDate: ctx.date, userId: ctx.userId,
    details: { findings: `ERP adjustment reversed ${ctx.adjustmentNo}`, reason: ctx.reason },
  });
  return { previousBalance: toQty(current), newBalance };
}

/**
 * Applies a physical count audit adjustment to an item.
 * Calculates delta = actualStockQty - live_stock_qty.
 * Updates items.live_stock_qty to actualStockQty.
 * Records the adjustment in stock_ledger under STOCK_ADJUSTMENT.
 */
export async function adjustStockPhysicalCount(
  tx: Queryable,
  itemRef: { item_id: number; uom_id: number | null },
  actualQty: string,
  ctx: {
    adjustmentId: number;
    adjustmentNo: string;
    adjustmentDate: string;
    reason: string;
    findings?: string;
    userId: number | null;
  },
): Promise<{ previousBalance: string; newBalance: string; deltaQty: string }> {
  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string }>(
    tx, 'SELECT id, item_code, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [itemRef.item_id],
  );
  if (!item) throw new Error(`Item ${itemRef.item_id} not found while adjusting stock.`);

  const current = dec(item.live_stock_qty ?? '0');
  const actual = dec(actualQty);
  if (actual.isNegative()) {
    throw BusinessRuleError(
      `Actual stock quantity cannot be negative (specified: ${toQty(actual)}).`,
      { itemCode: item.item_code, actualQty: toQty(actual) },
    );
  }

  const delta = actual.minus(current);
  const finalBalance = toQty(actual);
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [itemRef.item_id, finalBalance]);

  const isInward = delta.isPositive();
  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no,
        inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
     VALUES ($1, 'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT', $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      itemRef.item_id,
      ctx.adjustmentId,
      ctx.adjustmentNo,
      isInward ? toQty(delta) : 0,
      isInward ? 0 : toQty(delta.abs()),
      finalBalance,
      itemRef.uom_id,
      ctx.adjustmentDate,
      ctx.userId,
    ],
  );
  await enqueueSheetMovement(tx, {
    type: 'STOCK_ADJUSTMENT', itemId: itemRef.item_id, signedQty: toQty(delta), docType: 'STOCK_ADJUSTMENT',
    docId: ctx.adjustmentId, docNo: ctx.adjustmentNo, lineRef: 1, docDate: ctx.adjustmentDate, userId: ctx.userId,
    details: {
      findings: ctx.findings ? `ERP physical count ${ctx.adjustmentNo}: ${ctx.findings}` : `ERP physical count ${ctx.adjustmentNo}`,
      reason: ctx.reason, liveBefore: Number(toQty(current)), actual: Number(finalBalance),
    },
  });

  return {
    previousBalance: toQty(current),
    newBalance: finalBalance,
    deltaQty: toQty(delta),
  };
}

/**
 * Shared atomic stock outward + reversal engine for Store operational modules
 * (NRGP Outward and Approved Loss & Destruction). Reuses the single `items.live_stock_qty`
 * row lock, `stock_ledger`, sheet outbox, and rack quantity sync.
 */
async function postControlledOutward(
  tx: Queryable,
  line: { item_id: number; uom_id: number | null; rack_id?: number | null },
  outQty: string | number,
  ctx: {
    txnType: 'NRGP_OUTWARD' | 'LOSS_DESTRUCTION';
    referenceType: 'NRGP' | 'LOSS_DESTRUCTION';
    referenceId: number;
    referenceNo: string;
    docDate: string;
    userId: number | null;
    lineNo?: number;
    reason?: string;
    sheetType: 'DIRECT_ISSUE' | 'STOCK_ADJUSTMENT';
    issueLabel: string;
  },
): Promise<{ newBalance: string }> {
  const item = await txQueryOne<{ id: number; item_code: string; live_stock_qty: string; uom_code: string | null }>(
    tx,
    `SELECT i.id, i.item_code, i.live_stock_qty, u.code AS uom_code
       FROM items i LEFT JOIN lookups u ON u.id = i.uom_id
      WHERE i.id = $1 FOR UPDATE OF i`,
    [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found.`);
  const qD = dec(outQty);
  if (qD.lessThanOrEqualTo(0)) throw BusinessRuleError('Quantity must be greater than zero.');
  const available = dec(item.live_stock_qty);
  if (qD.greaterThan(available)) {
    throw BusinessRuleError(
      `Insufficient stock for ${item.item_code}. Available: ${toQty(available)}, requested: ${toQty(qD)}.`,
      { itemCode: item.item_code, availableQty: toQty(available), requestedQty: toQty(qD) },
    );
  }
  if (isIntegerUom(item.uom_code) && !qD.isInteger()) {
    throw BusinessRuleError(`${item.item_code} is counted in ${item.uom_code ?? 'units'} — whole numbers only.`);
  }
  const newBalance = toQty(available.minus(qD));
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no,
        inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
     VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9,$10)`,
    [
      line.item_id, ctx.txnType, ctx.referenceType, ctx.referenceId, ctx.referenceNo,
      toQty(qD), newBalance, line.uom_id, ctx.docDate, ctx.userId,
    ],
  );

  await enqueueSheetMovement(tx, {
    type: ctx.sheetType,
    itemId: line.item_id,
    signedQty: `-${toQty(qD)}`,
    docType: ctx.referenceType === 'NRGP' ? 'DIRECT_ISSUE' : 'STOCK_ADJUSTMENT',
    docId: ctx.referenceId,
    docNo: ctx.referenceNo,
    lineRef: ctx.lineNo ?? null,
    docDate: ctx.docDate,
    userId: ctx.userId,
    details: { issueType: ctx.issueLabel, findings: `${ctx.issueLabel}: ${ctx.referenceNo}`, reason: ctx.reason },
  });

  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: `-${toQty(qD)}`,
    rackId: line.rack_id ?? null,
    referenceType: ctx.txnType,
    referenceId: ctx.referenceId,
    referenceNo: ctx.referenceNo,
    userId: ctx.userId,
    notes: `${ctx.issueLabel} (${ctx.referenceNo})`,
  });

  return { newBalance };
}

async function reverseControlledOutward(
  tx: Queryable,
  line: { item_id: number; uom_id: number | null; rack_id?: number | null },
  outQty: string | number,
  ctx: {
    txnType: 'NRGP_REVERSAL' | 'LOSS_DESTRUCTION_REVERSAL';
    referenceType: 'NRGP' | 'LOSS_DESTRUCTION';
    referenceId: number;
    referenceNo: string;
    docDate: string;
    userId: number | null;
    lineNo?: number;
    reason?: string;
    sheetType: 'DIRECT_ISSUE_REVERSAL' | 'STOCK_ADJUSTMENT';
    label: string;
  },
): Promise<{ newBalance: string }> {
  const item = await txQueryOne<{ id: number; live_stock_qty: string }>(
    tx, 'SELECT id, live_stock_qty FROM items WHERE id = $1 FOR UPDATE', [line.item_id],
  );
  if (!item) throw new Error(`Item ${line.item_id} not found during reversal.`);
  const qD = dec(outQty);
  const newBalance = toQty(dec(item.live_stock_qty).plus(qD));
  await tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [line.item_id, newBalance]);

  await tx.query(
    `INSERT INTO stock_ledger
       (item_id, txn_type, reference_type, reference_id, reference_no,
        inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9,$10)`,
    [
      line.item_id, ctx.txnType, ctx.referenceType, ctx.referenceId, ctx.referenceNo,
      toQty(qD), newBalance, line.uom_id, ctx.docDate, ctx.userId,
    ],
  );

  await enqueueSheetMovement(tx, {
    type: ctx.sheetType,
    itemId: line.item_id,
    signedQty: toQty(qD),
    docType: ctx.referenceType === 'NRGP' ? 'DIRECT_ISSUE' : 'STOCK_ADJUSTMENT',
    docId: ctx.referenceId,
    docNo: ctx.referenceNo,
    lineRef: ctx.lineNo ?? null,
    docDate: ctx.docDate,
    userId: ctx.userId,
    details: { findings: `${ctx.label}: ${ctx.referenceNo}`, reason: ctx.reason },
  });

  await syncItemRackStock(tx, {
    itemId: line.item_id,
    deltaQty: toQty(qD),
    rackId: line.rack_id ?? null,
    referenceType: ctx.txnType,
    referenceId: ctx.referenceId,
    referenceNo: ctx.referenceNo,
    userId: ctx.userId,
    notes: `${ctx.label} (${ctx.referenceNo})`,
  });

  return { newBalance };
}

export const outwardNrgpLine = (
  tx: Queryable,
  line: { item_id: number; uom_id: number | null; rack_id?: number | null },
  qty: string | number,
  ctx: { nrgpId: number; nrgpNo: string; nrgpDate: string; userId: number | null; lineNo?: number; reason?: string },
) => postControlledOutward(tx, line, qty, {
  txnType: 'NRGP_OUTWARD',
  referenceType: 'NRGP',
  referenceId: ctx.nrgpId,
  referenceNo: ctx.nrgpNo,
  docDate: ctx.nrgpDate,
  userId: ctx.userId,
  lineNo: ctx.lineNo,
  reason: ctx.reason,
  sheetType: 'DIRECT_ISSUE',
  issueLabel: 'Non-Returnable Gate Pass (NRGP)',
});

export const reverseNrgpLine = (
  tx: Queryable,
  line: { item_id: number; uom_id: number | null; rack_id?: number | null },
  qty: string | number,
  ctx: { nrgpId: number; nrgpNo: string; date: string; userId: number | null; lineNo?: number; reason?: string },
) => reverseControlledOutward(tx, line, qty, {
  txnType: 'NRGP_REVERSAL',
  referenceType: 'NRGP',
  referenceId: ctx.nrgpId,
  referenceNo: ctx.nrgpNo,
  docDate: ctx.date,
  userId: ctx.userId,
  lineNo: ctx.lineNo,
  reason: ctx.reason,
  sheetType: 'DIRECT_ISSUE_REVERSAL',
  label: 'NRGP Cancelled',
});

export const deductLossDestructionLine = (
  tx: Queryable,
  line: { item_id: number; uom_id: number | null; rack_id?: number | null },
  qty: string | number,
  ctx: { lossId: number; lossNo: string; entryDate: string; userId: number | null; lineNo?: number; reason?: string },
) => postControlledOutward(tx, line, qty, {
  txnType: 'LOSS_DESTRUCTION',
  referenceType: 'LOSS_DESTRUCTION',
  referenceId: ctx.lossId,
  referenceNo: ctx.lossNo,
  docDate: ctx.entryDate,
  userId: ctx.userId,
  lineNo: ctx.lineNo,
  reason: ctx.reason,
  sheetType: 'STOCK_ADJUSTMENT',
  issueLabel: 'Approved Loss & Destruction',
});

export const reverseLossDestructionLine = (
  tx: Queryable,
  line: { item_id: number; uom_id: number | null; rack_id?: number | null },
  qty: string | number,
  ctx: { lossId: number; lossNo: string; date: string; userId: number | null; lineNo?: number; reason?: string },
) => reverseControlledOutward(tx, line, qty, {
  txnType: 'LOSS_DESTRUCTION_REVERSAL',
  referenceType: 'LOSS_DESTRUCTION',
  referenceId: ctx.lossId,
  referenceNo: ctx.lossNo,
  docDate: ctx.date,
  userId: ctx.userId,
  lineNo: ctx.lineNo,
  reason: ctx.reason,
  sheetType: 'STOCK_ADJUSTMENT',
  label: 'Loss & Destruction Reversed',
});
