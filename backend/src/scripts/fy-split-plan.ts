/**
 * fy-split-plan: derives the financial-year split plan from the CURRENT database and the business
 * sheet's Purchase Indent / Purchase Order / GRN tabs (saved grids). READ-ONLY.
 *
 *   npx tsx src/scripts/fy-split-plan.ts --grids <dir with Purchase_Indent.json, Purchase_Order.json, GRN.json> --out <plan.json>
 *
 * For every indent / PO number whose sheet rows fall in two financial years and whose ONE ERP header
 * (FY of its date) holds lines of both years, the plan names:
 *   - keep lines (stay on the original header) and move lines (go to a new header with the same
 *     number in the other FY), each ERP line matched one-for-one to its sheet row by item code and
 *     quantity, else item code alone, else quantity alone (ZI/RM/0240: ERP FCETP31.0 X 0.95 = sheet
 *     CCETP31095, both 150);
 *   - the new header's date (earliest sheet row of the other FY), requester (indent: the sheet's
 *     Requested By, linked to a user only when exactly one matches) and supplier (PO: the sheet's
 *     supplier name resolved to exactly ONE verified ERP supplier, else the document is ABORTED);
 *   - GRN lines to relink (rule R2: the GRN tab's "P.o Date" FY says which of the two POs a GRN row
 *     was received against) and GRN headers that move with their lines (grn_headers.po_id).
 * A document the plan cannot place with certainty is listed under `aborted` with the reason and is
 * not split; documents that depend on it (an indent whose moved line is ordered on an aborted PO)
 * are aborted with it, so no link from a later-FY indent to an earlier-FY PO can remain.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { txQuery, type Queryable } from '../db/index.js';
import { resolveSheetSupplier } from '../modules/google-sync/supplier-resolver.js';
import { resolveUserByNameOrId } from '../domain/indent-line-approval.js';
import {
  PLAN_VERSION, SPLIT_FROM_FY, SPLIT_TO_FY, cliArgs, col, fyOfDate, loadGrids, normNo, num, parseSheetDate, sameQty, up,
  type Grid, type PlanAbort, type PlanGrnLine, type PlanGrnMove, type PlanIndent, type PlanIndentLine,
  type PlanPo, type PlanPoLine, type PlanRelink, type SheetGrids, type SplitPlan,
} from './fy-split-common.js';

interface SheetRow { row: number; cells: unknown[]; date: string | null; fy: string | null }

class DocAbort extends Error {}

/** Rows of a tab grouped by normalised document number. */
function groupRows(grid: Grid, noCol: number, dateCol: number): Map<string, SheetRow[]> {
  const out = new Map<string, SheetRow[]>();
  for (let i = 1; i < grid.length; i += 1) {
    const cells = grid[i] ?? [];
    const no = String(cells[noCol] ?? '').trim();
    if (!no) continue;
    const date = parseSheetDate(cells[dateCol]);
    const k = normNo(no);
    let list = out.get(k);
    if (!list) { list = []; out.set(k, list); }
    list.push({ row: i + 1, cells, date, fy: fyOfDate(date) });
  }
  return out;
}

/**
 * One-for-one matching of ERP lines to sheet rows: item code + quantity, else item code alone
 * (unique among the free rows), else quantity alone (unique). `extra` narrows the candidates
 * (a PO row must name an indent the line is sourced from).
 */
function matchLines<L extends { id: number; item_code: string; qty: number }>(
  lines: L[], rows: SheetRow[], itemCol: number, qtyCol: number, extra: (l: L, r: SheetRow) => boolean,
): { pairs: { line: L; row: SheetRow; by: 'ITEM_QTY' | 'ITEM' | 'QTY' }[]; unmatchedLines: L[]; unmatchedRows: SheetRow[] } {
  const free = [...rows];
  const pairs: { line: L; row: SheetRow; by: 'ITEM_QTY' | 'ITEM' | 'QTY' }[] = [];
  const pending: L[] = [];
  const take = (r: SheetRow) => free.splice(free.indexOf(r), 1);
  for (const l of lines) {
    const r = free.find((x) => up(x.cells[itemCol]) === up(l.item_code) && sameQty(num(x.cells[qtyCol]), l.qty) && extra(l, x));
    if (r) { pairs.push({ line: l, row: r, by: 'ITEM_QTY' }); take(r); } else pending.push(l);
  }
  const stillPending: L[] = [];
  for (const l of pending) {
    const c = free.filter((x) => up(x.cells[itemCol]) === up(l.item_code) && extra(l, x));
    if (c.length === 1) { pairs.push({ line: l, row: c[0]!, by: 'ITEM' }); take(c[0]!); } else stillPending.push(l);
  }
  const unmatchedLines: L[] = [];
  for (const l of stillPending) {
    const c = free.filter((x) => sameQty(num(x.cells[qtyCol]), l.qty) && extra(l, x));
    if (c.length === 1) { pairs.push({ line: l, row: c[0]!, by: 'QTY' }); take(c[0]!); } else unmatchedLines.push(l);
  }
  return { pairs, unmatchedLines, unmatchedRows: free };
}

const D = (v: unknown): string => String(v ?? '').slice(0, 10);

export async function buildSplitPlan(tx: Queryable, grids: SheetGrids, database = ''): Promise<SplitPlan> {
  const plan: SplitPlan = {
    version: PLAN_VERSION,
    generatedAt: new Date().toISOString(),
    generatedFrom: { grids: grids.source, database },
    fromFy: SPLIT_FROM_FY,
    toFy: SPLIT_TO_FY,
    indents: [], pos: [], aborted: [], skipped: [], notes: [],
  };

  // Business-sheet columns (located by header text, so a moved column cannot be read silently).
  const I = {
    no: col(grids.indent, 'Purchase Indent', 'Indent No'), date: col(grids.indent, 'Purchase Indent', 'Date'),
    item: col(grids.indent, 'Purchase Indent', 'Item Code'), qty: col(grids.indent, 'Purchase Indent', 'Indent Qty'),
    reqBy: col(grids.indent, 'Purchase Indent', 'Requested By'),
  };
  const P = {
    indent: col(grids.po, 'Purchase Order', 'Indent No.', 'Indent No'), date: col(grids.po, 'Purchase Order', 'Date'),
    no: col(grids.po, 'Purchase Order', 'PO No'), item: col(grids.po, 'Purchase Order', 'Item Code'),
    qty: col(grids.po, 'Purchase Order', 'PO Qty'), supplier: col(grids.po, 'Purchase Order', 'Supplier Name'),
  };
  const G = {
    no: col(grids.grn, 'GRN', 'GRN No'), item: col(grids.grn, 'GRN', 'Item Code'),
    qty: col(grids.grn, 'GRN', 'Recieved Qty', 'Received Qty'), po: col(grids.grn, 'GRN', 'Po No'),
    poDate: col(grids.grn, 'GRN', 'P.o Date'),
  };

  const indentRows = groupRows(grids.indent, I.no, I.date);
  const poRows = groupRows(grids.po, P.no, P.date);
  const grnTab = new Map<string, { row: number; item: string; po: string; poDateFy: string | null; qty: number }[]>();
  for (let i = 1; i < grids.grn.length; i += 1) {
    const c = grids.grn[i] ?? [];
    const g = normNo(c[G.no]);
    if (!g) continue;
    let list = grnTab.get(g);
    if (!list) { list = []; grnTab.set(g, list); }
    list.push({ row: i + 1, item: up(c[G.item]), po: normNo(c[G.po]), poDateFy: fyOfDate(parseSheetDate(c[G.poDate])), qty: num(c[G.qty]) });
  }

  const twoFy = (rows: SheetRow[]) => new Set(rows.map((r) => r.fy).filter((f): f is string => !!f));

  /* ── ERP headers by normalised number ─────────────────────────────────────────────────── */
  const ih = await txQuery<{ id: string; indent_no: string; d: string; financial_year: string; status: string; created_by: string | null }>(
    tx, `SELECT id, indent_no, indent_date::text AS d, financial_year, status, created_by FROM purchase_indent_headers`);
  const ph = await txQuery<{ id: string; po_no: string; d: string; financial_year: string; status: string; created_by: string | null; supplier_id: string }>(
    tx, `SELECT id, po_no, po_date::text AS d, financial_year, status, created_by, supplier_id FROM purchase_order_headers`);
  const ihByNo = new Map<string, typeof ih>();
  for (const h of ih) { const k = normNo(h.indent_no); ihByNo.set(k, [...(ihByNo.get(k) ?? []), h]); }
  const phByNo = new Map<string, typeof ph>();
  for (const h of ph) { const k = normNo(h.po_no); phByNo.set(k, [...(phByNo.get(k) ?? []), h]); }

  const abort = (kind: 'INDENT' | 'PO', no: string, erpId: number | null, reason: string) =>
    plan.aborted.push({ kind, no, erpId, reason });

  /** The single ERP header to split, or null (skipped / aborted, recorded). */
  const headerToSplit = <H extends { id: string; financial_year: string; created_by: string | null }>(
    kind: 'INDENT' | 'PO', no: string, hs: H[] | undefined, sheetFys: Set<string>,
  ): H | null => {
    const list = hs ?? [];
    if (list.length === 0) { plan.skipped.push({ kind, no, reason: 'no ERP header with this number' }); return null; }
    const fys = new Set(list.map((h) => h.financial_year));
    if (list.length > 1) {
      if (fys.size === list.length && [...sheetFys].every((f) => fys.has(f))) {
        plan.skipped.push({ kind, no, reason: `already one ERP header per FY (${[...fys].sort().join(', ')})` });
      } else abort(kind, no, null, `${list.length} ERP headers (${list.map((h) => `${h.id}/${h.financial_year}`).join(', ')}) do not map one-to-one to the sheet FYs`);
      return null;
    }
    const h = list[0]!;
    if (sheetFys.size !== 2 || !sheetFys.has(SPLIT_FROM_FY) || !sheetFys.has(SPLIT_TO_FY)) {
      abort(kind, no, Number(h.id), `sheet rows fall in FYs ${[...sheetFys].sort().join(', ')}; this split handles ${SPLIT_FROM_FY} + ${SPLIT_TO_FY} only`);
      return null;
    }
    if (h.financial_year !== SPLIT_FROM_FY) {
      abort(kind, no, Number(h.id), `the ERP header is in FY ${h.financial_year}, expected ${SPLIT_FROM_FY}`);
      return null;
    }
    if (h.created_by != null) { abort(kind, no, Number(h.id), 'the ERP header was made in the ERP (created_by set), not imported from the sheet'); return null; }
    return h;
  };

  /* ── Indents ──────────────────────────────────────────────────────────────────────────── */
  for (const [k, rows] of indentRows) {
    const fys = twoFy(rows);
    if (fys.size < 2) continue;
    const no = String(rows[0]!.cells[I.no]).trim();
    const h = headerToSplit('INDENT', no, ihByNo.get(k), fys);
    if (!h) continue;
    try {
      if (rows.some((r) => !r.fy)) throw new DocAbort(`sheet rows ${rows.filter((r) => !r.fy).map((r) => r.row).join(', ')} have no readable date`);
      const lines = (await txQuery<{ id: string; line_no: number; item_code: string; qty: string; approval_status: string | null }>(
        tx, `SELECT id, line_no, item_code, indent_qty::text AS qty, approval_status FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no, id`, [h.id],
      )).map((l) => ({ ...l, id: Number(l.id), qty: Number(l.qty) }));
      const m = matchLines(lines, rows, I.item, I.qty, () => true);
      if (m.unmatchedLines.length) throw new DocAbort(`ERP lines ${m.unmatchedLines.map((l) => `${l.id} ${l.item_code} ${l.qty}`).join('; ')} match no sheet row`);
      if (m.unmatchedRows.length) throw new DocAbort(`sheet rows ${m.unmatchedRows.map((r) => r.row).join(', ')} have no ERP line on header ${h.id}`);
      const e: PlanIndent = {
        no: h.indent_no, erpId: Number(h.id), erpDate: D(h.d), erpFy: h.financial_year, status: h.status, keep: [], move: [],
        newHeader: { financialYear: SPLIT_TO_FY, indentDate: '', status: '', requesterName: null, requesterUserId: null, datesOnSheet: [], sheetRows: [] },
      };
      for (const p of m.pairs.sort((a, b) => a.line.line_no - b.line.line_no)) {
        const x: PlanIndentLine = {
          lineId: p.line.id, lineNo: p.line.line_no, item: p.line.item_code, qty: p.line.qty, approvalStatus: p.line.approval_status,
          sheetRow: p.row.row, sheetItem: String(p.row.cells[I.item] ?? '').trim(), sheetDate: p.row.date!, fy: p.row.fy!, matchedBy: p.by,
        };
        if (p.by !== 'ITEM_QTY') plan.notes.push(`indent ${h.indent_no} line ${x.lineId} ${x.item} ${x.qty} matched by ${p.by} to sheet row ${x.sheetRow} (${x.sheetItem} ${num(p.row.cells[I.qty])})`);
        (x.fy === SPLIT_FROM_FY ? e.keep : e.move).push(x);
      }
      if (e.move.length === 0) { plan.skipped.push({ kind: 'INDENT', no, reason: `no ERP line on header ${h.id} belongs to FY ${SPLIT_TO_FY}` }); continue; }
      if (e.keep.length === 0) throw new DocAbort(`every ERP line belongs to FY ${SPLIT_TO_FY}: the header date itself is wrong, not a merge`);
      const other = rows.filter((r) => r.fy === SPLIT_TO_FY).sort((a, b) => a.row - b.row);
      const dates = [...new Set(other.map((r) => r.date!))].sort();
      const names = [...new Set(other.map((r) => String(r.cells[I.reqBy] ?? '').trim()).filter(Boolean))];
      if (names.length > 1) plan.notes.push(`indent ${h.indent_no}: FY ${SPLIT_TO_FY} rows name ${names.length} requesters (${names.join(' / ')}); the first row's is used`);
      const requesterName = names[0] ?? null;
      const user = requesterName ? await resolveUserByNameOrId(tx, requesterName) : null;
      const pendingHod = e.move.some((x) => x.approvalStatus === 'PENDING_HOD');
      e.newHeader = {
        financialYear: SPLIT_TO_FY,
        indentDate: dates[0]!,
        status: pendingHod ? 'PENDING_APPROVAL' : (['APPROVED', 'CLOSED'].includes(h.status) ? 'APPROVED' : h.status),
        requesterName, requesterUserId: user?.id ?? null, datesOnSheet: dates, sheetRows: other.map((r) => r.row),
      };
      plan.indents.push(e);
    } catch (err) {
      if (!(err instanceof DocAbort)) throw err;
      abort('INDENT', h.indent_no, Number(h.id), err.message);
    }
  }

  /* ── POs ──────────────────────────────────────────────────────────────────────────────── */
  for (const [k, rows] of poRows) {
    const fys = twoFy(rows);
    if (fys.size < 2) continue;
    const no = String(rows[0]!.cells[P.no]).trim();
    const h = headerToSplit('PO', no, phByNo.get(k), fys);
    if (!h) continue;
    try {
      if (rows.some((r) => !r.fy)) throw new DocAbort(`sheet rows ${rows.filter((r) => !r.fy).map((r) => r.row).join(', ')} have no readable date`);
      const lines = (await txQuery<{ id: string; line_no: number; item_code: string; qty: string; rate: string }>(
        tx, `SELECT id, line_no, item_code, po_qty::text AS qty, rate::text AS rate FROM purchase_order_lines WHERE po_id = $1 ORDER BY line_no, id`, [h.id],
      )).map((l) => ({ ...l, id: Number(l.id), qty: Number(l.qty), rate: Number(l.rate) }));
      const srcRows = await txQuery<{ id: string; po_line_id: string; indent_line_id: string; indent_id: string; qty: string; indent_no: string }>(
        tx, `SELECT s.id, s.po_line_id, s.indent_line_id, s.indent_id, s.consumed_qty::text AS qty, ih.indent_no
               FROM po_indent_sources s
               JOIN purchase_indent_lines il ON il.id = s.indent_line_id
               JOIN purchase_indent_headers ih ON ih.id = il.indent_id
              WHERE s.po_line_id = ANY($1::bigint[])`, [lines.map((l) => l.id)],
      );
      const srcBy = new Map<number, typeof srcRows>();
      for (const s of srcRows) srcBy.set(Number(s.po_line_id), [...(srcBy.get(Number(s.po_line_id)) ?? []), s]);
      const indentOk = (l: { id: number }, r: SheetRow) => {
        const ss = srcBy.get(l.id) ?? [];
        return ss.length === 0 || ss.some((s) => normNo(s.indent_no) === normNo(r.cells[P.indent]));
      };
      const m = matchLines(lines, rows, P.item, P.qty, indentOk);
      if (m.unmatchedLines.length) throw new DocAbort(`ERP lines ${m.unmatchedLines.map((l) => `${l.id} ${l.item_code} ${l.qty}`).join('; ')} match no sheet row`);
      if (m.unmatchedRows.length) throw new DocAbort(`sheet rows ${m.unmatchedRows.map((r) => r.row).join(', ')} have no ERP line on header ${h.id}`);

      // GRN lines on any line of this PO, and every line of those GRNs.
      const gl = await txQuery<{ id: string; grn_id: string; po_line_id: string | null; qty: string; item_code: string; grn_no: string; grn_date: string; grn_po: string | null; supplier_id: string; created_by: string | null }>(
        tx, `SELECT gl.id, gl.grn_id, gl.po_line_id, gl.grn_qty::text AS qty, gl.item_code, g.grn_no, g.grn_date::text AS grn_date,
                    g.po_id AS grn_po, g.supplier_id, g.created_by
               FROM grn_lines gl JOIN grn_headers g ON g.id = gl.grn_id
              WHERE gl.grn_id IN (SELECT grn_id FROM grn_lines WHERE po_line_id = ANY($1::bigint[])
                                  UNION SELECT id FROM grn_headers WHERE po_id = $2)
              ORDER BY gl.grn_id, gl.line_no, gl.id`, [lines.map((l) => l.id), h.id],
      );

      const e: PlanPo = {
        no: h.po_no, erpId: Number(h.id), erpDate: D(h.d), erpFy: h.financial_year, status: h.status, supplierId: Number(h.supplier_id),
        keep: [], move: [], relinks: [], grnMoves: [], grnStays: [],
        newHeader: { financialYear: SPLIT_TO_FY, poDate: '', supplierId: 0, supplierName: '', supplierSourceValue: '', supplierMatchedBy: '', oldSupplierOnSheet: [], datesOnSheet: [], sheetRows: [] },
      };
      const sideOf = new Map<number, PlanPoLine>();
      for (const p of m.pairs.sort((a, b) => a.line.line_no - b.line.line_no)) {
        const x: PlanPoLine = {
          lineId: p.line.id, lineNo: p.line.line_no, item: p.line.item_code, qty: p.line.qty, rate: p.line.rate,
          sheetRow: p.row.row, sheetItem: String(p.row.cells[P.item] ?? '').trim(), sheetDate: p.row.date!,
          sheetIndent: String(p.row.cells[P.indent] ?? '').trim(), fy: p.row.fy!, matchedBy: p.by,
          sources: (srcBy.get(p.line.id) ?? []).map((s) => ({ srcId: Number(s.id), indentLineId: Number(s.indent_line_id), indentId: Number(s.indent_id), qty: Number(s.qty) })),
          grnLines: [],
        };
        if (p.by !== 'ITEM_QTY') plan.notes.push(`PO ${h.po_no} line ${x.lineId} ${x.item} ${x.qty} matched by ${p.by} (+indent) to sheet row ${x.sheetRow} (${x.sheetItem} ${num(p.row.cells[P.qty])})`);
        sideOf.set(x.lineId, x);
        (x.fy === SPLIT_FROM_FY ? e.keep : e.move).push(x);
      }
      if (e.move.length === 0) { plan.skipped.push({ kind: 'PO', no, reason: `no ERP line on header ${h.id} belongs to FY ${SPLIT_TO_FY}` }); continue; }
      if (e.keep.length === 0) throw new DocAbort(`every ERP line belongs to FY ${SPLIT_TO_FY}: the header date itself is wrong, not a merge`);

      // Rule R2: each GRN line's PO is the one of the GRN tab's "P.o Date" FY.
      const finalLine = new Map<number, number | null>(); // grn line -> PO line after relinks (null = not on this PO)
      for (const g of gl) {
        const gid = Number(g.id);
        const cur = g.po_line_id == null ? null : Number(g.po_line_id);
        const x = cur == null ? undefined : sideOf.get(cur);
        if (!x) { finalLine.set(gid, null); continue; }
        const tab = (grnTab.get(normNo(g.grn_no)) ?? []).filter((t) => t.po === normNo(h.po_no));
        let hits = tab.filter((t) => sameQty(t.qty, Number(g.qty)));
        if (hits.length > 1) hits = hits.filter((t) => t.item === up(g.item_code));
        if (hits.length === 0) hits = tab.filter((t) => t.item === up(g.item_code));
        const tfy = [...new Set(hits.map((t) => t.poDateFy))];
        if (tfy.length !== 1 || !tfy[0]) {
          throw new DocAbort(`GRN line ${gid} (${g.grn_no} ${g.item_code} ${Number(g.qty)}): the GRN tab ${hits.length ? `gives P.o Date FYs ${tfy.join('/')}` : 'has no row of this GRN, PO and quantity/item'}`);
        }
        const gx: PlanGrnLine = { grnLineId: gid, grnId: Number(g.grn_id), grnNo: g.grn_no, qty: Number(g.qty), item: g.item_code, poDateFy: tfy[0], grnTabRows: hits.map((t) => t.row) };
        x.grnLines.push(gx);
        if (gx.poDateFy === x.fy) { finalLine.set(gid, x.lineId); continue; }
        const target = [...e.keep, ...e.move].filter((y) => y.fy === gx.poDateFy && up(y.item) === up(g.item_code));
        if (target.length !== 1) throw new DocAbort(`GRN line ${gid} (${g.grn_no}) belongs to FY ${gx.poDateFy} by the GRN tab, but that side has ${target.length} lines of ${g.item_code}`);
        e.relinks.push({ grnLineId: gid, grnId: gx.grnId, grnNo: g.grn_no, qty: gx.qty, item: g.item_code, fromPoLine: x.lineId, toPoLine: target[0]!.lineId, toFy: gx.poDateFy });
        finalLine.set(gid, target[0]!.lineId);
      }
      // GRN headers: one that ends wholly on moved lines moves (po_id); a mixed one cannot be placed.
      const byGrn = new Map<number, typeof gl>();
      for (const g of gl) byGrn.set(Number(g.grn_id), [...(byGrn.get(Number(g.grn_id)) ?? []), g]);
      for (const [gid, gls] of byGrn) {
        const g0 = gls[0]!;
        const sides = new Set(gls.map((g) => {
          const t = finalLine.get(Number(g.id));
          return t == null ? 'other' : sideOf.get(t)!.fy;
        }));
        if (sides.size !== 1 || sides.has('other')) {
          throw new DocAbort(`GRN ${g0.grn_no} (${gid}) has lines that end on ${[...sides].join(' + ')} (lines ${gls.map((g) => `${g.id}->${g.po_line_id ?? 'none'}`).join(', ')})`);
        }
        if (Number(g0.grn_po) !== e.erpId) throw new DocAbort(`GRN ${g0.grn_no} (${gid}) has lines on ${h.po_no} but its header names PO ${g0.grn_po ?? 'none'}`);
        if (sides.has(SPLIT_TO_FY)) {
          e.grnMoves.push({ grnId: gid, grnNo: g0.grn_no, grnDate: D(g0.grn_date), supplierId: Number(g0.supplier_id), lineIds: gls.map((g) => Number(g.id)) });
          if (g0.created_by != null) plan.notes.push(`GRN ${g0.grn_no} (${gid}) moving to the FY ${SPLIT_TO_FY} ${h.po_no} was made in the ERP: its Store GRN row is re-queued for the FMS write-back`);
        } else e.grnStays.push({ grnId: gid, grnNo: g0.grn_no });
      }

      // New header: earliest FY-b date, the sheet's supplier resolved to exactly one ERP supplier.
      const other = rows.filter((r) => r.fy === SPLIT_TO_FY).sort((a, b) => a.row - b.row);
      const dates = [...new Set(other.map((r) => r.date!))].sort();
      const names = [...new Set(other.map((r) => String(r.cells[P.supplier] ?? '').replace(/\s+/g, ' ').trim()))];
      if (names.length !== 1 || !names[0]) throw new DocAbort(`FY ${SPLIT_TO_FY} sheet rows name ${names.length} suppliers (${names.map((n) => `"${n}"`).join(', ')})`);
      const raw = String(other[0]!.cells[P.supplier] ?? '');
      const res = await resolveSheetSupplier(tx, raw, { allowHolder: false });
      if (res.supplierId == null || res.problem) {
        throw new DocAbort(`supplier "${raw.trim()}" does not resolve to exactly one verified ERP supplier (${res.problem ?? 'no match'}${res.candidates.length ? `; candidates ${res.candidates.map((c) => `${c.supplierId} ${c.name}`).join(', ')}` : ''})`);
      }
      const sup = await txQuery<{ supplier_name: string }>(tx, 'SELECT supplier_name FROM suppliers WHERE id = $1', [res.supplierId]);
      for (const gm of e.grnMoves) {
        if (gm.supplierId !== res.supplierId) {
          throw new DocAbort(`GRN ${gm.grnNo} (${gm.grnId}) is on supplier ${gm.supplierId}, but the FY ${SPLIT_TO_FY} PO's sheet supplier resolves to ${res.supplierId} (${sup[0]?.supplier_name})`);
        }
      }
      e.newHeader = {
        financialYear: SPLIT_TO_FY, poDate: dates[0]!, supplierId: res.supplierId, supplierName: sup[0]?.supplier_name ?? '',
        supplierSourceValue: raw.trim(), supplierMatchedBy: String(res.matchedBy),
        oldSupplierOnSheet: [...new Set(rows.filter((r) => r.fy === SPLIT_FROM_FY).map((r) => String(r.cells[P.supplier] ?? '').trim()))],
        datesOnSheet: dates, sheetRows: other.map((r) => r.row),
      };
      plan.pos.push(e);
    } catch (err) {
      if (!(err instanceof DocAbort)) throw err;
      abort('PO', h.po_no, Number(h.id), err.message);
    }
  }

  /* ── Preconditions the design leaves to the owner (fy-design 5, step 2) ───────────────── */
  for (const e of [...plan.indents]) {
    const r = await txQuery<{ n: string }>(tx, 'SELECT count(*)::text AS n FROM auto_indents WHERE indent_id = $1', [e.erpId]);
    if (Number(r[0]!.n) > 0) dropIndent(plan, e, 'an auto indent (auto_indents) points at the original');
  }
  for (const e of [...plan.pos]) {
    const reason = await poBlocker(tx, e.erpId, e.grnMoves.map((g) => g.grnId));
    if (reason) dropPo(plan, e, reason);
  }

  /* ── Same-FY links: no indent line of a later FY may feed a PO line of an earlier FY ───── */
  await enforceLinkClosure(tx, plan);

  plan.indents.sort((a, b) => a.no.localeCompare(b.no));
  plan.pos.sort((a, b) => a.no.localeCompare(b.no));
  return plan;
}

function dropIndent(plan: SplitPlan, e: PlanIndent, reason: string): void {
  plan.indents = plan.indents.filter((x) => x !== e);
  plan.aborted.push({ kind: 'INDENT', no: e.no, erpId: e.erpId, reason });
}
function dropPo(plan: SplitPlan, e: PlanPo, reason: string): void {
  plan.pos = plan.pos.filter((x) => x !== e);
  plan.aborted.push({ kind: 'PO', no: e.no, erpId: e.erpId, reason });
}

/** What stops a PO from being split automatically (null = nothing). Also used by the apply step. */
export async function poBlocker(tx: Queryable, poId: number, grnIds: number[]): Promise<string | null> {
  const r = await txQuery<{ terms: string; revs: string; sme: string; prints: string; charges: string }>(
    tx,
    `SELECT (SELECT count(*) FROM purchase_order_terms WHERE po_id = $1)::text AS terms,
            (SELECT count(*) FROM purchase_order_terms_revisions WHERE po_id = $1)::text AS revs,
            (SELECT count(*) FROM supplier_mapping_exceptions WHERE po_id = $1 OR grn_id = ANY($2::bigint[]))::text AS sme,
            (SELECT count(*) FROM document_prints WHERE doc_type = 'PO' AND doc_id = $1)::text AS prints,
            (SELECT (COALESCE(discount_value, 0) <> 0 OR COALESCE(freight_value, 0) <> 0
                     OR COALESCE(packing_value, 0) <> 0 OR COALESCE(insurance_value, 0) <> 0)::int
               FROM purchase_order_headers WHERE id = $1)::text AS charges`,
    [poId, grnIds],
  );
  const x = r[0]!;
  const why: string[] = [];
  if (Number(x.terms) > 0 || Number(x.revs) > 0) why.push(`PO terms are recorded on the original (${x.terms} terms, ${x.revs} revisions)`);
  if (Number(x.sme) > 0) why.push(`${x.sme} supplier mapping exception(s) name the PO or a moving GRN`);
  if (Number(x.prints) > 0) why.push('the original PO has been printed (document_prints)');
  if (Number(x.charges) > 0) why.push('the original PO carries header charges (discount/freight/packing/insurance)');
  return why.length ? `${why.join('; ')} - the owner decides which PO they belong to` : null;
}

/**
 * After the plan: every po_indent_sources link that touches a planned document must join an indent
 * of the same or an earlier FY. A planned document that would leave a later-FY indent feeding an
 * earlier-FY PO line is dropped (with the documents on the other end of that link), until stable.
 */
async function enforceLinkClosure(tx: Queryable, plan: SplitPlan): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    const indentLineFy = new Map<number, string>();
    for (const e of plan.indents) { for (const x of e.keep) indentLineFy.set(x.lineId, e.erpFy); for (const x of e.move) indentLineFy.set(x.lineId, SPLIT_TO_FY); }
    const poLineFy = new Map<number, string>();
    for (const e of plan.pos) { for (const x of e.keep) poLineFy.set(x.lineId, e.erpFy); for (const x of e.move) poLineFy.set(x.lineId, SPLIT_TO_FY); }
    const indentIds = [...plan.indents.map((e) => e.erpId)];
    const poIds = [...plan.pos.map((e) => e.erpId)];
    const indentLines = [...indentLineFy.keys()];
    const poLines = [...poLineFy.keys()];
    // also every link of the aborted documents' lines (they keep FY 2025-26)
    const abortedIndentIds = plan.aborted.filter((a) => a.kind === 'INDENT' && a.erpId).map((a) => a.erpId!);
    const abortedPoIds = plan.aborted.filter((a) => a.kind === 'PO' && a.erpId).map((a) => a.erpId!);
    const links = await txQuery<{ id: string; indent_line_id: string; po_line_id: string; indent_id: string; po_id: string; ify: string; pfy: string; indent_no: string; po_no: string }>(
      tx,
      `SELECT s.id, s.indent_line_id, s.po_line_id, il.indent_id, pl.po_id, ih.financial_year AS ify, ph.financial_year AS pfy, ih.indent_no, ph.po_no
         FROM po_indent_sources s
         JOIN purchase_indent_lines il ON il.id = s.indent_line_id
         JOIN purchase_indent_headers ih ON ih.id = il.indent_id
         JOIN purchase_order_lines pl ON pl.id = s.po_line_id
         JOIN purchase_order_headers ph ON ph.id = pl.po_id
        WHERE s.indent_line_id = ANY($1::bigint[]) OR s.po_line_id = ANY($2::bigint[])
           OR il.indent_id = ANY($3::bigint[]) OR pl.po_id = ANY($4::bigint[])`,
      [indentLines, poLines, [...indentIds, ...abortedIndentIds], [...poIds, ...abortedPoIds]],
    );
    let changed = false;
    for (const l of links) {
      const ify = indentLineFy.get(Number(l.indent_line_id)) ?? l.ify;
      const pfy = poLineFy.get(Number(l.po_line_id)) ?? l.pfy;
      if (ify <= pfy) continue;
      const why = `link ${l.id} (indent ${l.indent_no} line ${l.indent_line_id}, FY ${ify} after the split -> PO ${l.po_no} line ${l.po_line_id}, FY ${pfy}) would join a later-FY indent to an earlier-FY PO`;
      const ie = plan.indents.find((e) => e.erpId === Number(l.indent_id));
      const pe = plan.pos.find((e) => e.erpId === Number(l.po_id));
      if (ie) { dropIndent(plan, ie, why); changed = true; }
      if (pe) { dropPo(plan, pe, why); changed = true; }
      if (!ie && !pe) plan.notes.push(`pre-existing: ${why}`);
    }
    if (!changed) return;
  }
  throw new Error('link closure did not converge');
}

/* ── CLI ───────────────────────────────────────────────────────────────────────────────── */

export function summarizePlan(plan: SplitPlan): string {
  const out: string[] = [];
  for (const e of plan.indents) {
    out.push(`INDENT ${e.no} id ${e.erpId} (${e.erpFy}, ${e.status}) keep [${e.keep.map((x) => `${x.lineId}:${x.item}`).join(', ')}] -> new FY ${e.newHeader.financialYear} ${e.newHeader.indentDate} ${e.newHeader.status} req "${e.newHeader.requesterName ?? ''}"${e.newHeader.requesterUserId ? ` (user ${e.newHeader.requesterUserId})` : ''} move [${e.move.map((x) => `${x.lineId}:${x.item} ${x.qty}@r${x.sheetRow}${x.approvalStatus === 'PENDING_HOD' ? ' PENDING_HOD' : ''}`).join(', ')}]`);
  }
  for (const e of plan.pos) {
    out.push(`PO ${e.no} id ${e.erpId} (${e.erpFy}, supplier ${e.supplierId}) keep [${e.keep.map((x) => `${x.lineId}:${x.item} ${x.qty}`).join(', ')}] GRNs stay [${e.grnStays.map((g) => g.grnNo).join(', ')}]`);
    out.push(`   -> new FY ${e.newHeader.financialYear} ${e.newHeader.poDate} supplier ${e.newHeader.supplierId} ${e.newHeader.supplierName} (${e.newHeader.supplierMatchedBy}) move [${e.move.map((x) => `${x.lineId}:${x.item} ${x.qty}@r${x.sheetRow} <- ${x.sheetIndent}`).join(', ')}] GRNs move [${e.grnMoves.map((g) => g.grnNo).join(', ')}] relink [${e.relinks.map((r) => `${r.grnLineId} ${r.grnNo} ${r.qty}: ${r.fromPoLine}->${r.toPoLine}`).join(', ')}]`);
  }
  for (const a of plan.aborted) out.push(`ABORTED ${a.kind} ${a.no}${a.erpId ? ` (${a.erpId})` : ''}: ${a.reason}`);
  for (const s of plan.skipped) out.push(`skipped ${s.kind} ${s.no}: ${s.reason}`);
  for (const n of plan.notes) out.push(`note: ${n}`);
  return out.join('\n');
}

async function main(): Promise<void> {
  const { values } = cliArgs(process.argv.slice(2));
  const gridsDir = values.get('grids');
  const outFile = values.get('out');
  if (!gridsDir || !outFile) {
    console.error('usage: tsx src/scripts/fy-split-plan.ts --grids <dir> --out <plan.json>');
    process.exit(2);
  }
  const { ensureStorageDirs } = await import('../config/env.js');
  const { withSnapshot, closeDatabase, databaseLabel } = await import('../db/index.js');
  ensureStorageDirs();
  const grids = loadGrids(path.resolve(gridsDir));
  try {
    const plan = await withSnapshot((tx) => buildSplitPlan(tx, grids, databaseLabel()));
    fs.writeFileSync(path.resolve(outFile), JSON.stringify(plan, null, 1));
    console.log(summarizePlan(plan));
    console.log(`\nplan: ${plan.indents.length} indents, ${plan.pos.length} POs to split; ${plan.aborted.length} aborted; ${plan.skipped.length} skipped -> ${path.resolve(outFile)}`);
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
