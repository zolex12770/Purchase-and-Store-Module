/**
 * Relink correction: undoes, link by link, the PO-to-indent re-linking another tool made
 * on production on 2026-11-29 (audit rows 12869 and 12872, "Waterfall Reallocation & Line
 * Reconciliation", 13:17-13:18 IST, no before/after values recorded).
 *
 * That run deleted every po_indent_sources row of 208 indents' item groups and re-inserted
 * them by a waterfall: each PO line's FULL po_qty poured over the item's indent lines in
 * line order, the remainder on the last line. One sheet row of the business sheet's
 * 'Purchase Order' tab orders one indent line, so a PO line split over several lines, or
 * a quantity no PO row carries, has no source behind it.
 *
 * The reviewer's per-link decisions (KEEP / REVERT / UNCERTAIN) are made outside the ERP
 * from the before/after copies and the sheet; only REVERT changes are sent here. Each
 * change names the link (PO line, indent line), the value the link must have now
 * (expectedQty, null = absent) and the value to restore (targetQty, null = remove), with
 * the previous row's id and created_at when the row is re-created.
 *
 *   - The dry run (default) lists every change with its PO and indent references, its
 *     status, and the ordered/pending quantity of each indent line before and after.
 *   - APPLY  : the link is exactly at expectedQty, the PO line and indent line exist, belong
 *              to the named indent and carry the same item.
 *     ALREADY_DONE : the link is already at targetQty (a re-run changes nothing).
 *     DRIFTED: the link has neither value: someone changed it since the review. Not touched.
 *     INVALID: references do not exist or do not agree. Not touched.
 *   - Applying needs the typed confirmation and the dry run's selectionHash (409 when the
 *     figures moved in between). Only APPLY rows are written, in one transaction, with one
 *     audit row per change carrying the before and after values, plus one summary row.
 * Nothing else is touched: PO and indent quantities, statuses, GRNs and stock stay as they are.
 */
import { createHash, randomUUID } from 'node:crypto';
import { txQuery, type Queryable } from '../../db/index.js';
import { dec, toQty } from '../../domain/money.js';
import { ConflictError } from '../../core/errors.js';
import { auditIn, type AuditActor } from '../../core/audit.js';

export const RELINK_CONFIRM = 'RESTORE INDENT LINKS';

export interface RelinkChange {
  poLineId: number;
  indentLineId: number;
  indentId: number;
  /** The consumed_qty the link must have now; null = the link must be absent. */
  expectedQty: string | null;
  /** The consumed_qty to restore; null = remove the link. */
  targetQty: string | null;
  /** Previous row id and created_at, used when the link is re-created (id only if still free). */
  restoreId?: number | null;
  restoreCreatedAt?: string | null;
  evidence: string;
}

export type RelinkStatus = 'APPLY' | 'ALREADY_DONE' | 'DRIFTED' | 'INVALID';

export interface RelinkPlanRow {
  poLineId: number;
  indentLineId: number;
  indentId: number;
  poNo: string | null;
  poLineNo: number | null;
  poStatus: string | null;
  poItemCode: string | null;
  indentNo: string | null;
  indentLineNo: number | null;
  indentItemCode: string | null;
  indentQty: string | null;
  currentId: number | null;
  currentQty: string | null;
  expectedQty: string | null;
  targetQty: string | null;
  action: 'INSERT' | 'UPDATE' | 'DELETE' | null;
  status: RelinkStatus;
  reason: string;
  evidence: string;
  restoreId: number | null;
  restoreCreatedAt: string | null;
}

export interface RelinkLineEffect {
  indentLineId: number;
  indentNo: string;
  lineNo: number;
  itemCode: string;
  indentStatus: string;
  indentQty: string;
  orderedNow: string;
  pendingNow: string;
  orderedAfter: string;
  pendingAfter: string;
}

export interface RelinkPlan {
  rows: RelinkPlanRow[];
  lines: RelinkLineEffect[];
  totals: Record<RelinkStatus, number> & { changes: number; pendingNow: string; pendingAfter: string };
  selectionHash: string;
}

const same = (a: string | null, b: string | null): boolean =>
  a === null || b === null ? a === b : dec(a).minus(dec(b)).abs().lessThan('0.00005');

const keyOf = (po: number, il: number) => `${po}:${il}`;

/** Reads the current state of every named link and decides what applying would do. Read-only. */
export async function planRelinks(q: Queryable, changes: RelinkChange[]): Promise<RelinkPlan> {
  const poIds = [...new Set(changes.map((c) => c.poLineId))];
  const ilIds = [...new Set(changes.map((c) => c.indentLineId))];
  const cur = await txQuery<{ id: string; po_line_id: string; indent_line_id: string; indent_id: string; qty: string }>(
    q,
    `SELECT s.id, s.po_line_id, s.indent_line_id, s.indent_id, s.consumed_qty::text AS qty
       FROM po_indent_sources s
      WHERE s.po_line_id = ANY($1::bigint[]) AND s.indent_line_id = ANY($2::bigint[])`,
    [poIds, ilIds],
  );
  const curMap = new Map(cur.map((r) => [keyOf(Number(r.po_line_id), Number(r.indent_line_id)), r]));
  const pols = await txQuery<{ id: string; line_no: number; item_id: string; item_code: string; po_no: string; status: string }>(
    q,
    `SELECT l.id, l.line_no, l.item_id, l.item_code, h.po_no, h.status
       FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id
      WHERE l.id = ANY($1::bigint[])`,
    [poIds],
  );
  const polMap = new Map(pols.map((r) => [Number(r.id), r]));
  const ils = await txQuery<{ id: string; indent_id: string; line_no: number; item_id: string; item_code: string; indent_qty: string; indent_no: string; status: string }>(
    q,
    `SELECT l.id, l.indent_id, l.line_no, l.item_id, l.item_code, l.indent_qty::text AS indent_qty, h.indent_no, h.status
       FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
      WHERE l.id = ANY($1::bigint[])`,
    [ilIds],
  );
  const ilMap = new Map(ils.map((r) => [Number(r.id), r]));

  const seen = new Set<string>();
  const rows: RelinkPlanRow[] = changes.map((c) => {
    const k = keyOf(c.poLineId, c.indentLineId);
    const pl = polMap.get(c.poLineId);
    const il = ilMap.get(c.indentLineId);
    const now = curMap.get(k);
    const currentQty = now ? toQty(now.qty) : null;
    const expectedQty = c.expectedQty === null ? null : toQty(c.expectedQty);
    const targetQty = c.targetQty === null ? null : toQty(c.targetQty);
    const base: RelinkPlanRow = {
      poLineId: c.poLineId,
      indentLineId: c.indentLineId,
      indentId: c.indentId,
      poNo: pl?.po_no ?? null,
      poLineNo: pl?.line_no ?? null,
      poStatus: pl?.status ?? null,
      poItemCode: pl?.item_code ?? null,
      indentNo: il?.indent_no ?? null,
      indentLineNo: il?.line_no ?? null,
      indentItemCode: il?.item_code ?? null,
      indentQty: il ? toQty(il.indent_qty) : null,
      currentId: now ? Number(now.id) : null,
      currentQty,
      expectedQty,
      targetQty,
      action: null,
      status: 'APPLY',
      reason: '',
      evidence: c.evidence,
      restoreId: c.restoreId ?? null,
      restoreCreatedAt: c.restoreCreatedAt ?? null,
    };
    const invalid = (reason: string): RelinkPlanRow => ({ ...base, status: 'INVALID', reason });
    if (seen.has(k)) return invalid('The same link is named twice in this request.');
    seen.add(k);
    if (!pl) return invalid(`PO line ${c.poLineId} does not exist.`);
    if (!il) return invalid(`Indent line ${c.indentLineId} does not exist.`);
    if (Number(il.indent_id) !== c.indentId) return invalid(`Indent line ${c.indentLineId} belongs to indent ${il.indent_id}, not ${c.indentId}.`);
    if (String(pl.item_id) !== String(il.item_id)) return invalid(`PO line item ${pl.item_code} differs from indent line item ${il.item_code}.`);
    if (expectedQty === null && targetQty === null) return invalid('Nothing to change: expected and target are both absent.');
    if (targetQty !== null && !dec(targetQty).greaterThan(0)) return invalid('A restored link needs a positive quantity.');
    if (now && Number(now.indent_id) !== c.indentId) return invalid(`The link names indent ${now.indent_id}, not ${c.indentId}.`);
    if (same(currentQty, targetQty)) return { ...base, status: 'ALREADY_DONE', reason: 'The link already has the value to restore.' };
    if (!same(currentQty, expectedQty)) {
      return { ...base, status: 'DRIFTED', reason: `The link is ${currentQty ?? 'absent'}, expected ${expectedQty ?? 'absent'}: changed since the review; not touched.` };
    }
    const action = currentQty === null ? 'INSERT' : targetQty === null ? 'DELETE' : 'UPDATE';
    return { ...base, action, reason: `${currentQty ?? 'absent'} -> ${targetQty ?? 'removed'}` };
  });

  // Ordered / pending quantity of every affected indent line, now and after applying.
  const affected = [...new Set(rows.filter((r) => r.indentQty !== null).map((r) => r.indentLineId))];
  const ordered = await txQuery<{ indent_line_id: string; q: string }>(
    q,
    `SELECT s.indent_line_id, COALESCE(SUM(s.consumed_qty), 0)::text AS q
       FROM po_indent_sources s
       JOIN purchase_order_lines l ON l.id = s.po_line_id
       JOIN purchase_order_headers h ON h.id = l.po_id
      WHERE s.indent_line_id = ANY($1::bigint[]) AND h.status <> 'CANCELLED'
      GROUP BY s.indent_line_id`,
    [affected],
  );
  const orderedNow = new Map(ordered.map((r) => [Number(r.indent_line_id), dec(r.q)]));
  const orderedAfter = new Map(orderedNow);
  for (const r of rows) {
    if (r.status !== 'APPLY' || r.poStatus === 'CANCELLED') continue;
    const delta = dec(r.targetQty ?? 0).minus(dec(r.currentQty ?? 0));
    orderedAfter.set(r.indentLineId, (orderedAfter.get(r.indentLineId) ?? dec(0)).plus(delta));
  }
  const pend = (iq: string, o: ReturnType<typeof dec>) => {
    const p = dec(iq).minus(o);
    return p.greaterThan(0) ? p : dec(0);
  };
  let pendingNow = dec(0);
  let pendingAfter = dec(0);
  const lines: RelinkLineEffect[] = affected.sort((x, y) => x - y).map((id) => {
    const il = ilMap.get(id)!;
    const on = orderedNow.get(id) ?? dec(0);
    const oa = orderedAfter.get(id) ?? dec(0);
    const pn = pend(il.indent_qty, on);
    const pa = pend(il.indent_qty, oa);
    pendingNow = pendingNow.plus(pn);
    pendingAfter = pendingAfter.plus(pa);
    return {
      indentLineId: id,
      indentNo: il.indent_no,
      lineNo: il.line_no,
      itemCode: il.item_code,
      indentStatus: il.status,
      indentQty: toQty(il.indent_qty),
      orderedNow: toQty(on),
      pendingNow: toQty(pn),
      orderedAfter: toQty(oa),
      pendingAfter: toQty(pa),
    };
  });

  const totals = { changes: rows.length, APPLY: 0, ALREADY_DONE: 0, DRIFTED: 0, INVALID: 0, pendingNow: toQty(pendingNow), pendingAfter: toQty(pendingAfter) };
  for (const r of rows) totals[r.status] += 1;
  const selectionHash = createHash('sha256')
    .update(JSON.stringify(rows.map((r) => [r.poLineId, r.indentLineId, r.indentId, r.status, r.currentQty, r.expectedQty, r.targetQty, r.restoreId, r.restoreCreatedAt])))
    .digest('hex');
  return { rows, lines, totals, selectionHash };
}

/** Applies the APPLY rows of a plan the reviewer saw (selectionHash), one audit row per change. */
export async function applyRelinks(
  tx: Queryable,
  changes: RelinkChange[],
  opts: { expectedHash: string; actor: AuditActor },
): Promise<{ plan: RelinkPlan; runId: string; written: number }> {
  // Hold the link table still between the check and the writes.
  await tx.query('LOCK TABLE po_indent_sources IN SHARE ROW EXCLUSIVE MODE');
  const plan = await planRelinks(tx, changes);
  if (plan.selectionHash !== opts.expectedHash) {
    throw ConflictError('The links changed since the dry run (selectionHash differs). Nothing was written; run the dry run again.');
  }
  const runId = `RELINK-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
  let written = 0;
  for (const r of plan.rows) {
    if (r.status !== 'APPLY') continue;
    const label = `${r.poNo} L${r.poLineNo} -> ${r.indentNo} L${r.indentLineNo}`;
    const ref = { poLineId: r.poLineId, indentLineId: r.indentLineId, indentId: r.indentId, poNo: r.poNo, poLineNo: r.poLineNo, indentNo: r.indentNo, indentLineNo: r.indentLineNo, itemCode: r.indentItemCode };
    let before: unknown = null;
    let after: unknown = null;
    let entityId: number | null = r.currentId;
    let action: 'DELETE' | 'UPDATE' | 'RESTORE';
    if (r.action === 'DELETE') {
      const del = await txQuery<{ id: string; qty: string; created_at: string }>(
        tx,
        `DELETE FROM po_indent_sources WHERE po_line_id = $1 AND indent_line_id = $2
         RETURNING id, consumed_qty::text AS qty, created_at`,
        [r.poLineId, r.indentLineId],
      );
      before = { ...ref, id: Number(del[0].id), consumedQty: toQty(del[0].qty), createdAt: del[0].created_at };
      action = 'DELETE';
    } else if (r.action === 'UPDATE') {
      const upd = await txQuery<{ id: string; created_at: string }>(
        tx,
        `UPDATE po_indent_sources SET consumed_qty = $3 WHERE po_line_id = $1 AND indent_line_id = $2 RETURNING id, created_at`,
        [r.poLineId, r.indentLineId, r.targetQty],
      );
      before = { ...ref, id: Number(upd[0].id), consumedQty: r.currentQty };
      after = { ...ref, id: Number(upd[0].id), consumedQty: r.targetQty };
      action = 'UPDATE';
    } else {
      const free = r.restoreId !== null
        && (await txQuery(tx, 'SELECT 1 FROM po_indent_sources WHERE id = $1', [r.restoreId])).length === 0;
      const ins = await txQuery<{ id: string; created_at: string }>(
        tx,
        free
          ? `INSERT INTO po_indent_sources (id, po_line_id, indent_line_id, indent_id, consumed_qty, created_at)
             VALUES ($5, $1, $2, $3, $4, COALESCE($6::timestamptz, now())) RETURNING id, created_at`
          : `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty, created_at)
             VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now())) RETURNING id, created_at`,
        free
          ? [r.poLineId, r.indentLineId, r.indentId, r.targetQty, r.restoreId, r.restoreCreatedAt]
          : [r.poLineId, r.indentLineId, r.indentId, r.targetQty, r.restoreCreatedAt],
      );
      entityId = Number(ins[0].id);
      after = { ...ref, id: entityId, consumedQty: r.targetQty, createdAt: ins[0].created_at, restoredOriginalId: free };
      action = 'RESTORE';
    }
    await auditIn(tx, {
      actor: opts.actor,
      action,
      entity: 'po_indent_sources',
      entityId,
      entityLabel: label,
      before,
      after,
      message: `Relink correction ${runId} (2026-11-29 waterfall re-linking, audit 12869/12872): ${r.evidence}`.slice(0, 2000),
    });
    written += 1;
  }
  await auditIn(tx, {
    actor: opts.actor,
    action: 'SYNC_REPAIR',
    entity: 'relink_correction',
    entityLabel: runId,
    after: { runId, selectionHash: plan.selectionHash, totals: plan.totals, written },
    message: `Relink correction ${runId}: ${written} link change(s) written; ${plan.totals.ALREADY_DONE} already done, `
      + `${plan.totals.DRIFTED} drifted and ${plan.totals.INVALID} invalid left untouched. Pending on the affected indent lines `
      + `${plan.totals.pendingNow} -> ${plan.totals.pendingAfter}.`,
  });
  return { plan, runId, written };
}
