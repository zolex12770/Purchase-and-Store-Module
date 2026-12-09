/**
 * The rows the ERP wrote into an inventory workbook (migration 080), as the inventory sync reads them.
 *
 * Owner rule (2-Dec-2026): rows carrying the ERP marker are never imported as sheet movements; they
 * CONFIRM their outbox entry. Only a confirmed entry stops being added to the sheet figure
 * (erp-pending.ts), so a movement counts once on each side:
 *   - a counted marked row that matches its entry (item, signed quantity, workbook, tab) -> CONFIRMED,
 *     unless the item's live stock on the sheet demonstrably leaves the ERP's rows out (a live formula
 *     that stops at a month or a row): then its entry NEEDS_DECISION and the ERP keeps the movement;
 *   - a marked row whose item or quantity was changed on the sheet -> quarantined (ERP_ROW_EDITED),
 *     its entry NEEDS_DECISION; a marker no entry knows -> quarantined (ERP_REF_UNKNOWN);
 *   - a marked row the sheet does not count (month, date, item not listed) -> its entry NEEDS_DECISION;
 *   - a confirmed or written entry whose row is no longer on the sheet -> NEEDS_DECISION (the ERP keeps
 *     the movement until someone checks the sheet);
 *   - a receipt of an ERP GRN that cannot be written (RM 'GRN Inward' / General 'GRN Register' mirror the
 *     store GRN master) is confirmed when the store's own register shows that GRN number, item and quantity.
 */
import { txQuery, type Queryable } from '../../db/index.js';
import type { InventoryCategory } from '../../domain/inventory.js';
import {
  candidate, numberDuplicateKeys, EXCLUSION_TEXT,
  type MarkedRecord, type MovementParse, type QuarantineCandidate,
} from './sheet-model.js';
import { WRITE_MODEL, isWritable } from './writeback-model.js';

export interface ErpRowsSummary {
  /** Marked rows read and counted by the sheet. */
  seen: number;
  confirmed: number;
  confirmedByGrnNo: number;
  /** Written and read back by the ERP into a register this run could not read (its layout changed). */
  confirmedWritten: number;
  unknown: number;
  edited: number;
  notCounted: number;
  removed: number;
  /** Rows of entries waiting for a person's decision (left as they are). */
  held: number;
}

export interface TabRead {
  tab: string;
  kind: 'MOVEMENT' | 'ADJUSTMENT';
  parse: MovementParse;
  /** False when the tab was not applied (its layout changed): nothing is judged from it. */
  applied: boolean;
}

interface Entry {
  id: string; marker: string; status: string; item_code: string; qty: number; category: string | null; tab: string | null;
  sheet_row: number | null; doc_no: string; confirmed_via: string | null;
}

export const emptyErpRows = (): ErpRowsSummary => ({
  seen: 0, confirmed: 0, confirmedByGrnNo: 0, confirmedWritten: 0, unknown: 0, edited: 0, notCounted: 0, removed: 0, held: 0,
});

const norm = (s: string) => s.replace(/\s+/g, '').toUpperCase();

/**
 * Confirms, flags and quarantines as described above; returns the quarantine candidates to add to
 * the run's (they are never imported) and the summary. `readAt`: when the sheet was read; an entry
 * written before then must be on it.
 */
export async function confirmErpRows(
  tx: Queryable,
  category: InventoryCategory,
  spreadsheetId: string,
  tabs: TabRead[],
  ctx: {
    readAt: Date;
    runId: string;
    /** Whether the sheet's live stock of a code includes the ERP's rows (null: cannot tell). */
    counted?: (codeKey: string) => boolean | null;
  },
): Promise<{ summary: ErpRowsSummary; quarantine: QuarantineCandidate[] }> {
  const summary = emptyErpRows();
  const quarantine: QuarantineCandidate[] = [];
  const applied = tabs.filter((t) => t.applied);
  const counted: Array<{ tab: string; r: MarkedRecord }> = applied.flatMap((t) => t.parse.marked.map((r) => ({ tab: t.tab, r })));
  const notCounted = applied.flatMap((t) => t.parse.quarantine.filter((q) => q.erpMarker).map((q) => ({ tab: t.tab, q })));
  const markers = [...counted.map((c) => c.r.erpMarker), ...notCounted.map((n) => n.q.erpMarker!)];
  summary.seen = counted.length;

  const entries = markers.length === 0 ? [] : await txQuery<Entry>(
    tx,
    `SELECT id, marker, status, item_code, signed_qty::float8 AS qty, category, tab, sheet_row, doc_no, confirmed_via
       FROM inventory_sheet_outbox WHERE marker = ANY($1::text[])`,
    [markers],
  );
  const byMarker = new Map(entries.map((e) => [e.marker, e]));
  const confirm: Array<{ id: number; row: number; tab: string; via: string }> = [];
  const decide: Array<{ id: number; code: string; reason: string }> = [];

  for (const { tab, r } of counted) {
    const e = byMarker.get(r.erpMarker);
    if (!e) {
      quarantine.push(candidate(tab, r.rowNumber, 'ERP_REF_UNKNOWN', r.raw, r.code));
      summary.unknown += 1;
      continue;
    }
    const signed = r.direction === 'IN' ? r.qty : -r.qty;
    const same = e.item_code.trim().toUpperCase() === r.codeKey && Math.abs(signed - Number(e.qty)) < 0.0001 &&
      (!e.category || e.category === category) && (!e.tab || e.tab === tab);
    if (!same) {
      const what = `The sheet row shows ${r.code} ${signed}; the ERP wrote ${e.item_code} ${Number(e.qty)}` +
        `${e.tab && e.tab !== tab ? ` in '${e.tab.trim()}'` : ''}.`;
      quarantine.push(candidate(tab, r.rowNumber, 'ERP_ROW_EDITED', r.raw, r.code, `${EXCLUSION_TEXT.ERP_ROW_EDITED} ${what}`));
      if (e.status !== 'NEEDS_DECISION') {
        decide.push({ id: Number(e.id), code: 'ROW_EDITED_ON_SHEET', reason: `Row ${r.rowNumber} of '${tab.trim()}' was changed on the sheet. ${what}` });
      }
      summary.edited += 1;
      continue;
    }
    if (e.status === 'NEEDS_DECISION') {
      summary.held += 1;
      continue;
    }
    if (ctx.counted?.(r.codeKey) === false) {
      decide.push({
        id: Number(e.id), code: 'NOT_COUNTED_BY_SHEET',
        reason: `Row ${r.rowNumber} of '${tab.trim()}' is on the sheet, but the live stock of ${r.code} does not include the ERP's rows ` +
          `(sync ${ctx.runId}): its live-stock formula leaves the row out (a month or a range it does not add). Fix the sheet, then retry.`,
      });
      summary.notCounted += 1;
      continue;
    }
    if (e.status !== 'CONFIRMED' || e.sheet_row !== r.rowNumber || e.tab !== tab) confirm.push({ id: Number(e.id), row: r.rowNumber, tab, via: 'MARKER' });
    summary.confirmed += 1;
  }

  for (const { tab, q } of notCounted) {
    const e = byMarker.get(q.erpMarker!);
    if (e && e.status !== 'NEEDS_DECISION') {
      decide.push({
        id: Number(e.id), code: 'NOT_COUNTED_BY_SHEET',
        reason: `Row ${q.rowNumber} of '${tab.trim()}' is on the sheet but its live stock does not count it: ${q.reason}`,
      });
    }
    summary.notCounted += 1;
  }

  // Rows the ERP wrote that are gone (deleted or moved off the tab by someone).
  if (applied.length > 0) {
    const gone = await txQuery<{ id: string; tab: string; sheet_row: number | null }>(
      tx,
      `SELECT id, tab, sheet_row FROM inventory_sheet_outbox
        WHERE category = $1 AND tab = ANY($2::text[]) AND NOT (marker = ANY($3::text[]))
          AND ((status = 'CONFIRMED' AND confirmed_via IN ('MARKER', 'WRITTEN')) OR (status = 'SYNCING' AND written_at < $4))`,
      [category, applied.map((t) => t.tab), markers, ctx.readAt.toISOString()],
    );
    for (const g of gone) {
      decide.push({
        id: Number(g.id), code: 'ROW_REMOVED_FROM_SHEET',
        reason: `The row the ERP wrote ('${g.tab.trim()}' row ${g.sheet_row ?? '?'}) is no longer on the sheet (sync ${ctx.runId}). ` +
          'The ERP keeps the movement until someone checks the sheet.',
      });
      summary.removed += 1;
    }
  }

  // Review of 3-Dec (p7/inv): a register whose layout changed is not read (applied false) while the live-stock tab
  // still is. A row the writer wrote there and read back (the item's live stock moved by exactly its quantity,
  // worker.ts) is in the live figure read now: it is confirmed as WRITTEN, or the sheet figure and the ERP would
  // both count it. Once the register reads again, its marker is checked like any other (gone -> decision).
  const blocked = tabs.filter((t) => !t.applied).map((t) => t.tab);
  if (blocked.length > 0) {
    const written = await txQuery<{ id: string; tab: string; sheet_row: number | null }>(
      tx,
      `SELECT id, tab, sheet_row FROM inventory_sheet_outbox
        WHERE category = $1 AND tab = ANY($2::text[]) AND status = 'SYNCING' AND written_at IS NOT NULL AND written_at < $3`,
      [category, blocked, ctx.readAt.toISOString()],
    );
    for (const w of written) {
      confirm.push({ id: Number(w.id), row: Number(w.sheet_row ?? 0), tab: w.tab, via: 'WRITTEN' });
      summary.confirmedWritten += 1;
    }
  }

  // ERP GRN receipts the store entered in its GRN master, which the mirror tab now shows.
  const inward = WRITE_MODEL[category].inward;
  const grnTab = isWritable(inward) ? undefined : applied.find((t) => t.tab === inward.tab);
  if (grnTab) {
    const waiting = await txQuery<Entry>(
      tx,
      `SELECT id, marker, status, item_code, signed_qty::float8 AS qty, category, tab, sheet_row, doc_no, confirmed_via
         FROM inventory_sheet_outbox
        WHERE category = $1 AND movement_type = 'GRN_RECEIPT'
          AND ((status = 'NEEDS_DECISION' AND decision_code = 'TAB_NOT_WRITABLE') OR status = 'COVERED_BY_STORE_GRN'
               OR (status = 'CONFIRMED' AND confirmed_via = 'GRN_NO'))
        ORDER BY id`,
      [category],
    );
    const used = new Set<number>();
    for (const e of waiting) {
      const k = grnTab.parse.records.findIndex((r, i) => !used.has(i) && norm(r.docNo) === norm(e.doc_no) &&
        r.codeKey === e.item_code.trim().toUpperCase() && Math.abs(r.qty - Number(e.qty)) < 0.0001);
      if (k >= 0) {
        used.add(k);
        if (e.status !== 'CONFIRMED') confirm.push({ id: Number(e.id), row: grnTab.parse.records[k]!.rowNumber, tab: grnTab.tab, via: 'GRN_NO' });
        summary.confirmedByGrnNo += 1;
      } else if (e.status === 'CONFIRMED') {
        decide.push({
          id: Number(e.id), code: 'TAB_NOT_WRITABLE',
          reason: `GRN ${e.doc_no} (${e.item_code} ${Number(e.qty)}) is no longer in '${grnTab.tab.trim()}' (sync ${ctx.runId}).`,
        });
      }
    }
  }

  if (confirm.length > 0) {
    await tx.query(
      `UPDATE inventory_sheet_outbox o
          SET status = 'CONFIRMED', confirmed_at = CASE WHEN o.status = 'CONFIRMED' THEN o.confirmed_at ELSE now() END,
              confirmed_run_id = $2, confirmed_via = v.via, sheet_row = v.row, tab = v.tab, category = $3,
              spreadsheet_id = COALESCE(o.spreadsheet_id, $4), decision_code = NULL, last_error = NULL
         FROM jsonb_to_recordset($1::jsonb) AS v(id bigint, row int, tab text, via text)
        WHERE o.id = v.id`,
      [JSON.stringify(confirm), ctx.runId, category, spreadsheetId],
    );
  }
  if (decide.length > 0) {
    await tx.query(
      `UPDATE inventory_sheet_outbox o
          SET status = 'NEEDS_DECISION', decision_code = v.code, last_error = v.reason
         FROM jsonb_to_recordset($1::jsonb) AS v(id bigint, code text, reason text)
        WHERE o.id = v.id`,
      [JSON.stringify(decide)],
    );
  }
  numberDuplicateKeys(quarantine);
  return { summary, quarantine };
}

/** In / out / adjustment per item code of the marked rows the sheet counts: part of its live figure. */
export function markedTotals(tabs: TabRead[]): Map<string, { inward: number; outward: number; adjustment: number }> {
  const out = new Map<string, { inward: number; outward: number; adjustment: number }>();
  for (const t of tabs) {
    if (!t.applied) continue;
    for (const r of t.parse.marked) {
      const cur = out.get(r.codeKey) ?? { inward: 0, outward: 0, adjustment: 0 };
      if (t.kind === 'ADJUSTMENT') cur.adjustment += r.direction === 'IN' ? r.qty : -r.qty;
      else if (r.direction === 'IN') cur.inward += r.qty;
      else cur.outward += r.qty;
      out.set(r.codeKey, cur);
    }
  }
  return out;
}
