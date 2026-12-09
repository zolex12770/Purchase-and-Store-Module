/**
 * p7 (owner directive 2-Dec-2026, "Final Critical Fixes", priority 2): the Google Sheets are the
 * accurate source for HISTORICAL Indent / PO / GRN. Two repairs the importer (engine.ts) uses:
 *
 *  1. Number release (releaseErpNumber). The purchase team kept issuing numbers in the Purchase
 *     FMS while ERP-issued documents (mostly cancelled automated test documents of 29-Nov) held
 *     the same numbers; the importer refuses any sheet row whose number the ERP issued, so the
 *     genuine sheet document never arrived (ZI/SS/1099 -> sheet PO Z/SS/01247 showed Ordered 0).
 *     An ERP document in a TERMINAL, non-live state (indent CANCELLED/REJECTED, PO CANCELLED,
 *     GRN CANCELLED) whose lines share no item with the sheet document - or whose cancel/close
 *     reason marks it as an automated test document - gives its number up: it is renamed
 *     '<number>-VOID-<id>' (with every copy of the number that is keyed to it), an audit entry
 *     records why, and the sheet row is then imported normally. A live document, or the ERP's own
 *     document coming back through the FMS mirrors (same items), is never touched.
 *
 *  2. GRN re-link (relinkSheetGrnLines). A GRN line is linked to its PO line only when it is
 *     inserted; GRNs imported before their PO stayed unlinked for good (1,473 of 8,124 lines).
 *     The re-link pass links such lines of SHEET-OWNED GRNs whose sheet row names a PO that now
 *     exists, with the insert's own matching (resolveGrnPoLine). It never changes a linked line,
 *     an ERP GRN, or a stock-ledger row.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { auditIn, SYSTEM_ACTOR } from '../../core/audit.js';
import { recomputeIndentClosure } from '../../domain/quantities.js';
import { choosePoForGrn, fyKey, type PoCandidate } from './fy-rules.js';

export type ReleaseKind = 'INDENT' | 'PO' | 'GRN';

/** The cancel/close reason the 29-Nov reversal script wrote on every automated test document. */
export const TEST_DOCUMENT_MARKER = /automated e2e test|unauthori[sz]ed automated/i;

/** At most this many numbers are released in one sync run (beyond it the rows are refused as before). */
export const MAX_RELEASES_PER_RUN = 60;

const SPEC: Record<ReleaseKind, {
  table: string; column: string; lines: string; fk: string; terminal: string[]; reason: string; entity: string; label: string;
}> = {
  INDENT: {
    table: 'purchase_indent_headers', column: 'indent_no', lines: 'purchase_indent_lines', fk: 'indent_id',
    terminal: ['CANCELLED', 'REJECTED'], reason: "concat_ws(' | ', h.close_reason, h.rejection_reason)",
    entity: 'purchase_indent', label: 'Indent',
  },
  PO: {
    table: 'purchase_order_headers', column: 'po_no', lines: 'purchase_order_lines', fk: 'po_id',
    terminal: ['CANCELLED'], reason: "concat_ws(' | ', h.close_reason)", entity: 'purchase_order', label: 'PO',
  },
  GRN: {
    table: 'grn_headers', column: 'grn_no', lines: 'grn_lines', fk: 'grn_id',
    terminal: ['CANCELLED'], reason: "concat_ws(' | ', h.cancel_reason)", entity: 'grn', label: 'GRN',
  },
};

export type FindItem = (tx: Queryable, code: string, description: string) =>
  Promise<{ id: number; item_code: string; item_description: string } | null>;

export interface ReleaseRequest {
  kind: ReleaseKind;
  /** The number exactly as the ERP holds it. */
  erpNo: string;
  /** Every row of the sheet document (this tab) under that number. */
  sheetRows: ReadonlyArray<{ code: string; desc: string }>;
  sheet: string;
  rowNumber: number;
  /**
   * p8: the FY of the sheet document. Numbers restart every 1 April, so only the ERP document
   * of THAT FY holds the number (null/undefined: any FY, as before p8).
   */
  financialYear?: string | null;
}

export type ReleaseOutcome =
  | { released: true; id: number; oldNo: string; newNo: string; why: string }
  | { released: false; reason: 'NOT_ERP' | 'LIVE' | 'SAME_DOCUMENT' | 'NOT_FOUND' };

/** Upper-cased item codes / lower-cased descriptions of an ERP document's lines that the sheet rows share. */
async function sharedItems(
  tx: Queryable, kind: ReleaseKind, id: number, rows: ReadonlyArray<{ code: string; desc: string }>, findItem: FindItem,
): Promise<string[]> {
  const s = SPEC[kind];
  const lines = await txQuery<{ item_id: number | null; item_code: string | null; item_description: string | null }>(
    tx, `SELECT item_id, item_code, item_description FROM ${s.lines} WHERE ${s.fk} = $1`, [id],
  );
  const shared = new Set<string>();
  for (const r of rows) {
    if (!r.code && !r.desc) continue;
    const it = r.code ? await findItem(tx, r.code, r.desc || r.code) : null;
    const code = r.code.toUpperCase();
    const text = r.code.toLowerCase();
    const desc = r.desc.toLowerCase();
    for (const l of lines) {
      if ((it !== null && l.item_id !== null && Number(l.item_id) === Number(it.id))
        || (code !== '' && (l.item_code ?? '').toUpperCase() === code)
        || (text !== '' && (l.item_description ?? '').toLowerCase() === text)
        || (desc !== '' && (l.item_description ?? '').toLowerCase() === desc)) {
        shared.add(l.item_code ?? '');
      }
    }
  }
  return [...shared];
}

/**
 * Decides, and when allowed performs, the release of an ERP-issued number for a sheet document.
 * The caller enforces the per-run limit and caches the answer per document.
 */
export async function releaseErpNumber(tx: Queryable, req: ReleaseRequest, findItem: FindItem): Promise<ReleaseOutcome> {
  const s = SPEC[req.kind];
  const doc = await txQueryOne<{ id: number; no: string; status: string; created_by: number | null; reason: string | null }>(
    tx,
    `SELECT h.id, h.${s.column} AS no, h.status, h.created_by, ${s.reason} AS reason
       FROM ${s.table} h WHERE h.${s.column} = $1 AND ($2::text IS NULL OR h.financial_year = $2)
      ORDER BY h.id LIMIT 1`,
    [req.erpNo, req.financialYear ?? null],
  );
  if (!doc) return { released: false, reason: 'NOT_FOUND' };
  if (doc.created_by == null) return { released: false, reason: 'NOT_ERP' };
  if (!s.terminal.includes(doc.status)) return { released: false, reason: 'LIVE' };
  const testDoc = TEST_DOCUMENT_MARKER.test(doc.reason ?? '');
  const shared = await sharedItems(tx, req.kind, Number(doc.id), req.sheetRows, findItem);
  if (shared.length > 0 && !testDoc) return { released: false, reason: 'SAME_DOCUMENT' };

  const id = Number(doc.id);
  const oldNo = doc.no;
  const newNo = `${oldNo}-VOID-${id}`;
  // A second process may have released it meanwhile: never rename twice.
  // p8: numbers are unique per FY; the renamed document keeps its FY (its date is unchanged).
  const taken = await txQueryOne<{ id: number }>(
    tx, `SELECT id FROM ${s.table} WHERE ${s.column} = $1 AND financial_year = (SELECT financial_year FROM ${s.table} WHERE id = $2)`,
    [newNo, Number(doc.id)],
  );
  if (taken) return { released: false, reason: 'NOT_FOUND' };

  await tx.query(`UPDATE ${s.table} SET ${s.column} = $2, updated_at = now() WHERE id = $1`, [id, newNo]);
  // Every stored copy of the number that is keyed to THIS document (by its id). Copies keyed by
  // text alone are not touched: inventory_transactions.reference_doc_no rows all come from the
  // store's own inventory sheet (origin SHEET) and name the store's genuine document; the
  // document_history log is append-only (its triggers record this rename); audit_logs and the
  // sync issue log are history; inventory_sheet_outbox records what was already written.
  if (req.kind === 'INDENT') {
    await tx.query('UPDATE auto_indents SET indent_no = $2 WHERE indent_id = $1', [id, newNo]);
    await tx.query("UPDATE document_prints SET doc_no = $2 WHERE doc_type = 'INDENT' AND doc_id = $1", [id, newNo]);
  } else if (req.kind === 'PO') {
    await tx.query("UPDATE document_prints SET doc_no = $2 WHERE doc_type = 'PO' AND doc_id = $1", [id, newNo]);
    await tx.query('UPDATE store_grn_link_holds SET po_no = $2 WHERE po_id = $1', [id, newNo]);
    await tx.query('UPDATE supplier_mapping_exceptions SET document_no = $2 WHERE po_id = $1 AND document_no = $3', [id, newNo, oldNo]);
  } else {
    await tx.query("UPDATE stock_ledger SET reference_no = $2 WHERE reference_type = 'GRN' AND reference_id = $1", [id, newNo]);
    await tx.query('UPDATE qc_inspections SET grn_no = $2 WHERE grn_id = $1', [id, newNo]);
    await tx.query('UPDATE store_grn_link_holds SET grn_no = $2 WHERE grn_id = $1', [id, newNo]);
    await tx.query('UPDATE supplier_mapping_exceptions SET document_no = $2 WHERE grn_id = $1 AND document_no = $3', [id, newNo, oldNo]);
    await tx.query("UPDATE document_prints SET doc_no = $2 WHERE doc_type = 'GRN' AND doc_id = $1", [id, newNo]);
  }
  const why = testDoc
    ? `it is an automated test document (${(doc.reason ?? '').slice(0, 160)})`
    : `it is ${doc.status} and shares no item with the sheet's ${s.label} ${oldNo}`;
  await auditIn(tx, {
    actor: SYSTEM_ACTOR, action: 'UPDATE', entity: s.entity, entityId: id, entityLabel: newNo,
    before: { number: oldNo, status: doc.status },
    after: { number: newNo, status: doc.status, sheet: req.sheet, sheetRow: req.rowNumber, sharedItems: shared },
    source: 'GOOGLE_SYNC',
    message: `Released ${s.label} number ${oldNo} to the Google Sheet's document (${req.sheet} row ${req.rowNumber}): `
      + `the ERP's ${s.label} #${id} was renumbered ${newNo} because ${why}.`,
  });
  return { released: true, id, oldNo, newNo, why };
}

/* ── GRN -> PO line matching (insert and re-link share it) ─────────────────────────────────── */

/**
 * The PO line a GRN line of `qty` for item (`itemId`, `itemCode`) received against PO `poNo`.
 * Several candidates: the exact item id first, then the line whose open quantity (ordered -
 * received on non-cancelled GRNs) covers the qty most closely, then the lowest line number.
 * A cancelled PO is never a candidate.
 */
export async function resolveGrnPoLine(
  tx: Queryable, poNo: string, itemId: number | null, itemCode: string, qty: number, poId: number | null = null,
): Promise<{ id: number; po_id: number; final_rate: string } | null> {
  const rows = await txQuery<{ id: number; po_id: number; line_no: number; final_rate: string; exact: boolean; open: string }>(
    tx,
    `SELECT pol.id, pol.po_id, pol.line_no, pol.final_rate::text AS final_rate, (pol.item_id IS NOT DISTINCT FROM $2::bigint AND $2::bigint IS NOT NULL) AS exact,
            (pol.po_qty - COALESCE((SELECT SUM(gl.grn_qty) FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
                                      WHERE gl.po_line_id = pol.id AND gh.status <> 'CANCELLED'), 0))::text AS open
       FROM purchase_order_lines pol
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE upper(poh.po_no) = upper($1) AND poh.status <> 'CANCELLED'
        AND ($4::bigint IS NULL OR poh.id = $4::bigint)
        AND (pol.item_id = $2::bigint OR upper(pol.item_code) = upper($3))`,
    [poNo, itemId, itemCode, poId],
  );
  if (rows.length === 0) return null;
  const q = Number(qty);
  rows.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    const ac = Number(a.open) >= q - 0.0001;
    const bc = Number(b.open) >= q - 0.0001;
    if (ac !== bc) return ac ? -1 : 1;
    // Covering lines: the smallest surplus; non-covering: the largest open quantity.
    const d = ac ? Number(a.open) - Number(b.open) : Number(b.open) - Number(a.open);
    if (Math.abs(d) > 0.0001) return d;
    return Number(a.line_no) - Number(b.line_no);
  });
  return { id: Number(rows[0]!.id), po_id: Number(rows[0]!.po_id), final_rate: rows[0]!.final_rate };
}

/** p8: the ERP POs (not cancelled) with the number a GRN row names, each with its FY and whether it holds the item. */
export async function grnPoCandidates(
  tx: Queryable, poNo: string, itemId: number | null, itemCode: string,
): Promise<PoCandidate[]> {
  const rows = await txQuery<{ id: number; po_no: string; financial_year: string; po_date: string; holds: boolean }>(
    tx,
    `SELECT h.id, h.po_no, h.financial_year, to_char(h.po_date, 'YYYY-MM-DD') AS po_date,
            EXISTS (SELECT 1 FROM purchase_order_lines pol
                     WHERE pol.po_id = h.id AND (pol.item_id = $2::bigint OR upper(pol.item_code) = upper($3))) AS holds
       FROM purchase_order_headers h
      WHERE upper(h.po_no) = upper($1) AND h.status <> 'CANCELLED'
      ORDER BY h.id`,
    [poNo, itemId, itemCode],
  );
  return rows.map((r) => ({ id: Number(r.id), poNo: r.po_no, fy: r.financial_year, poDate: r.po_date, holdsItem: r.holds === true }));
}

export interface GrnPoRequest {
  poNo: string; itemId: number | null; itemCode: string; qty: number;
  /** The row's 'P.o Date' cell as written, and its FY (parseSheetDateOrNull; null when blank/unparseable). */
  poDateRaw: string | null; poDateFy: string | null;
  /** The GRN's date ('YYYY-MM-DD'). */
  grnDate: string | null;
}

export type GrnPoResolution =
  | { line: { id: number; po_id: number; final_rate: string } }
  | { hold: 'GRN_PO_IN_OTHER_FY' | 'SEVERAL_POS'; message: string }
  | null;

/**
 * p8 rule R2 (fy-rules.ts choosePoForGrn) then the line rule above: the PO line a GRN row's
 * receipt goes on, a hold when the number names a PO of another FY or cannot tell several FYs'
 * POs apart, or null when no PO (or no line for the item) is in the ERP.
 */
export async function resolveGrnPoLineFy(tx: Queryable, req: GrnPoRequest): Promise<GrnPoResolution> {
  const cands = await grnPoCandidates(tx, req.poNo, req.itemId, req.itemCode);
  const choice = choosePoForGrn(cands, req.poDateRaw, req.poDateFy, req.grnDate);
  if ('none' in choice) return null;
  if ('hold' in choice) return { hold: choice.hold, message: choice.message };
  const line = await resolveGrnPoLine(tx, req.poNo, req.itemId, req.itemCode, req.qty, choice.po.id);
  return line ? { line } : null;
}

export interface GrnSheetRow {
  grnNo: string; code: string; desc: string; qty: number; po: string;
  /** p8: the sheet row number, the GRN's FY (GRN Date) and the row's 'P.o Date' (raw + FY). */
  row?: number; grnFy?: string | null; poDateRaw?: string | null; poDateFy?: string | null;
}

export interface RelinkHold { row: number | null; grnNo: string; code: string; po: string; hold: 'GRN_PO_IN_OTHER_FY' | 'SEVERAL_POS'; message: string }

export interface RelinkResult { linked: number; poIds: number[]; indentIds: number[]; holds: RelinkHold[] }

const sameQty = (a: number, b: number) => Math.abs(a - b) <= 0.0001;

/**
 * Links unlinked lines of sheet-owned GRNs to the PO line their sheet row names. A sheet row is
 * paired with a line of the same GRN, item and quantity; rows already accounted for by linked
 * lines (same quantity and PO) are set aside first. A line whose candidate rows name different
 * POs is left alone (nothing is guessed).
 */
export async function relinkSheetGrnLines(tx: Queryable, rows: ReadonlyArray<GrnSheetRow>, findItem: FindItem): Promise<RelinkResult> {
  const byGrn = new Map<string, GrnSheetRow[]>();
  for (const r of rows) {
    if (!r.grnNo || !r.code || !(r.qty > 0)) continue;
    // p8: a GRN number is per FY; rows of a known FY only describe that FY's GRN.
    const k = r.grnFy === undefined ? r.grnNo.toUpperCase() : fyKey(r.grnFy, r.grnNo.toUpperCase());
    const list = byGrn.get(k) ?? [];
    list.push(r);
    byGrn.set(k, list);
  }
  const unlinked = await txQuery<{
    id: number; grn_id: number; grn_no: string; financial_year: string; grn_date: string;
    item_id: number | null; item_code: string; item_description: string; grn_qty: string;
  }>(
    tx,
    `SELECT gl.id, gl.grn_id, gh.grn_no, gh.financial_year, to_char(gh.grn_date, 'YYYY-MM-DD') AS grn_date,
            gl.item_id, gl.item_code, gl.item_description, gl.grn_qty::text AS grn_qty
       FROM grn_lines gl JOIN grn_headers gh ON gh.id = gl.grn_id
      WHERE gh.created_by IS NULL AND gh.status <> 'CANCELLED' AND gl.po_line_id IS NULL
      ORDER BY gh.id, gl.line_no, gl.id`,
  );
  const result: RelinkResult = { linked: 0, poIds: [], indentIds: [], holds: [] };
  if (unlinked.length === 0) return result;
  const grnIds = [...new Set(unlinked.map((l) => Number(l.grn_id)))];
  const unlinkedOf = new Map<number, typeof unlinked>();
  for (const l of unlinked) {
    const list = unlinkedOf.get(Number(l.grn_id)) ?? [];
    list.push(l);
    unlinkedOf.set(Number(l.grn_id), list);
  }
  // Most unlinked lines name a PO the ERP does not hold (the GRN tab lists ~345 POs that are not in
  // the PO tab): one query for the PO numbers that can match, so the pass stays short on every run.
  const livePos = new Set((await txQuery<{ po: string }>(
    tx, `SELECT DISTINCT upper(po_no) AS po FROM purchase_order_headers WHERE status <> 'CANCELLED'`,
  )).map((r) => r.po));
  const linked = await txQuery<{ grn_id: number; item_id: number | null; item_code: string; item_description: string; grn_qty: string; po_no: string }>(
    tx,
    `SELECT gl.grn_id, gl.item_id, gl.item_code, gl.item_description, gl.grn_qty::text AS grn_qty, poh.po_no
       FROM grn_lines gl
       JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE gl.grn_id = ANY($1::bigint[])`,
    [grnIds],
  );
  const itemIdOfRow = new Map<string, number | null>();
  const rowItemId = async (r: GrnSheetRow): Promise<number | null> => {
    const k = `${r.code}\u0001${r.desc}`;
    if (!itemIdOfRow.has(k)) itemIdOfRow.set(k, (await findItem(tx, r.code, r.desc || r.code))?.id ?? null);
    return itemIdOfRow.get(k) ?? null;
  };
  const rowMatchesLine = async (r: GrnSheetRow, l: { item_id: number | null; item_code: string; item_description: string }) => {
    if (r.code.toUpperCase() === (l.item_code ?? '').toUpperCase()) return true;
    const d = (l.item_description ?? '').toLowerCase();
    if (d !== '' && (d === r.code.toLowerCase() || (r.desc !== '' && d === r.desc.toLowerCase()))) return true;
    const id = await rowItemId(r);
    return id !== null && l.item_id !== null && Number(l.item_id) === Number(id);
  };

  const poIds = new Set<number>();
  for (const grnId of grnIds) {
    const lines = unlinkedOf.get(grnId)!;
    const first = lines[0]!;
    const free = [...(byGrn.get(fyKey(first.financial_year, first.grn_no.toUpperCase())) ?? byGrn.get(first.grn_no.toUpperCase()) ?? [])];
    if (free.length === 0) continue;
    // Rows the linked lines of this GRN already stand for.
    for (const l of linked.filter((x) => Number(x.grn_id) === grnId)) {
      for (let i = 0; i < free.length; i += 1) {
        const r = free[i]!;
        if (r.po.toUpperCase() === l.po_no.toUpperCase() && sameQty(r.qty, Number(l.grn_qty)) && await rowMatchesLine(r, l)) {
          free.splice(i, 1);
          break;
        }
      }
    }
    for (const l of lines) {
      const cands: number[] = [];
      for (let i = 0; i < free.length; i += 1) {
        const r = free[i]!;
        if (sameQty(r.qty, Number(l.grn_qty)) && await rowMatchesLine(r, l)) cands.push(i);
      }
      if (cands.length === 0) continue;
      const pos = new Set(cands.map((i) => free[i]!.po.toUpperCase()));
      if (pos.size !== 1) continue;
      const row = free[cands[0]!]!;
      free.splice(cands[0]!, 1);
      if (!row.po || !livePos.has(row.po.toUpperCase())) continue;
      // p8 rule R2: the PO of the FY the row's 'P.o Date' names (resolveGrnPoLineFy).
      const res = await resolveGrnPoLineFy(tx, {
        poNo: row.po, itemId: l.item_id === null ? null : Number(l.item_id), itemCode: row.code || l.item_code, qty: Number(l.grn_qty),
        poDateRaw: row.poDateRaw ?? null, poDateFy: row.poDateFy ?? null, grnDate: l.grn_date,
      });
      if (res && 'hold' in res) {
        result.holds.push({ row: row.row ?? null, grnNo: l.grn_no, code: row.code || l.item_code, po: row.po, hold: res.hold, message: res.message });
        continue;
      }
      const target = res?.line;
      if (!target) continue;
      const upd = await txQuery<{ id: number }>(
        tx, 'UPDATE grn_lines SET po_line_id = $2, updated_at = now() WHERE id = $1 AND po_line_id IS NULL RETURNING id', [l.id, target.id],
      );
      if (upd.length === 0) continue;
      await tx.query('UPDATE grn_headers SET po_id = $2, updated_at = now() WHERE id = $1 AND po_id IS NULL', [grnId, target.po_id]);
      result.linked += 1;
      poIds.add(target.po_id);
    }
  }
  result.poIds = [...poIds];
  if (result.poIds.length > 0) {
    const ind = await txQuery<{ indent_id: number }>(
      tx,
      `SELECT DISTINCT pis.indent_id FROM po_indent_sources pis JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
        WHERE pol.po_id = ANY($1::bigint[])`,
      [result.poIds],
    );
    result.indentIds = ind.map((r) => Number(r.indent_id));
    for (const id of result.indentIds) await recomputeIndentClosure(tx, id);
  }
  return result;
}
