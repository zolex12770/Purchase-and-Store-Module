/**
 * fy-split-2026: applies a financial-year split plan (fy-split-plan.ts) in ONE transaction.
 * Design: lead's fy-design.md section 5, steps 1-7.
 *
 *   npx tsx src/scripts/fy-split-2026.ts --plan <plan.json> [--dry-run] [--report <report.json>]  (dry run: default)
 *   npx tsx src/scripts/fy-split-2026.ts --plan <plan.json> --apply [--allow-live-sync] [--evidence "<backup name>"]
 *
 * A dry run does every step, prints the report and ROLLS BACK. --apply commits.
 *
 * Per document of the plan the current state is checked first (nothing is written before every
 * document passed): the original header (number, FY 2025-26, sheet-owned) must hold exactly the
 * plan's keep + move lines with the plan's item codes and quantities, the GRNs must hang where the
 * plan found them, and no PO terms / supplier exception / print / header charge / auto indent may
 * point at it -> the document is split. A document already split (the FY 2026-27 header holds
 * exactly the move lines, the original exactly the keep lines, GRNs and relinks in place) is
 * reported 'already split' and left alone. Anything else ABORTS the whole run (nothing written).
 *
 * The split keeps every line id: the move lines, their po_indent_sources / indent_line_approvals and
 * the GRN headers received against them are re-pointed at a NEW header with the same number in
 * FY 2026-27 (created_by NULL: sheet-owned, like the original). GRN lines the GRN tab places on the
 * other year's PO (rule R2) are relinked with their stock_ledger rows and store_grn_link_holds.
 * PO status / closure and indent closure are then recomputed with the domain functions, one
 * audit_logs row is written per split document, and the step-7 invariants are checked inside the
 * transaction (any failure -> ROLLBACK).
 *
 * Google Sheets: the transaction runs with zolex.business_import = 'on' (as the sheet import does).
 * The documents are the business sheet's own (created_by NULL), the sheet already holds both years'
 * rows correctly, so nothing may be written back: with the flag the FMS write-back triggers (105)
 * queue nothing (they skip sheet-owned documents anyway) and the 073 sheet write-back is not
 * touched (it watches requisitions / items / suppliers / lookups only). A moving GRN that was made
 * in the ERP (created_by set; none on 3-Dec) shows its PO's date in the Store GRN sheet, so it is
 * queued explicitly. The Google DB replica outbox (017/019) is not affected by the flag and records
 * the changes like any other.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { txQuery, type Queryable } from '../db/index.js';
import { auditIn } from '../core/audit.js';
import { applyActorToTransaction } from '../core/actor-context.js';
import { recomputeIndentClosure, recomputePoClosure } from '../domain/quantities.js';
import { poBlocker } from './fy-split-plan.js';
import {
  PLAN_VERSION, SPLIT_ACTOR_NAME, cliArgs, normNo,
  type PlanIndent, type PlanPo, type SplitPlan,
} from './fy-split-common.js';

export interface SplitRunOptions {
  /** Commit (true) or roll back after the report (false, default). */
  apply?: boolean;
  /** Allow --apply while Live Sync is switched on (test copies only). */
  allowLiveSync?: boolean;
  /** Recorded in every audit row: the backup / grids the plan was made from. */
  evidence?: string;
}

export interface DocReport {
  kind: 'INDENT' | 'PO';
  no: string;
  originalId: number;
  state: 'SPLIT' | 'ALREADY_SPLIT';
  newId: number | null;
  keepLineIds: number[];
  moveLineIds: number[];
  movedGrns: string[];
  relinkedGrnLines: number[];
  statusBefore: string;
  statusAfter: { original: string; new: string | null };
}

export interface LineReceipt { poLineId: number; poId: number; poNo: string; fy: string; item: string; poQty: number; received: number; pending: number }

export interface SplitReport {
  outcome: 'COMMITTED' | 'DRY_RUN' | 'NOTHING_TO_DO' | 'ABORTED';
  abortReason?: string;
  failedChecks?: string[];
  documents: DocReport[];
  checks: { name: string; ok: boolean; detail: string }[];
  totalsBefore?: Totals;
  totalsAfter?: Totals;
  receiptsBefore: LineReceipt[];
  receiptsAfter: LineReceipt[];
  settings: Record<string, unknown>;
}

interface Totals {
  indentLines: string; poLines: string; sources: string; grnLines: string; stock: string;
}

class SplitAbort extends Error {}
class RollbackDryRun extends Error {
  constructor(public readonly report: SplitReport) { super('dry run'); }
}

const ids = (xs: { lineId: number }[]) => xs.map((x) => x.lineId);
const sameSet = (a: number[], b: number[]) => a.length === b.length && [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i]);
const fmt = (xs: number[]) => `[${[...xs].sort((a, b) => a - b).join(', ')}]`;

async function totals(tx: Queryable): Promise<Totals> {
  const r = await txQuery<Record<string, string>>(
    tx,
    `SELECT (SELECT count(*) || '/' || COALESCE(sum(indent_qty), 0) FROM purchase_indent_lines) AS "indentLines",
            (SELECT count(*) || '/' || COALESCE(sum(po_qty), 0) FROM purchase_order_lines) AS "poLines",
            (SELECT count(*) || '/' || COALESCE(sum(consumed_qty), 0) FROM po_indent_sources) AS sources,
            (SELECT count(*) || '/' || COALESCE(sum(grn_qty), 0) FROM grn_lines) AS "grnLines",
            (SELECT md5(COALESCE(string_agg(item_id || ':' || i || ':' || o, ',' ORDER BY item_id), ''))
               FROM (SELECT item_id, sum(inward_qty) AS i, sum(outward_qty) AS o FROM stock_ledger GROUP BY item_id) x) AS stock`,
  );
  return r[0] as unknown as Totals;
}

async function receipts(tx: Queryable, lineIds: number[]): Promise<LineReceipt[]> {
  const r = await txQuery<{ po_line_id: string; po_id: string; po_no: string; fy: string; item_code: string; po_qty: string; received_qty: string; pending_grn_qty: string }>(
    tx,
    `SELECT b.po_line_id, b.po_id, b.po_no, h.financial_year AS fy, b.item_code, b.po_qty::text, b.received_qty::text, b.pending_grn_qty::text
       FROM v_po_line_balance b JOIN purchase_order_headers h ON h.id = b.po_id
      WHERE b.po_line_id = ANY($1::bigint[]) ORDER BY b.po_no, h.financial_year, b.line_no`,
    [lineIds],
  );
  return r.map((x) => ({
    poLineId: Number(x.po_line_id), poId: Number(x.po_id), poNo: x.po_no, fy: x.fy, item: x.item_code,
    poQty: Number(x.po_qty), received: Number(x.received_qty), pending: Number(x.pending_grn_qty),
  }));
}

/** The FY-b header with the same number (exact text, or the same number written with other padding). */
async function otherFyHeader(tx: Queryable, kind: 'INDENT' | 'PO', no: string, fy: string): Promise<{ id: number; no: string; created_by: string | null } | null> {
  const [table, column] = kind === 'INDENT' ? ['purchase_indent_headers', 'indent_no'] : ['purchase_order_headers', 'po_no'];
  const prefix = no.trim().toUpperCase().replace(/[0-9]+$/, '');
  const rows = await txQuery<{ id: string; no: string; created_by: string | null }>(
    tx,
    `SELECT id, ${column} AS no, created_by FROM ${table}
      WHERE financial_year = $1 AND upper(btrim(${column})) LIKE $2 || '%' FOR UPDATE`,
    [fy, prefix],
  );
  const hits = rows.filter((r) => normNo(r.no) === normNo(no));
  if (hits.length > 1) throw new SplitAbort(`${kind} ${no}: ${hits.length} headers with this number in FY ${fy}`);
  return hits[0] ? { id: Number(hits[0].id), no: hits[0].no, created_by: hits[0].created_by } : null;
}

interface IndentState { e: PlanIndent; state: 'SPLIT' | 'ALREADY_SPLIT'; orig: Record<string, unknown>; newId: number | null }
interface PoState { e: PlanPo; state: 'SPLIT' | 'ALREADY_SPLIT'; orig: Record<string, unknown>; newId: number | null }

async function checkIndent(tx: Queryable, plan: SplitPlan, e: PlanIndent): Promise<IndentState> {
  const at = `indent ${e.no} (${e.erpId})`;
  const orig = (await txQuery<Record<string, unknown>>(tx, 'SELECT * FROM purchase_indent_headers WHERE id = $1 FOR UPDATE', [e.erpId]))[0];
  if (!orig) throw new SplitAbort(`${at}: the original header no longer exists`);
  if (orig.indent_no !== e.no || orig.financial_year !== e.erpFy || orig.created_by != null) {
    throw new SplitAbort(`${at}: header is now ${String(orig.indent_no)} / FY ${String(orig.financial_year)} / created_by ${String(orig.created_by)}; the plan expects ${e.no} / FY ${e.erpFy} / sheet-owned`);
  }
  const lines = await txQuery<{ id: string; item_code: string; qty: string }>(
    tx, 'SELECT id, item_code, indent_qty::text AS qty FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY id FOR UPDATE', [e.erpId]);
  const have = lines.map((l) => Number(l.id));
  const other = await otherFyHeader(tx, 'INDENT', e.no, plan.toFy);
  if (other) {
    const newLines = (await txQuery<{ id: string }>(tx, 'SELECT id FROM purchase_indent_lines WHERE indent_id = $1 FOR UPDATE', [other.id])).map((l) => Number(l.id));
    if (other.created_by == null && sameSet(have, ids(e.keep)) && sameSet(newLines, ids(e.move))) {
      return { e, state: 'ALREADY_SPLIT', orig, newId: other.id };
    }
    throw new SplitAbort(`${at}: FY ${plan.toFy} header ${other.id} exists with lines ${fmt(newLines)} (plan: ${fmt(ids(e.move))}) and the original holds ${fmt(have)} (plan keep: ${fmt(ids(e.keep))})`);
  }
  const want = [...e.keep, ...e.move];
  if (!sameSet(have, ids(want))) {
    throw new SplitAbort(`${at}: holds lines ${fmt(have)}, the plan expects exactly ${fmt(ids(want))} (a line was added, removed or moved since the plan was made)`);
  }
  for (const x of want) {
    const l = lines.find((y) => Number(y.id) === x.lineId)!;
    if (String(l.item_code).trim().toUpperCase() !== x.item.trim().toUpperCase() || Math.abs(Number(l.qty) - x.qty) > 1e-6) {
      throw new SplitAbort(`${at}: line ${x.lineId} is now ${l.item_code} ${Number(l.qty)}, the plan expects ${x.item} ${x.qty}`);
    }
  }
  const auto = await txQuery<{ n: string }>(tx, 'SELECT count(*)::text AS n FROM auto_indents WHERE indent_id = $1', [e.erpId]);
  if (Number(auto[0]!.n) > 0) throw new SplitAbort(`${at}: an auto indent points at the original - the owner decides`);
  return { e, state: 'SPLIT', orig, newId: null };
}

async function checkPo(tx: Queryable, plan: SplitPlan, e: PlanPo): Promise<PoState> {
  const at = `PO ${e.no} (${e.erpId})`;
  const orig = (await txQuery<Record<string, unknown>>(tx, 'SELECT * FROM purchase_order_headers WHERE id = $1 FOR UPDATE', [e.erpId]))[0];
  if (!orig) throw new SplitAbort(`${at}: the original header no longer exists`);
  if (orig.po_no !== e.no || orig.financial_year !== e.erpFy || orig.created_by != null) {
    throw new SplitAbort(`${at}: header is now ${String(orig.po_no)} / FY ${String(orig.financial_year)} / created_by ${String(orig.created_by)}; the plan expects ${e.no} / FY ${e.erpFy} / sheet-owned`);
  }
  const lines = await txQuery<{ id: string; item_code: string; qty: string }>(
    tx, 'SELECT id, item_code, po_qty::text AS qty FROM purchase_order_lines WHERE po_id = $1 ORDER BY id FOR UPDATE', [e.erpId]);
  const have = lines.map((l) => Number(l.id));
  const allPoLines = [...ids(e.keep), ...ids(e.move)];
  const grnIdsAll = [...e.grnMoves.map((g) => g.grnId), ...e.grnStays.map((g) => g.grnId)];
  const grnHeads = await txQuery<{ id: string; grn_no: string; po_id: string | null; supplier_id: string }>(
    tx, 'SELECT id, grn_no, po_id, supplier_id FROM grn_headers WHERE id = ANY($1::bigint[]) FOR UPDATE', [grnIdsAll]);
  const grnLines = await txQuery<{ id: string; grn_id: string; po_line_id: string | null; qty: string }>(
    tx, `SELECT id, grn_id, po_line_id, grn_qty::text AS qty FROM grn_lines
          WHERE po_line_id = ANY($1::bigint[]) OR grn_id = ANY($2::bigint[]) ORDER BY id FOR UPDATE`, [allPoLines, grnIdsAll]);
  const head = (id: number) => grnHeads.find((g) => Number(g.id) === id);
  const line = (id: number) => grnLines.find((g) => Number(g.id) === id);

  const other = await otherFyHeader(tx, 'PO', e.no, plan.toFy);
  if (other) {
    const newLines = (await txQuery<{ id: string }>(tx, 'SELECT id FROM purchase_order_lines WHERE po_id = $1 FOR UPDATE', [other.id])).map((l) => Number(l.id));
    const grnOk = e.grnMoves.every((g) => Number(head(g.grnId)?.po_id) === other.id)
      && e.grnStays.every((g) => Number(head(g.grnId)?.po_id) === e.erpId)
      && e.relinks.every((r) => Number(line(r.grnLineId)?.po_line_id) === r.toPoLine);
    if (other.created_by == null && sameSet(have, ids(e.keep)) && sameSet(newLines, ids(e.move)) && grnOk) {
      return { e, state: 'ALREADY_SPLIT', orig, newId: other.id };
    }
    throw new SplitAbort(`${at}: FY ${plan.toFy} header ${other.id} exists with lines ${fmt(newLines)} (plan: ${fmt(ids(e.move))}), original holds ${fmt(have)} (plan keep: ${fmt(ids(e.keep))}), GRNs ${grnOk ? 'as planned' : 'NOT as planned'}`);
  }
  if (!sameSet(have, allPoLines)) {
    throw new SplitAbort(`${at}: holds lines ${fmt(have)}, the plan expects exactly ${fmt(allPoLines)} (a line was added, removed or moved since the plan was made)`);
  }
  for (const x of [...e.keep, ...e.move]) {
    const l = lines.find((y) => Number(y.id) === x.lineId)!;
    if (String(l.item_code).trim().toUpperCase() !== x.item.trim().toUpperCase() || Math.abs(Number(l.qty) - x.qty) > 1e-6) {
      throw new SplitAbort(`${at}: line ${x.lineId} is now ${l.item_code} ${Number(l.qty)}, the plan expects ${x.item} ${x.qty}`);
    }
  }
  if (Number(orig.supplier_id) !== e.supplierId) throw new SplitAbort(`${at}: supplier is now ${String(orig.supplier_id)}, the plan expects ${e.supplierId}`);
  // GRNs: every planned GRN still on the original, moving ones on the plan's supplier, relinks in place,
  // and exactly the planned GRN lines end on the move lines (a GRN received since the plan -> re-plan).
  for (const g of [...e.grnMoves, ...e.grnStays]) {
    const h = head(g.grnId);
    if (!h || Number(h.po_id) !== e.erpId) throw new SplitAbort(`${at}: GRN ${g.grnNo} (${g.grnId}) is now on PO ${h?.po_id ?? 'none/deleted'}, the plan expects it on ${e.erpId}`);
  }
  for (const g of e.grnMoves) {
    if (Number(head(g.grnId)!.supplier_id) !== g.supplierId) throw new SplitAbort(`${at}: GRN ${g.grnNo} supplier is now ${head(g.grnId)!.supplier_id}, the plan expects ${g.supplierId}`);
    const now = grnLines.filter((l) => Number(l.grn_id) === g.grnId).map((l) => Number(l.id));
    if (!sameSet(now, g.lineIds)) throw new SplitAbort(`${at}: GRN ${g.grnNo} has lines ${fmt(now)}, the plan expects ${fmt(g.lineIds)}`);
  }
  for (const r of e.relinks) {
    const l = line(r.grnLineId);
    if (!l || Number(l.po_line_id) !== r.fromPoLine || Math.abs(Number(l.qty) - r.qty) > 1e-6) {
      throw new SplitAbort(`${at}: GRN line ${r.grnLineId} (${r.grnNo}) is now on PO line ${l?.po_line_id ?? 'none'} qty ${l ? Number(l.qty) : '-'}, the plan expects ${r.fromPoLine} qty ${r.qty}`);
    }
  }
  const moveSet = new Set(ids(e.move));
  const relinkTo = new Map(e.relinks.map((r) => [r.grnLineId, r.toPoLine]));
  const endOnMove = grnLines
    .filter((l) => l.po_line_id != null && allPoLines.includes(Number(l.po_line_id)))
    .filter((l) => moveSet.has(relinkTo.get(Number(l.id)) ?? Number(l.po_line_id)))
    .map((l) => Number(l.id));
  const expected = e.grnMoves.flatMap((g) => g.lineIds);
  if (!sameSet(endOnMove, expected)) {
    throw new SplitAbort(`${at}: GRN lines ${fmt(endOnMove)} would end on the moved lines, the plan expects ${fmt(expected)} (a GRN was received or relinked since the plan was made)`);
  }
  const blocker = await poBlocker(tx, e.erpId, e.grnMoves.map((g) => g.grnId));
  if (blocker) throw new SplitAbort(`${at}: ${blocker}`);
  return { e, state: 'SPLIT', orig, newId: null };
}

/** Renumbers a header's lines 1..n in their line_no order when a gap was left (ascending: never collides). */
async function closeLineGaps(tx: Queryable, table: 'purchase_indent_lines' | 'purchase_order_lines', fk: 'indent_id' | 'po_id', headerId: number): Promise<void> {
  const rows = await txQuery<{ id: string; line_no: number }>(tx, `SELECT id, line_no FROM ${table} WHERE ${fk} = $1 ORDER BY line_no, id`, [headerId]);
  if (rows.every((r, i) => Number(r.line_no) === i + 1)) return;
  for (const [i, r] of rows.entries()) {
    if (Number(r.line_no) !== i + 1) await tx.query(`UPDATE ${table} SET line_no = $2, updated_at = now() WHERE id = $1`, [r.id, i + 1]);
  }
}

async function splitIndent(tx: Queryable, plan: SplitPlan, s: IndentState): Promise<number> {
  const { e, orig } = s;
  const approved = await txQuery<{ at: string | null }>(
    tx, `SELECT max(approval_decided_at)::text AS at FROM purchase_indent_lines WHERE id = ANY($1::bigint[])`, [ids(e.move)]);
  const ins = await txQuery<{ id: string }>(
    tx,
    `INSERT INTO purchase_indent_headers
       (indent_no, financial_year, indent_date, indent_time, indent_type_id, department_id, cost_centre_id,
        expected_date_required, requester_user_id, requester_name, status, approved_at, remarks, created_by)
     VALUES ($1, $2, $3, '', $4, $5, $6, COALESCE($7, FALSE), $8, $9, $10, $11, '', NULL)
     RETURNING id`,
    [orig.indent_no, plan.toFy, e.newHeader.indentDate, orig.indent_type_id, orig.department_id, orig.cost_centre_id,
      orig.expected_date_required, e.newHeader.requesterUserId, e.newHeader.requesterName, e.newHeader.status,
      e.newHeader.status === 'APPROVED' ? approved[0]?.at ?? null : null],
  );
  const newId = Number(ins[0]!.id);
  const move = [...e.move].sort((a, b) => a.lineNo - b.lineNo);
  for (const [i, x] of move.entries()) {
    await tx.query(`UPDATE purchase_indent_lines SET indent_id = $2, line_no = $3, updated_at = now() WHERE id = $1 AND indent_id = $4`, [x.lineId, newId, i + 1, e.erpId]);
  }
  await tx.query('UPDATE po_indent_sources SET indent_id = $2 WHERE indent_line_id = ANY($1::bigint[])', [ids(e.move), newId]);
  await tx.query('UPDATE indent_line_approvals SET indent_id = $2 WHERE indent_line_id = ANY($1::bigint[])', [ids(e.move), newId]);
  await closeLineGaps(tx, 'purchase_indent_lines', 'indent_id', e.erpId);
  return newId;
}

async function splitPo(tx: Queryable, plan: SplitPlan, s: PoState): Promise<number> {
  const { e, orig } = s;
  const ins = await txQuery<{ id: string }>(
    tx,
    `INSERT INTO purchase_order_headers
       (po_no, financial_year, po_date, po_time, po_type_id, indent_type_id, supplier_id, supplier_source_value, source_mode,
        currency_code, payment_terms, delivery_address, tax_type, supplier_state_code, place_of_supply_state_code,
        status, remarks, created_by)
     VALUES ($1, $2, $3, '', $4, $5, $6, $7, 'INDENT', COALESCE($8, 'INR'), COALESCE($9, ''), COALESCE($10, ''), $11, $12, $13, 'OPEN', '', NULL)
     RETURNING id`,
    [orig.po_no, plan.toFy, e.newHeader.poDate, orig.po_type_id, orig.indent_type_id, e.newHeader.supplierId, e.newHeader.supplierSourceValue,
      orig.currency_code, orig.payment_terms, orig.delivery_address, orig.tax_type, orig.supplier_state_code, orig.place_of_supply_state_code],
  );
  const newId = Number(ins[0]!.id);
  const move = [...e.move].sort((a, b) => a.lineNo - b.lineNo);
  for (const [i, x] of move.entries()) {
    await tx.query(`UPDATE purchase_order_lines SET po_id = $2, line_no = $3, updated_at = now() WHERE id = $1 AND po_id = $4`, [x.lineId, newId, i + 1, e.erpId]);
  }
  await closeLineGaps(tx, 'purchase_order_lines', 'po_id', e.erpId);
  const moveSet = new Set(ids(e.move));
  for (const r of e.relinks) {
    const toPo = moveSet.has(r.toPoLine) ? newId : e.erpId;
    await tx.query('UPDATE grn_lines SET po_line_id = $2, updated_at = now() WHERE id = $1 AND po_line_id = $3', [r.grnLineId, r.toPoLine, r.fromPoLine]);
    await tx.query('UPDATE stock_ledger SET po_line_id = $2 WHERE grn_line_id = $1 AND po_line_id = $3', [r.grnLineId, r.toPoLine, r.fromPoLine]);
    await tx.query('UPDATE store_grn_link_holds SET po_id = $2, po_line_id = $3 WHERE grn_line_id = $1', [r.grnLineId, toPo, r.toPoLine]);
  }
  const grnIds = e.grnMoves.map((g) => g.grnId);
  if (grnIds.length) {
    await tx.query('UPDATE grn_headers SET po_id = $2, updated_at = now() WHERE id = ANY($1::bigint[]) AND po_id = $3', [grnIds, newId, e.erpId]);
    await tx.query('UPDATE store_grn_link_holds SET po_id = $2 WHERE grn_id = ANY($1::bigint[]) AND po_id = $3', [grnIds, newId, e.erpId]);
    // An ERP-made GRN shows its PO's date in the Store GRN sheet: queue it (sheet-owned ones never are).
    const fn = await txQuery<{ ok: boolean }>(tx, `SELECT to_regproc('fms_writeback_queue_job') IS NOT NULL AS ok`);
    if (fn[0]?.ok) {
      await tx.query(`SELECT fms_writeback_queue_job('GRN', id, grn_no) FROM grn_headers WHERE id = ANY($1::bigint[]) AND created_by IS NOT NULL`, [grnIds]);
    }
  }
  return newId;
}

async function runChecks(tx: Queryable, plan: SplitPlan, docs: DocReport[], before: Totals, crossBefore: number, mismatchBefore: number): Promise<SplitReport['checks']> {
  const checks: SplitReport['checks'] = [];
  const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const after = await totals(tx);
  for (const k of Object.keys(before) as (keyof Totals)[]) {
    check(`totals unchanged: ${k}`, before[k] === after[k], `${before[k]} -> ${after[k]}`);
  }
  const header = (kind: 'INDENT' | 'PO', id: number) => txQuery<{ id: string }>(
    tx, kind === 'INDENT' ? 'SELECT id FROM purchase_indent_lines WHERE indent_id = $1' : 'SELECT id FROM purchase_order_lines WHERE po_id = $1', [id]);
  for (const d of docs) {
    const o = (await header(d.kind, d.originalId)).map((r) => Number(r.id));
    const n = d.newId == null ? [] : (await header(d.kind, d.newId)).map((r) => Number(r.id));
    check(`${d.kind} ${d.no}: original holds exactly the keep lines`, sameSet(o, d.keepLineIds), `${fmt(o)} vs ${fmt(d.keepLineIds)}`);
    check(`${d.kind} ${d.no}: FY ${plan.toFy} header holds exactly the move lines`, sameSet(n, d.moveLineIds), `${fmt(n)} vs ${fmt(d.moveLineIds)}`);
  }
  const indentIds = docs.filter((d) => d.kind === 'INDENT').flatMap((d) => [d.originalId, d.newId ?? 0]);
  const poIds = docs.filter((d) => d.kind === 'PO').flatMap((d) => [d.originalId, d.newId ?? 0]);
  const cross = await txQuery<{ total: string; planned: string }>(
    tx,
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE i.id = ANY($1::bigint[]) OR p.id = ANY($2::bigint[]))::text AS planned
       FROM po_indent_sources s
       JOIN purchase_indent_headers i ON i.id = s.indent_id
       JOIN purchase_order_lines l ON l.id = s.po_line_id
       JOIN purchase_order_headers p ON p.id = l.po_id
      WHERE i.financial_year > p.financial_year`,
    [indentIds, poIds],
  );
  check('no link from a later-FY indent to an earlier-FY PO (split documents)', Number(cross[0]!.planned) === 0, `${cross[0]!.planned} such links on the split documents`);
  check('no new cross-FY link anywhere', Number(cross[0]!.total) <= crossBefore, `${crossBefore} -> ${cross[0]!.total} in the whole database`);
  const mism = await txQuery<{ total: string; planned: string }>(
    tx,
    `SELECT count(*)::text AS total, count(*) FILTER (WHERE s.indent_id = ANY($1::bigint[]) OR il.indent_id = ANY($1::bigint[]))::text AS planned
       FROM po_indent_sources s JOIN purchase_indent_lines il ON il.id = s.indent_line_id
      WHERE s.indent_id <> il.indent_id`,
    [indentIds],
  );
  check('po_indent_sources.indent_id = its indent line\'s indent (split documents)', Number(mism[0]!.planned) === 0, `${mism[0]!.planned} mismatches`);
  check('po_indent_sources.indent_id mismatches not increased', Number(mism[0]!.total) <= mismatchBefore, `${mismatchBefore} -> ${mism[0]!.total}`);
  const grnIds = plan.pos.flatMap((e) => [...e.grnMoves, ...e.grnStays].map((g) => g.grnId));
  const grnBad = await txQuery<{ grn_no: string; line: string; hpo: string; lpo: string }>(
    tx,
    `SELECT g.grn_no, gl.id::text AS line, g.po_id::text AS hpo, pl.po_id::text AS lpo
       FROM grn_lines gl JOIN grn_headers g ON g.id = gl.grn_id JOIN purchase_order_lines pl ON pl.id = gl.po_line_id
      WHERE gl.grn_id = ANY($1::bigint[]) AND pl.po_id IS DISTINCT FROM g.po_id`,
    [grnIds],
  );
  check('every GRN line of the GRNs involved is on a line of its header\'s PO', grnBad.length === 0, grnBad.map((b) => `${b.grn_no} line ${b.line}: header PO ${b.hpo}, line PO ${b.lpo}`).join('; ') || `${grnIds.length} GRNs`);
  const movedGrnIds = plan.pos.flatMap((e) => e.grnMoves.map((g) => g.grnId));
  const supBad = await txQuery<{ grn_no: string; gs: string; ps: string }>(
    tx,
    `SELECT g.grn_no, g.supplier_id::text AS gs, p.supplier_id::text AS ps
       FROM grn_headers g JOIN purchase_order_headers p ON p.id = g.po_id
      WHERE g.id = ANY($1::bigint[]) AND g.supplier_id IS DISTINCT FROM p.supplier_id`,
    [movedGrnIds],
  );
  check('every moved GRN\'s supplier = its PO\'s supplier', supBad.length === 0, supBad.map((b) => `${b.grn_no}: GRN ${b.gs} PO ${b.ps}`).join('; ') || `${movedGrnIds.length} GRNs`);
  const dup = await txQuery<{ n: string }>(
    tx,
    `SELECT ((SELECT count(*) FROM (SELECT 1 FROM purchase_indent_headers GROUP BY financial_year, indent_no HAVING count(*) > 1) a)
           + (SELECT count(*) FROM (SELECT 1 FROM purchase_order_headers GROUP BY financial_year, po_no HAVING count(*) > 1) b))::text AS n`,
  );
  check('no (financial_year, number) duplicate', Number(dup[0]!.n) === 0, `${dup[0]!.n} duplicates`);
  const fyBad = await txQuery<{ n: string }>(
    tx,
    `SELECT ((SELECT count(*) FROM purchase_indent_headers WHERE id = ANY($1::bigint[]) AND financial_year <> zolex_fy_label(indent_date))
           + (SELECT count(*) FROM purchase_order_headers WHERE id = ANY($2::bigint[]) AND financial_year <> zolex_fy_label(po_date)))::text AS n`,
    [indentIds, poIds],
  );
  check('every split header\'s FY = FY of its date', Number(fyBad[0]!.n) === 0, `${fyBad[0]!.n} mismatches`);
  return checks;
}

/** Applies (or dry-runs) the plan; never throws for an expected abort (outcome 'ABORTED'). */
export async function runFySplit(plan: SplitPlan, opts: SplitRunOptions = {}): Promise<SplitReport> {
  const { getDatabase } = await import('../db/index.js');
  if (plan.version !== PLAN_VERSION) throw new Error(`plan version ${plan.version}, this script reads version ${PLAN_VERSION}`);
  const db = await getDatabase();
  const m = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '120_financial_year')
        AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'purchase_order_headers' AND column_name = 'financial_year') AS ok`,
  ).catch(() => ({ rows: [{ ok: false }] }));
  if (!m.rows[0]?.ok) throw new Error('Migration 120 (financial year) is not applied to this database: refusing to run.');
  const settingsRows = (await db.query<{ key: string; value: unknown }>(
    `SELECT key, value FROM app_settings WHERE key IN ('google_sync.enabled', 'fms_writeback.enabled', 'inventory_sync.enabled')`)).rows;
  const settings = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));
  if (opts.apply && settings['google_sync.enabled'] === true && !opts.allowLiveSync) {
    throw new Error('Live Sync (google_sync.enabled) is ON: switch it off before --apply (fy-design 5 step 0), or pass --allow-live-sync on a test copy.');
  }

  const report: SplitReport = { outcome: 'DRY_RUN', documents: [], checks: [], receiptsBefore: [], receiptsAfter: [], settings };
  const allPoLines = plan.pos.flatMap((e) => [...ids(e.keep), ...ids(e.move)]);
  try {
    await db.transaction(async (tx) => {
      await applyActorToTransaction(tx, { userId: null, name: SPLIT_ACTOR_NAME, source: 'SYSTEM' });
      await tx.query(`SELECT set_config('zolex.business_import', 'on', true)`);
      report.totalsBefore = await totals(tx);
      report.receiptsBefore = await receipts(tx, allPoLines);
      const crossBefore = Number((await txQuery<{ n: string }>(tx,
        `SELECT count(*)::text AS n FROM po_indent_sources s JOIN purchase_indent_headers i ON i.id = s.indent_id
           JOIN purchase_order_lines l ON l.id = s.po_line_id JOIN purchase_order_headers p ON p.id = l.po_id
          WHERE i.financial_year > p.financial_year`))[0]!.n);
      const mismatchBefore = Number((await txQuery<{ n: string }>(tx,
        `SELECT count(*)::text AS n FROM po_indent_sources s JOIN purchase_indent_lines il ON il.id = s.indent_line_id WHERE s.indent_id <> il.indent_id`))[0]!.n);

      // Steps 1-2: lock and check every document before anything is written.
      const indentStates: IndentState[] = [];
      for (const e of plan.indents) indentStates.push(await checkIndent(tx, plan, e));
      const poStates: PoState[] = [];
      for (const e of plan.pos) poStates.push(await checkPo(tx, plan, e));

      const statusOf = async (table: string, id: number | null) => (id == null ? null
        : String((await txQuery<{ status: string }>(tx, `SELECT status FROM ${table} WHERE id = $1`, [id]))[0]?.status ?? ''));

      // Steps 3-4.
      for (const s of indentStates) if (s.state === 'SPLIT') s.newId = await splitIndent(tx, plan, s);
      for (const s of poStates) if (s.state === 'SPLIT') s.newId = await splitPo(tx, plan, s);
      const splitIndents = indentStates.filter((s) => s.state === 'SPLIT');
      const splitPos = poStates.filter((s) => s.state === 'SPLIT');

      // Step 5: recompute with the domain functions (only when something was split).
      if (splitIndents.length || splitPos.length) {
        for (const s of splitPos) { await recomputePoClosure(tx, s.e.erpId); await recomputePoClosure(tx, s.newId!); }
        const feeding = await txQuery<{ indent_id: string }>(
          tx, `SELECT DISTINCT s.indent_id FROM po_indent_sources s JOIN purchase_order_lines l ON l.id = s.po_line_id
                WHERE l.po_id = ANY($1::bigint[])`, [splitPos.flatMap((s) => [s.e.erpId, s.newId!])]);
        const indentIds = new Set<number>([...splitIndents.flatMap((s) => [s.e.erpId, s.newId!]), ...feeding.map((f) => Number(f.indent_id))]);
        for (const id of [...indentIds].sort((a, b) => a - b)) await recomputeIndentClosure(tx, id);
      }

      for (const s of indentStates) {
        report.documents.push({
          kind: 'INDENT', no: s.e.no, originalId: s.e.erpId, state: s.state, newId: s.newId,
          keepLineIds: ids(s.e.keep), moveLineIds: ids(s.e.move), movedGrns: [], relinkedGrnLines: [],
          statusBefore: String(s.orig.status),
          statusAfter: { original: (await statusOf('purchase_indent_headers', s.e.erpId))!, new: await statusOf('purchase_indent_headers', s.newId) },
        });
      }
      for (const s of poStates) {
        report.documents.push({
          kind: 'PO', no: s.e.no, originalId: s.e.erpId, state: s.state, newId: s.newId,
          keepLineIds: ids(s.e.keep), moveLineIds: ids(s.e.move), movedGrns: s.e.grnMoves.map((g) => g.grnNo),
          relinkedGrnLines: s.e.relinks.map((r) => r.grnLineId), statusBefore: String(s.orig.status),
          statusAfter: { original: (await statusOf('purchase_order_headers', s.e.erpId))!, new: await statusOf('purchase_order_headers', s.newId) },
        });
      }

      // Step 6: one audit row per split document, with the evidence.
      const evidence = { plan: plan.generatedFrom, planGeneratedAt: plan.generatedAt, note: opts.evidence ?? null };
      for (const s of splitIndents) {
        const d = report.documents.find((x) => x.kind === 'INDENT' && x.originalId === s.e.erpId)!;
        await auditIn(tx, {
          actor: { userId: null, employeeId: 'SYSTEM', name: SPLIT_ACTOR_NAME }, action: 'UPDATE', entity: 'purchase_indent',
          entityId: s.e.erpId, entityLabel: s.e.no, source: 'SYSTEM',
          before: { id: s.e.erpId, financialYear: s.e.erpFy, status: d.statusBefore, lineIds: [...ids(s.e.keep), ...ids(s.e.move)] },
          after: {
            splitFrom: s.e.erpId, newId: s.newId, financialYear: plan.toFy, indentDate: s.e.newHeader.indentDate,
            movedLineIds: ids(s.e.move), keptLineIds: ids(s.e.keep), statusAfter: d.statusAfter,
            requester: { name: s.e.newHeader.requesterName, userId: s.e.newHeader.requesterUserId },
            evidence: { ...evidence, sheetRows: s.e.move.map((x) => ({ lineId: x.lineId, row: x.sheetRow, date: x.sheetDate, item: x.sheetItem })) },
          },
          message: `Financial-year split: ${s.e.no} lines of FY ${plan.toFy} moved to the new FY ${plan.toFy} indent ${s.e.no} (id ${s.newId})`,
        });
      }
      for (const s of splitPos) {
        const d = report.documents.find((x) => x.kind === 'PO' && x.originalId === s.e.erpId)!;
        await auditIn(tx, {
          actor: { userId: null, employeeId: 'SYSTEM', name: SPLIT_ACTOR_NAME }, action: 'UPDATE', entity: 'purchase_order',
          entityId: s.e.erpId, entityLabel: s.e.no, source: 'SYSTEM',
          before: { id: s.e.erpId, financialYear: s.e.erpFy, status: d.statusBefore, supplierId: s.e.supplierId, lineIds: [...ids(s.e.keep), ...ids(s.e.move)] },
          after: {
            splitFrom: s.e.erpId, newId: s.newId, financialYear: plan.toFy, poDate: s.e.newHeader.poDate,
            supplierId: s.e.newHeader.supplierId, supplierName: s.e.newHeader.supplierName, supplierOnSheet: s.e.newHeader.supplierSourceValue,
            movedLineIds: ids(s.e.move), keptLineIds: ids(s.e.keep),
            movedGrnIds: s.e.grnMoves.map((g) => g.grnId), movedGrnNos: s.e.grnMoves.map((g) => g.grnNo),
            relinkedGrnLineIds: s.e.relinks.map((r) => ({ grnLineId: r.grnLineId, grnNo: r.grnNo, from: r.fromPoLine, to: r.toPoLine })),
            statusAfter: d.statusAfter,
            evidence: {
              ...evidence,
              sheetRows: s.e.move.map((x) => ({ lineId: x.lineId, row: x.sheetRow, date: x.sheetDate, item: x.sheetItem, indent: x.sheetIndent })),
              grnTabRows: [...s.e.keep, ...s.e.move].flatMap((x) => x.grnLines.map((g) => ({ grnLineId: g.grnLineId, grnNo: g.grnNo, poDateFy: g.poDateFy, rows: g.grnTabRows }))),
            },
          },
          message: `Financial-year split: ${s.e.no} lines of FY ${plan.toFy} moved to the new FY ${plan.toFy} PO ${s.e.no} (id ${s.newId}), ${s.e.grnMoves.length} GRN(s) moved, ${s.e.relinks.length} GRN line(s) relinked`,
        });
      }

      // Step 7: invariants (any failure -> ROLLBACK).
      report.checks = await runChecks(tx, plan, report.documents, report.totalsBefore, crossBefore, mismatchBefore);
      report.totalsAfter = await totals(tx);
      report.receiptsAfter = await receipts(tx, allPoLines);
      const failed = report.checks.filter((c) => !c.ok);
      if (failed.length) {
        report.failedChecks = failed.map((c) => `${c.name}: ${c.detail}`);
        throw new SplitAbort(`${failed.length} invariant check(s) failed`);
      }
      if (!splitIndents.length && !splitPos.length) { report.outcome = 'NOTHING_TO_DO'; throw new RollbackDryRun(report); }
      if (!opts.apply) { report.outcome = 'DRY_RUN'; throw new RollbackDryRun(report); }
      report.outcome = 'COMMITTED';
    });
  } catch (err) {
    if (err instanceof RollbackDryRun) return report;
    if (err instanceof SplitAbort) {
      return { ...report, outcome: 'ABORTED', abortReason: err.message, receiptsAfter: [] };
    }
    throw err;
  }
  return report;
}

export function formatReport(r: SplitReport): string {
  const out: string[] = [`outcome: ${r.outcome}${r.abortReason ? ` - ${r.abortReason}` : ''}`];
  for (const f of r.failedChecks ?? []) out.push(`  FAILED CHECK ${f}`);
  out.push(`settings: ${JSON.stringify(r.settings)}`);
  for (const d of r.documents) {
    out.push(`${d.kind} ${d.no} (${d.originalId}): ${d.state === 'ALREADY_SPLIT' ? 'already split' : 'split'} -> new id ${d.newId ?? '-'}; keep ${fmt(d.keepLineIds)} move ${fmt(d.moveLineIds)}`
      + `${d.movedGrns.length ? `; GRNs moved ${d.movedGrns.join(', ')}` : ''}${d.relinkedGrnLines.length ? `; GRN lines relinked ${fmt(d.relinkedGrnLines)}` : ''}`
      + `; status ${d.statusBefore} -> original ${d.statusAfter.original}${d.statusAfter.new ? `, new ${d.statusAfter.new}` : ''}`);
  }
  if (r.receiptsBefore.length) {
    out.push('received per PO line (before -> after):');
    for (const b of r.receiptsBefore) {
      const a = r.receiptsAfter.find((x) => x.poLineId === b.poLineId);
      out.push(`  ${b.poNo} line ${b.poLineId} ${b.item} qty ${b.poQty}: FY ${b.fy} received ${b.received} pending ${b.pending}`
        + (a ? ` -> FY ${a.fy} (PO id ${a.poId}) received ${a.received} pending ${a.pending}` : ''));
    }
  }
  for (const c of r.checks) out.push(`check ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
  return out.join('\n');
}

async function main(): Promise<void> {
  const { flags, values } = cliArgs(process.argv.slice(2));
  const apply = flags.has('apply') && !flags.has('dry-run');
  const planFile = values.get('plan');
  if (!planFile) {
    console.error('usage: tsx src/scripts/fy-split-2026.ts --plan <plan.json> [--apply] [--allow-live-sync] [--evidence <text>] [--report <report.json>]');
    process.exit(2);
  }
  const { ensureStorageDirs } = await import('../config/env.js');
  const { closeDatabase, databaseLabel } = await import('../db/index.js');
  ensureStorageDirs();
  const plan = JSON.parse(fs.readFileSync(path.resolve(planFile), 'utf8')) as SplitPlan;
  console.log(`database: ${databaseLabel()}\nplan: ${path.resolve(planFile)} (${plan.indents.length} indents, ${plan.pos.length} POs)\nmode: ${apply ? 'APPLY' : 'dry run'}`);
  try {
    const report = await runFySplit(plan, { apply, allowLiveSync: flags.has('allow-live-sync'), evidence: values.get('evidence') });
    console.log(formatReport(report));
    const out = values.get('report');
    if (out) fs.writeFileSync(path.resolve(out), JSON.stringify(report, null, 1));
    if (report.outcome === 'ABORTED') process.exitCode = 1;
  } finally {
    await closeDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
