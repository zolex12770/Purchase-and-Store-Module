/**
 * Purchase FMS column BE = CLOSE -> the indent line is closed by default and counts as HOD-approved
 * (owner directive 3-Dec-2026; migrations 115-116). NO record is deleted; PO and GRN data are never touched.
 *
 * One run:
 *   1. reads the FMS once (reader.ts); a read that fails the sanity guard changes nothing;
 *   2. matches every FMS row to an ERP indent line: indent number (zero padding ignored, exact spelling
 *      preferred) + item code; several lines of one item: equal indent qty first, then order of occurrence;
 *   3. a CLOSE row whose line is open with quantity still to order is short-closed EXACTLY as the ERP's
 *      own line short-close (domain/indent-line-approval.ts setIndentLineClosed): is_closed, closed_reason,
 *      closed_at, closed_by (NULL: no user did it), a SHORT_CLOSE history row, recomputeIndentClosure.
 *      A line still awaiting its HOD is first approved by default (no user, authority SYSTEM_DEFAULT,
 *      'Approved by default: closed in Purchase FMS'); its indent then settles as a line decision does
 *      (settleIndentAfterLineDecisions: APPROVED once no line awaits the HOD);
 *      An indent the ERP had already closed automatically ("All lines complete", no person) whose line still has
 *      quantity to order: the line is closed the same way but the indent's status is left exactly as it is
 *      (FMS_CLOSE_REASON_CLOSED_INDENT). An indent a person closed, cancelled or rejected is never touched.
 *   4. a line THIS worker closed (closed_reason 'FMS_CLOSE: ...', closed_by NULL) whose FMS row is still
 *      there but no longer says CLOSE is reopened (the approval stays). Lines closed by people are never touched;
 *   5. at most MAX_CHANGES changes per run, BATCH_SIZE lines per transaction; every line is re-read under
 *      its row lock before it changes. A second run with the same sheet changes nothing.
 * One audit_logs row per changed line (+ one per indent the run approved).
 */
import { query, queryOne, txQueryOne, withTransaction, type Queryable } from '../../db/index.js';
import { auditIn, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { logger } from '../../core/logger.js';
import { dec, toQty } from '../../domain/money.js';
import { recomputeIndentClosure } from '../../domain/quantities.js';
import { fmsReader, fmsSpreadsheetId, normalizeDocNo, parseFmsGrid, type FmsReader, type FmsRow } from './reader.js';

export const FMS_CLOSE_REASON_PREFIX = 'FMS_CLOSE';
export const FMS_CLOSE_REASON = 'FMS_CLOSE: Closed in Purchase FMS (column BE = CLOSE)';
/**
 * The same close on a line of an indent the ERP had already closed automatically ("All lines complete",
 * no person) although the line still had quantity to order. The indent's status is left exactly as it is
 * (recomputing it could reopen the whole document into Pending for PO); a reopen leaves it as it is too.
 */
export const FMS_CLOSE_REASON_CLOSED_INDENT = 'FMS_CLOSE: Closed in Purchase FMS (column BE = CLOSE); the indent was already closed';
export const FMS_APPROVAL_REASON = 'Approved by default: closed in Purchase FMS';
export const FMS_REOPEN_REASON = 'Reopened: Purchase FMS column BE no longer says CLOSE';
export const SYSTEM_AUTHORITY = 'SYSTEM_DEFAULT';
export const SYSTEM_NAME = 'System (Purchase FMS CLOSE)';
export const MAX_CHANGES = 300;
export const BATCH_SIZE = 50;

export interface PlannedChange {
  action: 'CLOSE' | 'REOPEN';
  indentLineId: number;
  indentId: number;
  indentNo: string;
  lineNo: number;
  itemCode: string;
  fmsRow: number;
  fmsIndentNo: string;
  /** Quantity released by the close (approved or indent qty minus ordered). */
  qty: string;
  /** The line was awaiting its HOD and is approved by default. */
  approve: boolean;
  /** The indent was already closed automatically; its status is left as it is. */
  closedIndent?: boolean;
}

export interface RunCounts {
  fmsRows: number;
  closeRows: number;
  matched: number;
  closedNow: number;
  approvedNow: number;
  /** Of closedNow: lines inside an indent the ERP had already closed automatically. */
  closedInClosedIndent: number;
  reopenedNow: number;
  alreadyClosed: number;
  alreadyClosedByFms: number;
  fullyOrdered: number;
  notOpen: number;
  indentNotFound: number;
  lineNotFound: number;
  ambiguousIndent: number;
  changedSinceRead: number;
  fmsClosedNotInSheet: number;
  deferredByCap: number;
}

export interface RunResult {
  runId: string;
  dryRun: boolean;
  trigger: string;
  startedAt: string;
  finishedAt: string;
  spreadsheetId: string;
  status: 'OK' | 'BLOCKED' | 'FAILED';
  warning: string | null;
  error: string | null;
  distinctBe: Record<string, number>;
  counts: RunCounts;
  capped: boolean;
  changes: PlannedChange[];
  examples: Record<string, Array<{ fmsRow: number; indentNo: string; itemCode: string; note?: string }>>;
}

export interface RunOptions {
  dryRun?: boolean;
  trigger?: 'SCHEDULED' | 'MANUAL' | 'STARTUP' | 'BENCH';
  reader?: FmsReader;
  spreadsheetId?: string;
  maxChanges?: number;
  actor?: AuditActor;
  /** Persist the summary into fms_close.last_run (default: real runs only). */
  persist?: boolean;
}

interface ErpLine {
  indent_line_id: number;
  indent_id: number;
  indent_no: string;
  line_no: number;
  item_code: string;
  indent_qty: string;
  ordered_qty: string;
  pending_qty: string;
  pending_po_qty: string;
  approval_state: string;
  is_closed: boolean;
  header_status: string;
  closed_reason: string | null;
  closed_by: number | null;
  /** The person who closed the whole indent (document close), if anyone. */
  header_closed_by: number | null;
}

const emptyCounts = (): RunCounts => ({
  fmsRows: 0, closeRows: 0, matched: 0, closedNow: 0, approvedNow: 0, closedInClosedIndent: 0, reopenedNow: 0, alreadyClosed: 0,
  alreadyClosedByFms: 0, fullyOrdered: 0, notOpen: 0, indentNotFound: 0, lineNotFound: 0, ambiguousIndent: 0,
  changedSinceRead: 0, fmsClosedNotInSheet: 0, deferredByCap: 0,
});

const CLOSED_STATES = new Set(['DRAFT', 'CANCELLED', 'REJECTED']);

export function isFmsClosed(l: { is_closed: boolean; closed_reason: string | null; closed_by: number | null }): boolean {
  return Boolean(l.is_closed) && l.closed_by == null && (l.closed_reason ?? '').startsWith(FMS_CLOSE_REASON_PREFIX);
}

/** Quantity a close would release (0 = nothing left to order). */
function openQty(l: ErpLine): ReturnType<typeof dec> {
  const q = l.approval_state === 'APPROVED' ? dec(l.pending_po_qty) : dec(l.indent_qty).minus(dec(l.ordered_qty));
  return q.greaterThan(0) ? q : dec(0);
}

type Verdict =
  | { kind: 'CLOSE'; qty: string; approve: boolean; closedIndent: boolean }
  | { kind: 'ALREADY_CLOSED'; byFms: boolean }
  | { kind: 'NOT_OPEN' }
  | { kind: 'FULLY_ORDERED' };

function closeVerdict(l: ErpLine): Verdict {
  if (l.is_closed) return { kind: 'ALREADY_CLOSED', byFms: isFmsClosed(l) };
  // A CLOSED indent is not pending for PO; recomputing it after a line close could reopen a document a person closed.
  // An indent a person closed as a document is left alone. One the ERP closed automatically ("All lines complete")
  // while this line still has quantity to order gets the line closed, its own status untouched.
  if (CLOSED_STATES.has(l.header_status) || (l.header_status === 'CLOSED' && l.header_closed_by != null)
      || !['APPROVED', 'PENDING_HOD'].includes(l.approval_state)) return { kind: 'NOT_OPEN' };
  const q = openQty(l);
  if (q.lessThanOrEqualTo(0)) return { kind: 'FULLY_ORDERED' };
  return { kind: 'CLOSE', qty: toQty(q), approve: l.approval_state === 'PENDING_HOD', closedIndent: l.header_status === 'CLOSED' };
}

function mayReopen(l: ErpLine): boolean {
  // Never reopen into an indent a person cancelled/rejected or closed as a document.
  return isFmsClosed(l) && !CLOSED_STATES.has(l.header_status) && !(l.header_status === 'CLOSED' && l.header_closed_by != null);
}

const LINE_SQL = `
  SELECT v.indent_line_id::int AS indent_line_id, v.indent_id::int AS indent_id, v.indent_no, v.line_no::int AS line_no,
         v.item_code, v.indent_qty::text AS indent_qty, v.ordered_qty::text AS ordered_qty, v.pending_qty::text AS pending_qty,
         v.pending_po_qty::text AS pending_po_qty, v.approval_state, v.is_closed, h.status AS header_status,
         il.closed_reason, il.closed_by::int AS closed_by, h.closed_by::int AS header_closed_by
    FROM v_indent_line_balance v
    JOIN purchase_indent_headers h ON h.id = v.indent_id
    JOIN purchase_indent_lines il ON il.id = v.indent_line_id`;

/* ── Matching ─────────────────────────────────────────────────────────────── */

interface Matched { row: FmsRow; line: ErpLine | null; reason?: 'INDENT_NOT_FOUND' | 'LINE_NOT_FOUND' | 'AMBIGUOUS_INDENT' }

async function matchRows(rows: FmsRow[]): Promise<{ matched: Matched[]; lines: ErpLine[]; sheetKeys: Set<string>; closeKeys: Set<string> }> {
  const heads = await query<{ id: number; indent_no: string; status: string }>(
    'SELECT id::int AS id, indent_no, status FROM purchase_indent_headers',
  );
  const byNorm = new Map<string, Array<{ id: number; indent_no: string; status: string }>>();
  for (const h of heads) {
    const k = normalizeDocNo(h.indent_no);
    const list = byNorm.get(k) ?? [];
    list.push(h);
    byNorm.set(k, list);
  }
  const resolved = new Map<string, number | 'AMBIGUOUS' | null>();
  const resolve = (no: string): number | 'AMBIGUOUS' | null => {
    const key = no.trim().toUpperCase();
    if (resolved.has(key)) return resolved.get(key)!;
    const cands = byNorm.get(normalizeDocNo(no)) ?? [];
    let out: number | 'AMBIGUOUS' | null = null;
    if (cands.length === 1) out = cands[0]!.id;
    else if (cands.length > 1) {
      const exact = cands.filter((c) => c.indent_no.trim().toUpperCase() === key);
      const live = cands.filter((c) => c.status !== 'CANCELLED');
      out = exact.length === 1 ? exact[0]!.id : live.length === 1 ? live[0]!.id : 'AMBIGUOUS';
    }
    resolved.set(key, out);
    return out;
  };

  const rowIndent = new Map<FmsRow, number>();
  const matched: Matched[] = [];
  for (const r of rows) {
    if (!r.indentNo) continue;
    const id = resolve(r.indentNo);
    if (id === 'AMBIGUOUS') matched.push({ row: r, line: null, reason: 'AMBIGUOUS_INDENT' });
    else if (id == null) matched.push({ row: r, line: null, reason: 'INDENT_NOT_FOUND' });
    else rowIndent.set(r, id);
  }
  const indentIds = [...new Set(rowIndent.values())];
  const lines = indentIds.length === 0 ? [] : await query<ErpLine>(
    `${LINE_SQL} WHERE v.indent_id = ANY($1::bigint[]) ORDER BY v.indent_id, v.line_no, v.indent_line_id`, [indentIds],
  );
  const linesByKey = new Map<string, ErpLine[]>();
  for (const l of lines) {
    const k = `${l.indent_id}|${l.item_code.trim().toUpperCase()}`;
    const list = linesByKey.get(k) ?? [];
    list.push(l);
    linesByKey.set(k, list);
  }
  const rowsByKey = new Map<string, FmsRow[]>();
  for (const [r, id] of rowIndent) {
    const k = `${id}|${r.itemCode.toUpperCase()}`;
    const list = rowsByKey.get(k) ?? [];
    list.push(r);
    rowsByKey.set(k, list);
  }
  for (const [k, rs] of rowsByKey) {
    const ls = [...(linesByKey.get(k) ?? [])];
    const taken = new Set<number>();
    const assign = new Map<FmsRow, ErpLine>();
    // Pass 1: equal indent quantity, in order of occurrence.
    for (const r of rs) {
      if (r.indentQty == null) continue;
      const l = ls.find((x) => !taken.has(x.indent_line_id) && dec(x.indent_qty).equals(dec(String(r.indentQty))));
      if (l) { taken.add(l.indent_line_id); assign.set(r, l); }
    }
    // Pass 2: the rest in order of occurrence.
    for (const r of rs) {
      if (assign.has(r)) continue;
      const l = ls.find((x) => !taken.has(x.indent_line_id));
      if (l) { taken.add(l.indent_line_id); assign.set(r, l); }
    }
    for (const r of rs) {
      const l = assign.get(r) ?? null;
      matched.push(l ? { row: r, line: l } : { row: r, line: null, reason: 'LINE_NOT_FOUND' });
    }
  }
  matched.sort((a, b) => a.row.row - b.row.row);
  const closeKeys = new Set([...rowsByKey].filter(([, rs]) => rs.some((r) => r.close)).map(([k]) => k));
  return { matched, lines, sheetKeys: new Set(rowsByKey.keys()), closeKeys };
}

/* ── Applying one change (inside a transaction, under the row locks) ───────── */

async function lockAndRead(tx: Queryable, c: PlannedChange): Promise<ErpLine | null> {
  // Header first, then the line: the same order as every other writer of an indent (lockLine).
  await tx.query('SELECT id FROM purchase_indent_headers WHERE id = $1 FOR UPDATE', [c.indentId]);
  await tx.query('SELECT id FROM purchase_indent_lines WHERE id = $1 FOR UPDATE', [c.indentLineId]);
  return txQueryOne<ErpLine>(tx, `${LINE_SQL} WHERE v.indent_line_id = $1`, [c.indentLineId]);
}

async function history(
  tx: Queryable, l: ErpLine, runId: string,
  e: { action: 'APPROVE' | 'SHORT_CLOSE' | 'REOPEN'; from: string; to: string; qty: string | null; reason: string; authority: string | null },
): Promise<void> {
  // Same row the ERP's line decisions write (indent_line_approvals), with no user: source GOOGLE_SYNC
  // (the decision came from a Google sheet) and run_id 'FMS_CLOSE:<run>' mark it as this worker's.
  await tx.query(
    `INSERT INTO indent_line_approvals
       (indent_line_id, indent_id, action, from_state, to_state, qty, reason, actor_user_id, actor_name, actor_roles,
        authority, source, run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, '{}', $9, 'GOOGLE_SYNC', $10)`,
    [l.indent_line_id, l.indent_id, e.action, e.from, e.to, e.qty, e.reason, SYSTEM_NAME, e.authority, `FMS_CLOSE:${runId}`],
  );
}

/**
 * The indent settles as after a line decision (settleIndentAfterLineDecisions) with the system as decider:
 * PENDING_APPROVAL with no line still awaiting the HOD and at least one approved line -> APPROVED.
 */
async function settleIndent(tx: Queryable, indentId: number, runId: string, actor: AuditActor): Promise<boolean> {
  const h = await txQueryOne<{ status: string; indent_no: string; pending: number; approved: number }>(
    tx,
    `SELECT h.status, h.indent_no, b.pending_hod_line_count::int AS pending, b.approved_line_count::int AS approved
       FROM purchase_indent_headers h JOIN v_indent_header_balance b ON b.indent_id = h.id WHERE h.id = $1`,
    [indentId],
  );
  let approved = false;
  if (h && h.status === 'PENDING_APPROVAL' && Number(h.pending) === 0 && Number(h.approved) > 0) {
    await tx.query(
      `UPDATE purchase_indent_headers
          SET status = 'APPROVED', approved_at = now(), approved_by = NULL,
              rejected_at = NULL, rejected_by = NULL, rejection_reason = NULL, updated_at = now()
        WHERE id = $1`,
      [indentId],
    );
    await tx.query(
      `INSERT INTO indent_approvals (indent_id, action, actor_user_id, reason, from_status, to_status, actor_name, actor_roles, authority)
       VALUES ($1, 'APPROVE', NULL, $2, 'PENDING_APPROVAL', 'APPROVED', $3, '{}', $4)`,
      [indentId, FMS_APPROVAL_REASON, SYSTEM_NAME, SYSTEM_AUTHORITY],
    );
    await auditIn(tx, {
      actor, action: 'APPROVE', entity: 'purchase_indent', entityId: indentId, entityLabel: h.indent_no, source: 'SYSTEM',
      before: { status: 'PENDING_APPROVAL' }, after: { status: 'APPROVED', by: 'Purchase FMS CLOSE', authority: SYSTEM_AUTHORITY, runId },
      message: FMS_APPROVAL_REASON,
    });
    approved = true;
  }
  await recomputeIndentClosure(tx, indentId);
  return approved;
}

type Outcome = 'CLOSED' | 'REOPENED' | 'CHANGED';

async function applyChange(tx: Queryable, c: PlannedChange, runId: string, actor: AuditActor): Promise<{ outcome: Outcome; approved: boolean }> {
  const l = await lockAndRead(tx, c);
  if (!l) return { outcome: 'CHANGED', approved: false };
  const label = `${l.indent_no} L${l.line_no}`;
  if (c.action === 'CLOSE') {
    const v = closeVerdict(l);
    if (v.kind !== 'CLOSE') return { outcome: 'CHANGED', approved: false };
    if (v.approve) {
      await tx.query(
        `UPDATE purchase_indent_lines
            SET approval_status = 'APPROVED', approved_qty = indent_qty, approval_decided_by = NULL, approval_decided_at = now(),
                approval_reason = $2, approval_authority = $3, approval_source = 'FMS_CLOSE', updated_at = now()
          WHERE id = $1`,
        [l.indent_line_id, FMS_APPROVAL_REASON, SYSTEM_AUTHORITY],
      );
      await history(tx, l, runId, {
        action: 'APPROVE', from: 'PENDING_HOD', to: 'APPROVED', qty: toQty(dec(l.indent_qty)), reason: FMS_APPROVAL_REASON, authority: SYSTEM_AUTHORITY,
      });
    }
    // Exactly the columns setIndentLineClosed(close=true) sets; closed_by NULL = no user closed it.
    const reason = v.closedIndent ? FMS_CLOSE_REASON_CLOSED_INDENT : FMS_CLOSE_REASON;
    await tx.query(
      `UPDATE purchase_indent_lines SET is_closed = TRUE, closed_reason = $2, closed_at = now(), closed_by = NULL, updated_at = now() WHERE id = $1`,
      [l.indent_line_id, reason],
    );
    // History quantity as setIndentLineClosed writes it: MAX(0, indent qty - ordered qty).
    const unordered = dec(l.indent_qty).minus(dec(l.ordered_qty));
    await history(tx, l, runId, {
      action: 'SHORT_CLOSE', from: 'OPEN', to: 'CLOSED', qty: toQty(unordered.greaterThan(0) ? unordered : dec(0)), reason, authority: null,
    });
    await auditIn(tx, {
      actor, action: 'CLOSE', entity: 'purchase_indent_line', entityId: l.indent_line_id, entityLabel: label, source: 'SYSTEM',
      before: { isClosed: false, approvalState: l.approval_state, orderedQty: l.ordered_qty, indentQty: l.indent_qty },
      after: {
        isClosed: true, releasedQty: v.qty, runId, fmsRow: c.fmsRow, fmsIndentNo: c.fmsIndentNo,
        ...(v.approve ? { approvalState: 'APPROVED', approvedQty: toQty(dec(l.indent_qty)), authority: SYSTEM_AUTHORITY } : {}),
      },
      message: v.approve ? `${reason}; ${FMS_APPROVAL_REASON}` : reason,
    });
    if (v.closedIndent) return { outcome: 'CLOSED', approved: false };
    const approved = v.approve ? await settleIndent(tx, l.indent_id, runId, actor) : (await recomputeIndentClosure(tx, l.indent_id), false);
    return { outcome: 'CLOSED', approved };
  }
  if (!mayReopen(l)) return { outcome: 'CHANGED', approved: false };
  // Exactly the columns setIndentLineClosed(close=false) clears. The approval stays.
  await tx.query(
    `UPDATE purchase_indent_lines SET is_closed = FALSE, closed_reason = NULL, closed_at = NULL, closed_by = NULL, updated_at = now() WHERE id = $1`,
    [l.indent_line_id],
  );
  const rel = dec(l.indent_qty).minus(dec(l.ordered_qty));
  await history(tx, l, runId, {
    action: 'REOPEN', from: 'CLOSED', to: 'OPEN', qty: toQty(rel.greaterThan(0) ? rel : dec(0)), reason: FMS_REOPEN_REASON, authority: null,
  });
  await auditIn(tx, {
    actor, action: 'REOPEN', entity: 'purchase_indent_line', entityId: l.indent_line_id, entityLabel: label, source: 'SYSTEM',
    before: { isClosed: true, closedReason: l.closed_reason }, after: { isClosed: false, runId, fmsRow: c.fmsRow },
    message: FMS_REOPEN_REASON,
  });
  // A line closed inside an already-closed indent: the indent stays as it was before the close.
  if (l.closed_reason !== FMS_CLOSE_REASON_CLOSED_INDENT) await recomputeIndentClosure(tx, l.indent_id);
  return { outcome: 'REOPENED', approved: false };
}

/* ── The run ───────────────────────────────────────────────────────────────── */

let running = false;
let lastDryRun: RunResult | null = null;

export function fmsCloseRunning(): boolean {
  return running;
}
export function lastFmsCloseDryRun(): RunResult | null {
  return lastDryRun;
}

function pushExample(ex: RunResult['examples'], key: string, r: FmsRow, note?: string): void {
  const list = ex[key] ?? (ex[key] = []);
  if (list.length < 10) list.push({ fmsRow: r.row, indentNo: r.indentNo, itemCode: r.itemCode, ...(note ? { note } : {}) });
}

export async function runFmsClose(opts: RunOptions = {}): Promise<RunResult> {
  if (running) throw new Error('A Purchase FMS CLOSE run is already in progress.');
  running = true;
  const dryRun = opts.dryRun === true;
  const actor = opts.actor ?? SYSTEM_ACTOR;
  const startedAt = new Date().toISOString();
  const runId = `${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 6)}`;
  const result: RunResult = {
    runId, dryRun, trigger: opts.trigger ?? 'MANUAL', startedAt, finishedAt: startedAt, spreadsheetId: '',
    status: 'OK', warning: null, error: null, distinctBe: {}, counts: emptyCounts(), capped: false, changes: [], examples: {},
  };
  try {
    result.spreadsheetId = opts.spreadsheetId ?? await fmsSpreadsheetId();
    const reader = await fmsReader(opts.reader);
    const parsed = parseFmsGrid(await reader.read(result.spreadsheetId));
    result.distinctBe = parsed.distinctBe;
    result.counts.fmsRows = parsed.rows.filter((r) => r.indentNo).length;
    result.counts.closeRows = parsed.rows.filter((r) => r.close).length;
    if (parsed.warning) {
      result.status = 'BLOCKED';
      result.warning = parsed.warning;
      return result;
    }
    const { matched, lines, sheetKeys, closeKeys } = await matchRows(parsed.rows);
    const plan: PlannedChange[] = [];
    const counts = result.counts;
    const plannedLines = new Set<number>();
    for (const m of matched) {
      const r = m.row;
      if (r.close) {
        if (m.reason === 'INDENT_NOT_FOUND') { counts.indentNotFound += 1; pushExample(result.examples, 'indentNotFound', r); continue; }
        if (m.reason === 'AMBIGUOUS_INDENT') { counts.ambiguousIndent += 1; pushExample(result.examples, 'ambiguousIndent', r); continue; }
        if (!m.line) { counts.lineNotFound += 1; pushExample(result.examples, 'lineNotFound', r); continue; }
        counts.matched += 1;
        const l = m.line;
        const v = closeVerdict(l);
        if (v.kind === 'ALREADY_CLOSED') {
          counts.alreadyClosed += 1;
          if (v.byFms) counts.alreadyClosedByFms += 1;
          pushExample(result.examples, 'alreadyClosed', r, v.byFms ? 'closed by Purchase FMS' : `closed: ${l.closed_reason ?? ''}`.slice(0, 80));
        } else if (v.kind === 'NOT_OPEN') {
          counts.notOpen += 1;
          pushExample(result.examples, 'notOpen', r, `indent ${l.header_status}, line ${l.approval_state}`);
        } else if (v.kind === 'FULLY_ORDERED') {
          counts.fullyOrdered += 1;
          pushExample(result.examples, 'fullyOrdered', r, `ordered ${toQty(dec(l.ordered_qty))} of ${toQty(dec(l.indent_qty))}`);
        } else if (!plannedLines.has(l.indent_line_id)) {
          plannedLines.add(l.indent_line_id);
          plan.push({
            action: 'CLOSE', indentLineId: l.indent_line_id, indentId: l.indent_id, indentNo: l.indent_no, lineNo: l.line_no,
            itemCode: l.item_code, fmsRow: r.row, fmsIndentNo: r.indentNo, qty: v.qty, approve: v.approve, closedIndent: v.closedIndent,
          });
        }
      } else if (m.line && mayReopen(m.line) && !plannedLines.has(m.line.indent_line_id)
          // A duplicated sheet row of the same indent + item still saying CLOSE keeps it closed.
          && !closeKeys.has(`${m.line.indent_id}|${m.line.item_code.trim().toUpperCase()}`)) {
        plannedLines.add(m.line.indent_line_id);
        const l = m.line;
        plan.push({
          action: 'REOPEN', indentLineId: l.indent_line_id, indentId: l.indent_id, indentNo: l.indent_no, lineNo: l.line_no,
          itemCode: l.item_code, fmsRow: r.row, fmsIndentNo: r.indentNo, qty: toQty(dec(0)), approve: false,
        });
      }
    }
    // Lines this worker closed whose indent + item is no longer in the sheet at all: kept closed (a partial
    // or rearranged sheet must not reopen anything), counted.
    for (const l of lines) {
      if (isFmsClosed(l) && !sheetKeys.has(`${l.indent_id}|${l.item_code.trim().toUpperCase()}`)) counts.fmsClosedNotInSheet += 1;
    }
    const others = await queryOne<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM purchase_indent_lines
        WHERE is_closed AND closed_by IS NULL AND closed_reason LIKE $1 AND NOT (indent_id = ANY($2::bigint[]))`,
      [`${FMS_CLOSE_REASON_PREFIX}%`, [...new Set(lines.map((l) => l.indent_id))]],
    );
    counts.fmsClosedNotInSheet += Number(others?.n ?? 0);

    const cap = Math.max(0, opts.maxChanges ?? MAX_CHANGES);
    if (plan.length > cap) {
      result.capped = true;
      counts.deferredByCap = plan.length - cap;
    }
    const todo = plan.slice(0, cap);
    if (dryRun) {
      result.changes = todo;
      counts.closedNow = todo.filter((c) => c.action === 'CLOSE').length;
      counts.approvedNow = todo.filter((c) => c.approve).length;
      counts.closedInClosedIndent = todo.filter((c) => c.closedIndent).length;
      counts.reopenedNow = todo.filter((c) => c.action === 'REOPEN').length;
      return result;
    }
    for (let i = 0; i < todo.length; i += BATCH_SIZE) {
      const batch = todo.slice(i, i + BATCH_SIZE);
      const done = await withTransaction(async (tx) => {
        const out: Array<{ c: PlannedChange; outcome: Outcome }> = [];
        for (const c of batch) {
          const r = await applyChange(tx, c, runId, actor);
          out.push({ c, outcome: r.outcome });
        }
        return out;
      });
      for (const d of done) {
        if (d.outcome === 'CHANGED') { counts.changedSinceRead += 1; continue; }
        result.changes.push(d.c);
        if (d.outcome === 'CLOSED') {
          counts.closedNow += 1;
          if (d.c.approve) counts.approvedNow += 1;
          if (d.c.closedIndent) counts.closedInClosedIndent += 1;
        } else counts.reopenedNow += 1;
      }
    }
    return result;
  } catch (err) {
    result.status = 'FAILED';
    result.error = err instanceof Error ? err.message : String(err);
    logger.error('Purchase FMS CLOSE run failed', { error: result.error });
    return result;
  } finally {
    result.finishedAt = new Date().toISOString();
    running = false;
    if (dryRun) lastDryRun = result;
    if (opts.persist ?? !dryRun) {
      const summary = { ...result, changes: result.changes.slice(0, 50) };
      await query(
        `INSERT INTO app_settings (key, value, description) VALUES ('fms_close.last_run', $1::jsonb, 'Summary of the last Purchase FMS CLOSE run (written by the worker).')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify(summary)],
      ).catch((e) => logger.warn('Could not save the Purchase FMS CLOSE run summary', { error: e instanceof Error ? e.message : String(e) }));
    }
  }
}

/** The last 50 lines this worker changed (closed / reopened), newest first. */
export async function recentFmsCloseChanges(limit = 50) {
  return query<Record<string, unknown>>(
    `SELECT a.id::int AS id, a.created_at, a.action, a.qty::text AS qty, a.run_id, a.indent_line_id::int AS indent_line_id,
            h.indent_no, il.line_no, il.item_code, il.item_description, il.is_closed, il.approval_status,
            il.approval_source
       FROM indent_line_approvals a
       JOIN purchase_indent_lines il ON il.id = a.indent_line_id
       JOIN purchase_indent_headers h ON h.id = a.indent_id
      WHERE a.run_id LIKE 'FMS_CLOSE:%' AND a.action IN ('SHORT_CLOSE', 'REOPEN')
      ORDER BY a.id DESC
      LIMIT $1`,
    [limit],
  );
}

export async function fmsClosedLineCount(): Promise<number> {
  const r = await queryOne<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM purchase_indent_lines WHERE is_closed AND closed_by IS NULL AND closed_reason LIKE $1',
    [`${FMS_CLOSE_REASON_PREFIX}%`],
  );
  return Number(r?.n ?? 0);
}
