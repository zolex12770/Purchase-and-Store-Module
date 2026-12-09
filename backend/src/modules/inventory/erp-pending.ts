/**
 * Stock movements made in the ERP that the inventory sheets do not show yet.
 *
 * Owner rule (2026-12-01): the inventory sync never undoes an ERP movement. Setting the Purchase stock
 * back to the sheet figure took ERP issues out again: the 16:16 sync of 1-Dec undid the 12:41 issue of
 * ST0127 x100 (SHEET_SYNC +100) and the 100 could be issued a second time. The figure the sync aligns an
 * item to is therefore
 *
 *     sheet total + net ERP-origin movements not confirmed on the sheet.
 *
 * ERP-origin = what the ERP itself posted to stock_ledger: requisition issues and their reversals,
 * direct issues and their cancellations, physical-count adjustments and their reversals, and the
 * receipts / reversals / quantity corrections of GRNs created in the ERP (grn_headers.created_by set).
 * Never a sheet import (SHEET_SYNC, the business-sheet GRN import whose GRNs have no creator), a
 * ledger-only void or a STOCK_ALIGNMENT row (neither of which moved stock).
 *
 * NOT ERP-origin (review of 2-Dec): the inventory workspace's Receive/Issue dialog (INVENTORY_IN/OUT/
 * ADJUST/REVERSAL). That dialog tells the user to enter the movement in the sheet register as well, so the
 * sync follows the sheet for it, as it always did, and it is not queued for the sheet writer either.
 *
 * "Confirmed on the sheet" (inventory_sheet_outbox status CONFIRMED) — only on PROOF:
 *   · the ERP wrote the row and the sync read it back (migration 080), or the store GRN master carries the
 *     ERP GRN with its number, item and quantity (erp-rows.ts, confirmed_via GRN_NO);
 *   · the store typed the movement into a register WITH the ERP's own document number (issue slip, direct
 *     issue or adjustment number — formats no store register uses for its own rows): confirmed_via
 *     STORE_TYPED_REF, persisted with the register row it was matched to;
 *   · a person confirmed a suggested register row (confirmed_via MANUAL; inventory-writeback routes).
 * A register row that merely coincides — same item, direction and quantity, dated from the day before the
 * movement to SHEET_MATCH_WINDOW_DAYS after it, read by the sync after the movement — is NOT proof (43% of
 * November's store issues have such a twin): the ERP movement stays counted, and its outbox entry waits for a
 * person (NEEDS_DECISION / POSSIBLE_DUPLICATE, the candidate rows in verify.candidates). The sheet writer never
 * claims a waiting entry, so the row cannot be written twice while a person decides.
 *
 * Cutover: movements recorded since ERP_PENDING_SINCE count, so the first run restores the issues the
 * sync undid since the ERP became the point of entry (25-Nov), each with a ledger remark.
 */
import { txQuery, type Queryable } from '../../db/index.js';
import { LEDGER_ONLY_VOID_LOCATION } from '../../domain/stock.js';

/** The owner's cutover: ERP movements recorded from this instant on are kept by the sync. */
export const ERP_PENDING_SINCE = '2026-11-25T00:00:00+05:30';

/** Ledger entry types only the ERP writes (GRN entries count only for GRNs created in the ERP). */
export const ERP_ORIGIN_TXN_TYPES = [
  'REQUISITION_ISSUE', 'REQUISITION_REVERSAL', 'DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL',
  'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL',
] as const;

/** Outbox movement types whose document numbers are the ERP's own (GRN numbers share the store's series). */
export const ERP_NUMBERED_MOVEMENTS = [
  'REQ_ISSUE', 'REQ_ISSUE_REVERSAL', 'DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL', 'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL',
] as const;

/** How long after an ERP movement a coinciding register row is suggested to a person as its copy. */
export const SHEET_MATCH_WINDOW_DAYS = 10;

/** One ERP document's net effect on an item. */
export interface PendingErpDocument {
  /** The document: stock_ledger.reference_no (issue slip, direct issue, adjustment or GRN number). */
  ref: string;
  /** Its ledger entry types, e.g. "REQUISITION_ISSUE". */
  types: string;
  /** Signed: + adds to stock, − takes out. */
  qty: number;
}

export interface PendingErp {
  /** Σ documents' qty, never 0 (items whose ERP movements cancel out are left out). */
  net: number;
  documents: PendingErpDocument[];
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const EPS = 0.00005;

/** An item of one sync run and the workbooks that count it in its Item Master unit (alignPurchaseStock). */
export interface ItemSheetScope { itemId: number; code: string; categories: string[] }

/** A register row the store typed with the ERP's document number: the movement is on the sheet. */
export interface StoreTypedConfirmation {
  outboxId: number; itemCode: string; docNo: string; qty: number;
  sheetTxnId: number; sheetTxnNo: string; sheetRef: string | null; sheetDate: string; category: string;
}

/** A register row that only coincides with an ERP movement: listed for a person, the movement stays counted. */
export interface PossibleDuplicate {
  outboxId: number; itemCode: string; docNo: string; qty: number;
  /** Parked by this run (it was waiting to be written before): audited once, not on every run. */
  isNew: boolean;
  candidates: Array<{ txnId: number; txnNo: string; sheetRef: string | null; sheetDate: string; category: string }>;
}

/** A confirmation by a register row that the sheet no longer has: the movement is counted by the ERP again. */
export interface ReleasedConfirmation {
  outboxId: number; itemCode: string; docNo: string; qty: number; via: string; sheetTxnId: number | null;
}

/**
 * Before the pending figures are computed for a run: confirms the ERP movements the store typed WITH their
 * ERP number (persisted, confirmed_via STORE_TYPED_REF), and parks the ones a register row only coincides
 * with (NEEDS_DECISION / POSSIBLE_DUPLICATE) for a person; an entry parked earlier whose candidates are
 * gone goes back to waiting. Register rows already paired with an ERP movement, rows a person rejected
 * for an entry, and rows from a workbook that does not count the item are never used.
 */
export async function reconcileErpWithSheet(
  tx: Queryable, scopes: ItemSheetScope[], runId: string,
): Promise<{ confirmed: StoreTypedConfirmation[]; possible: PossibleDuplicate[]; released: ReleasedConfirmation[] }> {
  const out = { confirmed: [] as StoreTypedConfirmation[], possible: [] as PossibleDuplicate[], released: [] as ReleasedConfirmation[] };
  if (scopes.length === 0) return out;
  const byCode = new Map(scopes.map((s) => [s.code.toUpperCase(), s]));
  const codes = [...byCode.keys()];
  // Review of 3-Dec (p7/inv): a confirmation by a register row lasts only while that row is on the sheet. The sync
  // REVERSES a row that was deleted or whose date, item, quantity or reference changed; the sheet figure then no
  // longer holds the movement, so its entry is released (back to waiting, counted by the ERP again) and matched
  // afresh below — an edited row that still carries the ERP number confirms it again in this same run.
  out.released = (await txQuery<{ id: string; code: string; doc_no: string; qty: number; via: string; txn: string }>(
    tx,
    `UPDATE inventory_sheet_outbox o
        SET status = 'PENDING', confirmed_at = NULL, confirmed_run_id = NULL, confirmed_via = NULL, decision_code = NULL,
            next_attempt_at = now(),
            last_error = 'The register row it was confirmed by (' || COALESCE(o.verify ->> 'sheetRef', o.verify ->> 'sheetTxnNo', '?') ||
                         ') is no longer on the sheet (sync ' || $2 || '): counted by the ERP again.',
            verify = (COALESCE(o.verify, '{}'::jsonb) - 'sheetTxnId' - 'sheetTxnNo' - 'sheetRef' - 'sheetDate' - 'category' - 'runId')
                     || jsonb_build_object('releasedSheetTxnId', o.verify -> 'sheetTxnId', 'releasedVia', o.confirmed_via)
       FROM (SELECT x.id, x.confirmed_via AS via FROM inventory_sheet_outbox x
              WHERE x.status = 'CONFIRMED' AND x.confirmed_via IN ('STORE_TYPED_REF', 'MANUAL')
                AND upper(x.item_code) = ANY($1::text[])
                AND NOT EXISTS (SELECT 1 FROM inventory_transactions t
                                 WHERE t.id::text = (x.verify ->> 'sheetTxnId') AND t.status = 'POSTED')) g
      WHERE o.id = g.id
      RETURNING o.id, upper(o.item_code) AS code, o.doc_no, o.signed_qty::float8 AS qty, g.via,
                COALESCE(o.verify ->> 'releasedSheetTxnId', '') AS txn`,
    [codes, runId],
  )).map((r) => ({ outboxId: Number(r.id), itemCode: r.code, docNo: r.doc_no, qty: Number(r.qty), via: r.via, sheetTxnId: Number(r.txn) || null }));
  const entries = await txQuery<{
    id: string; code: string; movement_type: string; qty: number; doc_no: string; req_no: string | null; from_date: string; to_date: string;
    first_at: number; status: string; decision_code: string | null; rejected: number[] | null;
  }>(
    tx,
    `SELECT o.id, upper(o.item_code) AS code, o.movement_type, o.signed_qty::float8 AS qty, o.doc_no,
            CASE WHEN o.doc_type = 'REQUISITION' THEN COALESCE(o.details ->> 'reference',
              (SELECT r.details ->> 'reference' FROM inventory_sheet_outbox r WHERE r.id = o.reverses_id)) END AS req_no,
            (o.doc_date - 1)::text AS from_date, (o.doc_date + ${SHEET_MATCH_WINDOW_DAYS})::text AS to_date,
            extract(epoch FROM COALESCE(
              (SELECT MIN(l.created_at) FROM stock_ledger l WHERE l.reference_no = o.doc_no AND l.item_id = o.item_id),
              o.enqueued_at))::float8 AS first_at,
            o.status, o.decision_code,
            ARRAY(SELECT jsonb_array_elements_text(COALESCE(o.verify -> 'rejectedTxnIds', '[]'::jsonb))::bigint) AS rejected
       FROM inventory_sheet_outbox o
      WHERE upper(o.item_code) = ANY($1::text[])
        AND o.movement_type <> ALL ($2::text[])
        AND (o.status IN ('PENDING', 'FAILED') OR (o.status = 'NEEDS_DECISION' AND o.decision_code = 'POSSIBLE_DUPLICATE'))
      ORDER BY o.doc_date, o.id`,
    [codes, ['INVENTORY_MOVEMENT', 'INVENTORY_REVERSAL', 'GRN_RECEIPT', 'GRN_REVERSAL', 'GRN_CORRECTION']],
  );
  if (entries.length === 0) return out;

  const rows = await txQuery<{
    id: string; code: string; direction: string; qty: number; txn_date: string; created_at: number;
    sheet_ref: string | null; txn_no: string; category: string;
  }>(
    tx,
    `SELECT t.id, upper(t.item_code) AS code, t.direction, t.quantity::float8 AS qty, t.txn_date::text AS txn_date,
            extract(epoch FROM t.created_at)::float8 AS created_at, t.reference_doc_no AS sheet_ref, t.txn_no, t.category
       FROM inventory_transactions t
      WHERE t.origin = 'SHEET' AND t.status = 'POSTED'
        AND upper(t.item_code) = ANY($1::text[])
        AND t.created_at >= $2::timestamptz
        AND NOT EXISTS (SELECT 1 FROM inventory_sheet_outbox c
                         WHERE c.status = 'CONFIRMED' AND (c.verify ->> 'sheetTxnId') = t.id::text)`,
    [codes, ERP_PENDING_SINCE],
  );
  // Candidates by item, direction and quantity: one lookup per entry instead of a scan of every row.
  const index = new Map<string, typeof rows>();
  const key = (code: string, dir: string, q: number) => `${code}|${dir}|${round4(q).toFixed(4)}`;
  for (const r of rows) {
    const k = key(r.code, r.direction, Number(r.qty));
    const list = index.get(k) ?? [];
    list.push(r);
    index.set(k, list);
  }
  const used = new Set<string>();
  const numbered = new Set<string>(ERP_NUMBERED_MOVEMENTS);
  const confirm: Array<{ id: number; verify: Record<string, unknown> }> = [];
  const park: Array<{ id: number; reason: string; candidates: PossibleDuplicate['candidates'] }> = [];
  const release: number[] = [];

  for (const e of entries) {
    const qty = round4(Number(e.qty));
    if (Math.abs(qty) < EPS) continue;
    const scope = byCode.get(e.code);
    const rejected = new Set((e.rejected ?? []).map(String));
    const pool = (index.get(key(e.code, qty < 0 ? 'OUT' : 'IN', Math.abs(qty))) ?? []).filter((r) =>
      !used.has(String(r.id)) && !rejected.has(String(r.id)) && Number(r.created_at) > Number(e.first_at)
      && (scope?.categories.includes(r.category) ?? false));
    // Proof: the register row carries the ERP's own document number — the issue slip / direct issue / adjustment
    // number, or (an issue against a requisition) the ERP requisition number, a format no store register uses
    // for its own rows (p7/inv). Same item, direction and quantity; each register row proves one movement.
    const refs = [e.doc_no, e.req_no].filter((x): x is string => !!x && x.trim() !== '').map((x) => x.trim().toUpperCase());
    const typed = numbered.has(e.movement_type)
      ? pool.find((r) => r.sheet_ref != null && refs.includes(r.sheet_ref.trim().toUpperCase()))
      : undefined;
    if (typed) {
      used.add(String(typed.id));
      confirm.push({
        id: Number(e.id),
        verify: { sheetTxnId: Number(typed.id), sheetTxnNo: typed.txn_no, sheetRef: typed.sheet_ref, sheetDate: typed.txn_date, category: typed.category, runId },
      });
      out.confirmed.push({
        outboxId: Number(e.id), itemCode: e.code, docNo: e.doc_no, qty,
        sheetTxnId: Number(typed.id), sheetTxnNo: typed.txn_no, sheetRef: typed.sheet_ref, sheetDate: typed.txn_date, category: typed.category,
      });
      continue;
    }
    // Coincidence only: a person decides; the movement stays counted meanwhile.
    const twins = pool.filter((r) => r.txn_date >= e.from_date && r.txn_date <= e.to_date).slice(0, 5)
      .map((r) => ({ txnId: Number(r.id), txnNo: r.txn_no, sheetRef: r.sheet_ref, sheetDate: r.txn_date, category: r.category }));
    if (twins.length > 0) {
      const reason = `Possible copy in the register: ${twins.map((c) => `${c.sheetRef ?? c.txnNo} (${c.category}, ${c.sheetDate})`).join(', ')} — ` +
        `same item and quantity. Kept as an ERP movement until a person confirms or rejects it.`;
      park.push({ id: Number(e.id), reason, candidates: twins });
      out.possible.push({ outboxId: Number(e.id), itemCode: e.code, docNo: e.doc_no, qty, isNew: e.status !== 'NEEDS_DECISION', candidates: twins });
    } else if (e.status === 'NEEDS_DECISION') {
      release.push(Number(e.id));
    }
  }

  if (confirm.length > 0) {
    await tx.query(
      `UPDATE inventory_sheet_outbox o
          SET status = 'CONFIRMED', confirmed_at = now(), confirmed_run_id = $2, confirmed_via = 'STORE_TYPED_REF',
              decision_code = NULL, last_error = NULL, verify = COALESCE(o.verify, '{}'::jsonb) - 'candidates' || v.verify
         FROM jsonb_to_recordset($1::jsonb) AS v(id bigint, verify jsonb)
        WHERE o.id = v.id AND o.status IN ('PENDING', 'FAILED', 'NEEDS_DECISION')`,
      [JSON.stringify(confirm), runId],
    );
  }
  if (park.length > 0) {
    await tx.query(
      `UPDATE inventory_sheet_outbox o
          SET status = 'NEEDS_DECISION', decision_code = 'POSSIBLE_DUPLICATE', last_error = v.reason,
              verify = COALESCE(o.verify, '{}'::jsonb) || jsonb_build_object('candidates', v.candidates)
         FROM jsonb_to_recordset($1::jsonb) AS v(id bigint, reason text, candidates jsonb)
        WHERE o.id = v.id AND (o.status IN ('PENDING', 'FAILED') OR o.decision_code = 'POSSIBLE_DUPLICATE')`,
      [JSON.stringify(park)],
    );
  }
  if (release.length > 0) {
    await tx.query(
      `UPDATE inventory_sheet_outbox SET status = 'PENDING', decision_code = NULL, last_error = NULL, verify = verify - 'candidates'
        WHERE id = ANY($1::bigint[]) AND decision_code = 'POSSIBLE_DUPLICATE'`,
      [release],
    );
  }
  return out;
}

/**
 * The ERP movements per item (items.id) not confirmed on a sheet. A document whose movements cancel out
 * (an issue reversed before any sheet showed it) is left out, and so is an item whose documents do.
 * `itemIds` null: every item (the inventory screens, live-stock.ts).
 */
export async function pendingErpMovements(tx: Queryable, itemIds: number[] | null): Promise<Map<number, PendingErp>> {
  const out = new Map<number, PendingErp>();
  if (itemIds !== null && itemIds.length === 0) return out;
  const rows = await txQuery<{ item_id: string; ref: string; types: string; qty: number }>(
    tx,
    `WITH docs AS (
       SELECT l.item_id, l.reference_no AS ref, string_agg(DISTINCT l.txn_type, ', ') AS types,
              SUM(l.inward_qty - l.outward_qty) AS qty, MIN(l.id) AS first_id
         FROM stock_ledger l
        WHERE ($1::bigint[] IS NULL OR l.item_id = ANY($1::bigint[]))
          AND l.created_at >= $2::timestamptz
          AND l.location IS DISTINCT FROM $3
          AND (l.txn_type = ANY($4::text[])
               OR (l.txn_type IN ('GRN_INWARD', 'GRN_REVERSAL') AND l.reference_type = 'GRN'
                   AND EXISTS (SELECT 1 FROM grn_headers h WHERE h.id = l.reference_id AND h.created_by IS NOT NULL)))
        GROUP BY l.item_id, l.reference_no),
     on_sheet AS (
       SELECT upper(o.item_code) AS code, o.doc_no AS ref, SUM(o.signed_qty) AS qty
         FROM inventory_sheet_outbox o
        WHERE o.status = 'CONFIRMED'
        GROUP BY upper(o.item_code), o.doc_no)
     SELECT d.item_id, d.ref, d.types, (d.qty - COALESCE(s.qty, 0))::float8 AS qty
       FROM docs d
       JOIN items i ON i.id = d.item_id
       LEFT JOIN on_sheet s ON s.code = upper(i.item_code) AND s.ref = d.ref
      ORDER BY d.item_id, d.first_id`,
    [itemIds, ERP_PENDING_SINCE, LEDGER_ONLY_VOID_LOCATION, [...ERP_ORIGIN_TXN_TYPES]],
  );
  for (const r of rows) {
    const qty = round4(Number(r.qty));
    if (Math.abs(qty) < EPS) continue;
    const id = Number(r.item_id);
    const p = out.get(id) ?? { net: 0, documents: [] };
    p.documents.push({ ref: r.ref, types: r.types, qty });
    p.net = round4(p.net + qty);
    out.set(id, p);
  }
  for (const [id, p] of out) if (Math.abs(p.net) < EPS) out.delete(id);
  return out;
}

const signed = (n: number) => (n > 0 ? `+${n}` : `-${Math.abs(n)}`);

/** "ISS-20261201-0001 (REQUISITION_ISSUE) -100; …": at most five documents, then how many more. */
export function describePending(p: Pick<PendingErp, 'documents'>): string {
  const parts = p.documents.slice(0, 5).map((d) => `${d.ref} (${d.types}) ${signed(d.qty)}`);
  if (p.documents.length > 5) parts.push(`and ${p.documents.length - 5} more`);
  return parts.join('; ');
}

/**
 * The ledger remark of a sync change that kept ERP movements: the sheet figure, what was added and why,
 * the result before holding at zero, and that it was held at zero when it was negative.
 */
export function pendingRemark(sheetQty: number, p: PendingErp, wanted: number, target: number): string {
  return `Sheet ${sheetQty} ${p.net > 0 ? '+' : '-'} ${Math.abs(p.net)} kept for ERP movement(s) since 25-Nov ` +
    `not confirmed on the sheet (${describePending(p)}) = ${wanted}${target !== wanted ? ', held at zero' : ''}; ` +
    `the sync keeps ERP movements instead of undoing them.`;
}
