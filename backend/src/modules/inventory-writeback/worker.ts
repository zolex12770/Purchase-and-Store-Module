/**
 * The inventory sheet writer (migration 080): appends each ERP stock movement as a marked row to the
 * register its workbook's live-stock formula sums, reads it back, and leaves it for the inventory sync
 * to confirm (erp-rows.ts).
 *
 * One pass (never at the same time as an inventory sync or a backup; one tab at a time):
 *   1. routes the entries recorded since the last pass (routing.ts);
 *   2. claims the due entries of the workbooks switched on (a reversal only once the movement it undoes
 *      is on the sheet);
 *   3. per tab: reads the marker and item-code columns and each item's live-stock cell. An entry whose
 *      marker is already on the sheet was written before a crash: it is checked, not written again;
 *   4. reads the rows after the last used one FRESH (formulas as typed) and takes rows only after the
 *      last row anyone has typed in, never past the range the live formula counts;
 *   5. writes the typed cells of those rows only (USER_ENTERED; never a formula cell, never a new column);
 *   6. reads the rows and the live-stock cells back: every written cell must read as written, no typed
 *      cell the ERP did not write may be filled (someone typing in the row meanwhile: the workbook's
 *      write-back is switched OFF and a person checks the row), and the item's live stock must have
 *      moved by exactly the movements written (else the sheet does not count the row, and a person
 *      decides). Only then is the entry SYNCING with written_at, waiting for the sync to confirm it.
 * Failures are retried with backoff (1, 2, 5, 10, 30, 60 min; Google quota, 5xx and network errors in
 * 2 minutes without using an attempt); after 8 attempts the entry waits for "Retry".
 * The financial year (migration 130): only movements dated in the FY the workbooks hold are claimed; one
 * dated in another FY waits as NEEDS_DECISION / OTHER_FY (routing.ts) and is never written.
 * Never: editing or deleting a row, writing a formula or array column, writing a workbook not switched on.
 */
import { query } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { isBackupRunning } from '../admin/backup-service.js';
import type { InventoryCategory } from '../../domain/inventory.js';
import { activeInventorySync, runInventoryExclusive } from '../inventory/sync-engine.js';
import {
  WRITE_MODEL, chooseRows, checkRow, rowCells, isWritable,
  type MovementRow, type MovementType, type RegisterSpec,
} from '../inventory/writeback-model.js';
import { colIndex, text as cellText, num } from '../inventory/sheet-model.js';
import type { SheetCell } from '../sheet-writeback/cells.js';
import { isTransientError } from '../sheet-writeback/worker.js';
import { inventorySheetsClient, quoteTab, type Cell, type InventorySheetsClient } from './client.js';
import { readSwitches, writeGate, writeTargets, CATEGORIES_KEY } from './config.js';
import { routePendingEntries, applyStoreGrnCoverage, applyFinancialYear } from './routing.js';
import { financialYearEnd, financialYearStart } from '../../domain/financial-year.js';

export const MAX_ATTEMPTS = 8;
const BACKOFF_MIN = [1, 2, 5, 10, 30, 60];
const CLAIM_LIMIT = 100;
/** Rows read after the last used row, beyond the ones needed (a person's partly typed rows). */
const WINDOW_EXTRA = 20;

export interface TabPass {
  category: InventoryCategory;
  tab: string;
  claimed: number;
  written: number;
  recovered: number;
  failed: number;
  decisions: number;
  waiting: number;
  error?: string;
  alarm?: string;
}

export interface PassResult {
  routed: number;
  claimed: number;
  written: number;
  failed: number;
  decisions: number;
  skipped?: string;
  tabs: TabPass[];
}

interface Claimed {
  id: number; movement_type: MovementType; item_code: string; signed_qty: number; doc_no: string; line_ref: string;
  doc_date: string; details: MovementRow['details']; marker: string; category: InventoryCategory; tab: string; attempts: number;
}

/* ── settling an entry ─────────────────────────────────────────────────────── */

const backoffMinutes = (attempts: number) => BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] ?? 60;

async function markWritten(e: Claimed, spreadsheetId: string, row: number, verify: unknown): Promise<void> {
  await query(
    `UPDATE inventory_sheet_outbox
        SET status = 'SYNCING', written_at = now(), spreadsheet_id = $2, sheet_row = $3, verify = $4::jsonb,
            last_error = NULL, decision_code = NULL
      WHERE id = $1`,
    [e.id, spreadsheetId, row, JSON.stringify(verify)],
  );
}

/** `transient`: retried in `retryMinutes` (2) without using an attempt (Google quota, network, a stale row). */
async function markFailed(e: Claimed, message: string, transient: boolean, retryMinutes = 2): Promise<void> {
  const attempts = transient ? e.attempts : e.attempts + 1;
  await query(
    `UPDATE inventory_sheet_outbox
        SET status = 'FAILED', attempts = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4)
      WHERE id = $1`,
    [e.id, attempts, message.slice(0, 1000), transient ? retryMinutes : backoffMinutes(attempts)],
  );
}

async function markDecision(e: Claimed, code: string, message: string, extra: { spreadsheetId?: string; row?: number; verify?: unknown } = {}): Promise<void> {
  await query(
    `UPDATE inventory_sheet_outbox
        SET status = 'NEEDS_DECISION', decision_code = $2, last_error = $3,
            spreadsheet_id = COALESCE($4, spreadsheet_id), sheet_row = COALESCE($5, sheet_row), verify = COALESCE($6::jsonb, verify)
      WHERE id = $1`,
    [e.id, code, message.slice(0, 1000), extra.spreadsheetId ?? null, extra.row ?? null, extra.verify === undefined ? null : JSON.stringify(extra.verify)],
  );
}

/** Back to the queue without using an attempt (no free row this pass). */
async function requeue(e: Claimed, message: string): Promise<void> {
  await query(`UPDATE inventory_sheet_outbox SET status = 'PENDING', last_error = $2 WHERE id = $1`, [e.id, message]);
}

/* ── one tab ────────────────────────────────────────────────────────────────── */

const chains = new Map<string, Promise<unknown>>();
/** One pass at a time per tab, whoever starts it. */
function withTabLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  chains.set(key, next.catch(() => undefined));
  return next;
}

const blank = (v: Cell | undefined) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
/** A live-stock cell as a number (blank or text = 0, as the sheet's own arithmetic reads it). */
const liveOf = (v: Cell | undefined) => { const n = num(v); return n === null || Number.isNaN(n) ? 0 : n; };
const round4 = (n: number) => Math.round(n * 10000) / 10000;

function movementRow(e: Claimed): MovementRow {
  return {
    type: e.movement_type, marker: e.marker, itemCode: e.item_code, signedQty: Number(e.signed_qty),
    docNo: e.doc_no, lineRef: e.line_ref, docDate: String(e.doc_date).slice(0, 10), details: e.details ?? {},
  };
}

/** Switches a workbook's write-back OFF after an alarm (someone typed in a row while the ERP wrote it). */
async function switchOff(category: InventoryCategory, alarm: string, actor: AuditActor): Promise<void> {
  await query(
    `UPDATE app_settings SET value = jsonb_set(value, ARRAY[$2::text], 'false'::jsonb, true), updated_at = now() WHERE key = $1`,
    [CATEGORIES_KEY, category],
  );
  await audit({
    actor, action: 'SYNC_TOGGLE', entity: 'inventory_sheet_writeback', entityLabel: category,
    after: { [category]: false, alarm }, result: 'FAILURE',
    message: `Inventory sheet write-back to the ${category} workbook switched OFF automatically: ${alarm}`,
  }).catch(() => undefined);
  logger.error(`Inventory sheet write-back: ${category}: ${alarm}`);
}

async function writeTab(
  client: InventorySheetsClient, spreadsheetId: string, category: InventoryCategory, spec: RegisterSpec,
  entries: Claimed[], actor: AuditActor,
): Promise<TabPass> {
  const out: TabPass = { category, tab: spec.tab, claimed: entries.length, written: 0, recovered: 0, failed: 0, decisions: 0, waiting: 0 };
  const settled = new Set<number>();
  const settle = async (e: Claimed, fn: () => Promise<void>) => { await fn(); settled.add(e.id); };
  const stock = WRITE_MODEL[category].stock;
  const q = quoteTab(spec.tab);
  try {
    // Each item's live-stock row as last synced: its code and live cells are read before and after.
    const codes = [...new Set(entries.map((e) => e.item_code.trim().toUpperCase()))];
    const stockRows = new Map<string, number>(
      (await query<{ code: string; row: number }>(
        `SELECT DISTINCT ON (upper(item_code)) upper(item_code) AS code, source_row_index AS row
           FROM inventory_items
          WHERE category = $1 AND upper(item_code) = ANY($2::text[]) AND deleted_at IS NULL AND source_row_index IS NOT NULL
          ORDER BY upper(item_code), source_row_index`,
        [category, codes],
      )).map((r) => [r.code, Number(r.row)]),
    );
    const liveCodes = codes.filter((c) => stockRows.has(c));
    const liveRanges = liveCodes.flatMap((c) => [
      `${quoteTab(stock.tab)}!${stock.codeCol}${stockRows.get(c)}`, `${quoteTab(stock.tab)}!${stock.liveCol}${stockRows.get(c)}`,
    ]);
    const marker = spec.columns.marker;
    const code = spec.columns.code;
    const first = await client.read(spreadsheetId, [
      `${q}!${marker}${spec.firstRow}:${marker}`, `${q}!${code}${spec.firstRow}:${code}`, ...liveRanges,
    ], 'VALUES');
    const markerVals = first[0] ?? [];
    const codeVals = first[1] ?? [];
    let lastUsed = spec.firstRow - 1;
    const onSheet = new Map<string, number>();
    for (let i = 0; i < Math.max(markerVals.length, codeVals.length); i += 1) {
      const m = markerVals[i]?.[0];
      if (!blank(m) || !blank(codeVals[i]?.[0])) lastUsed = spec.firstRow + i;
      if (!blank(m)) onSheet.set(cellText(m), spec.firstRow + i);
    }
    const before = new Map<string, number>();
    const stale = new Set<string>();
    liveCodes.forEach((c, k) => {
      const codeCell = first[2 + 2 * k]?.[0]?.[0];
      if (cellText(codeCell).toUpperCase() !== c) { stale.add(c); return; }
      before.set(c, liveOf(first[3 + 2 * k]?.[0]?.[0]));
    });

    // Entries whose item's live-stock row moved since the last sync wait for the next sync.
    const recovered: Array<{ e: Claimed; row: number }> = [];
    const todo: Claimed[] = [];
    for (const e of entries) {
      const c = e.item_code.trim().toUpperCase();
      const row = onSheet.get(e.marker);
      if (row !== undefined) { recovered.push({ e, row }); continue; }
      if (!stockRows.has(c) || stale.has(c)) {
        await settle(e, () => markFailed(e, `The live-stock tab '${stock.tab.trim()}' no longer shows ${e.item_code} on the row the last inventory sync found; written after the next sync.`, true, 10));
        out.failed += 1;
        continue;
      }
      todo.push(e);
    }

    const planned: Array<{ e: Claimed; row: number; cells: Map<string, SheetCell> }> = [];
    if (todo.length > 0) {
      // Fresh read of the rows after the last used one, formulas as typed.
      const start = lastUsed + 1;
      const end = start + todo.length + WINDOW_EXTRA - 1;
      const raw = (await client.read(spreadsheetId, [`${q}!A${start}:${spec.lastCol}${end}`], 'FORMULA'))[0] ?? [];
      const window = Array.from({ length: end - start + 1 }, (_, i) => raw[i] ?? []);
      const choice = chooseRows(spec, window, start, todo.length);
      todo.forEach((e, i) => {
        if (i < choice.rows.length) planned.push({ e, row: choice.rows[i]!, cells: rowCells(spec, movementRow(e), choice.monthHasFormula[i]!) });
      });
      for (const e of todo.slice(choice.rows.length)) {
        if (choice.blocked) {
          await settle(e, () => markDecision(e, 'TAB_FULL', `Not written: ${choice.blocked}`));
          out.decisions += 1;
        } else {
          await settle(e, () => requeue(e, 'Waiting for a free row (someone is typing below the last row); written at the next pass.'));
          out.waiting += 1;
        }
      }
      if (planned.length > 0) {
        await client.write(spreadsheetId, planned.flatMap((p) =>
          [...p.cells].map(([col, cell]) => ({ range: `${q}!${col}${p.row}`, value: cell.write }))));
      }
    }

    // Read back the rows and the live-stock cells.
    const rows = [...planned.map((p) => p.row), ...recovered.map((r) => r.row)];
    if (rows.length === 0) return out;
    const back = await client.read(spreadsheetId, [
      ...rows.map((r) => `${q}!A${r}:${spec.lastCol}${r}`),
      ...liveCodes.map((c) => `${quoteTab(stock.tab)}!${stock.liveCol}${stockRows.get(c)}`),
    ], 'VALUES');
    const rowBack = new Map(rows.map((r, i) => [r, back[i]?.[0] ?? []]));
    const after = new Map(liveCodes.map((c, k) => [c, liveOf(back[rows.length + k]?.[0]?.[0])]));

    const ok: typeof planned = [];
    let alarm: string | null = null;
    for (const p of planned) {
      const check = checkRow(spec, p.row, p.cells, rowBack.get(p.row) ?? []);
      if (check.intruded.length > 0) {
        alarm = `row ${p.row} of '${spec.tab.trim()}' was typed in while the ERP wrote ${p.e.marker} (${check.intruded.slice(0, 3).join('; ')}). Check the row.`;
        await settle(p.e, () => markDecision(p.e, 'CONCURRENT_EDIT', `Written to row ${p.row}, but ${alarm}`, { spreadsheetId, row: p.row }));
        out.decisions += 1;
      } else if (check.wrong.length > 0) {
        await settle(p.e, () => markFailed(p.e, `Read-back of row ${p.row} differs: ${check.wrong.slice(0, 3).join('; ')}.`, false));
        out.failed += 1;
      } else {
        ok.push(p);
      }
    }
    // A row written before a crash: its marker, item and quantity must still read as the ERP's.
    for (const r of recovered) {
      const got = rowBack.get(r.row) ?? [];
      const qtyCol = colIndex(spec.columns.qty);
      const expected = spec.kind === 'SIGNED' ? Number(r.e.signed_qty) : Math.abs(Number(r.e.signed_qty));
      const same = cellText(got[colIndex(spec.columns.code)]).toUpperCase() === r.e.item_code.trim().toUpperCase() &&
        Math.abs((num(got[qtyCol]) ?? Number.NaN) - expected) < 0.0001;
      if (same) {
        await settle(r.e, () => markWritten(r.e, spreadsheetId, r.row, { recovered: true, row: r.row }));
        out.recovered += 1;
      } else {
        await settle(r.e, () => markDecision(r.e, 'ROW_EDITED_ON_SHEET',
          `${r.e.marker} is on row ${r.row}, but the row no longer shows ${r.e.item_code} ${expected}.`, { spreadsheetId, row: r.row }));
        out.decisions += 1;
      }
    }
    // The item's live stock must have moved by exactly what was written: else the sheet does not count the row.
    const byItem = new Map<string, typeof ok>();
    for (const p of ok) {
      const c = p.e.item_code.trim().toUpperCase();
      byItem.set(c, [...(byItem.get(c) ?? []), p]);
    }
    for (const [c, list] of byItem) {
      const expected = round4(list.reduce((a, p) => a + Number(p.e.signed_qty), 0));
      const moved = round4((after.get(c) ?? 0) - (before.get(c) ?? 0));
      const live = { cell: `${stock.tab.trim()}!${stock.liveCol}${stockRows.get(c)}`, before: before.get(c) ?? null, after: after.get(c) ?? null };
      for (const p of list) {
        const verify = { row: p.row, cells: Object.fromEntries([...p.cells].map(([col, cell]) => [col, cell.write])), live };
        if (Math.abs(moved - expected) < 0.001) {
          await settle(p.e, () => markWritten(p.e, spreadsheetId, p.row, verify));
          out.written += 1;
        } else {
          await settle(p.e, () => markDecision(p.e, 'SHEET_DID_NOT_COUNT',
            `Written to row ${p.row}, but the live stock ${live.cell} went from ${live.before} to ${live.after} (expected a change of ${expected}): ` +
            'the sheet does not count the row (its formula, month or range). Fix the sheet, then retry; the ERP keeps the movement meanwhile.',
            { spreadsheetId, row: p.row, verify }));
          out.decisions += 1;
        }
      }
    }
    if (alarm) {
      out.alarm = alarm;
      await switchOff(category, alarm, actor);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const transient = isTransientError(err);
    for (const e of entries.filter((x) => !settled.has(x.id))) {
      await markFailed(e, msg, transient);
      out.failed += 1;
    }
    out.error = msg;
    logger.warn(`Inventory sheet write-back: ${category} '${spec.tab.trim()}': ${msg}`);
  } finally {
    // No claimed entry is ever left SYNCING without a written row.
    for (const e of entries.filter((x) => !settled.has(x.id))) {
      await markFailed(e, 'Interrupted before it was settled; retried.', true).catch(() => undefined);
    }
  }
  return out;
}

/* ── one pass ───────────────────────────────────────────────────────────────── */

/**
 * A reversal waits for the movement it undoes; when that one cannot be written, neither can it. An original
 * parked as a POSSIBLE_DUPLICATE is only waiting for a person (it may still be confirmed or written), so its
 * reversal keeps waiting too instead of being parked for good (review of 3-Dec; the claim below already
 * holds a reversal back until its original is on the sheet).
 */
async function cascadeDecisions(): Promise<void> {
  await query(
    `UPDATE inventory_sheet_outbox r
        SET status = 'NEEDS_DECISION', decision_code = 'ORIGINAL_NOT_ON_SHEET',
            last_error = 'It undoes ' || o.marker || ', which is not on the sheet (' || COALESCE(o.last_error, o.decision_code, '') || ').'
       FROM inventory_sheet_outbox o
      WHERE r.reverses_id = o.id AND r.status IN ('PENDING', 'FAILED') AND o.status = 'NEEDS_DECISION'
        AND o.decision_code IS DISTINCT FROM 'POSSIBLE_DUPLICATE'`,
  );
}

export async function runInventoryWritebackPass(opts: { actor?: AuditActor } = {}): Promise<PassResult> {
  const result: PassResult = { routed: 0, claimed: 0, written: 0, failed: 0, decisions: 0, tabs: [] };
  result.routed = await routePendingEntries();
  await applyStoreGrnCoverage();
  await applyFinancialYear();
  await cascadeDecisions();
  const gate = await writeGate();
  if (gate) return { ...result, skipped: gate };
  if (activeInventorySync()) return { ...result, skipped: 'An inventory sync is running; written at the next pass.' };
  if (isBackupRunning()) return { ...result, skipped: 'A backup is being written; written at the next pass.' };
  const switches = await readSwitches();
  const fy = switches.financialYear;
  if (!fy) return { ...result, skipped: switches.financialYearProblem ?? 'inventory_sheet_writeback.financial_year is not a financial year.' };
  const targets = writeTargets();
  const categories = Object.keys(targets.ids).filter((c) => switches.categories[c as InventoryCategory]);
  const actor = opts.actor ?? SYSTEM_ACTOR;

  try {
    await runInventoryExclusive('inventory sheet write-back', async () => {
      const claimed = await query<Claimed>(
        `UPDATE inventory_sheet_outbox SET status = 'SYNCING', started_at = now()
          WHERE id IN (
            SELECT o.id FROM inventory_sheet_outbox o
             WHERE o.category = ANY($1::text[]) AND o.tab IS NOT NULL AND o.routed_at IS NOT NULL
               AND (o.status = 'PENDING' OR (o.status = 'FAILED' AND o.attempts < $2)) AND o.next_attempt_at <= now()
               AND o.doc_date BETWEEN $4::date AND $5::date
               AND (o.reverses_id IS NULL OR EXISTS (
                     SELECT 1 FROM inventory_sheet_outbox x
                      WHERE x.id = o.reverses_id AND (x.status = 'CONFIRMED' OR (x.status = 'SYNCING' AND x.written_at IS NOT NULL))))
             ORDER BY o.id LIMIT $3)
          RETURNING id, movement_type, item_code, signed_qty::float8 AS signed_qty, doc_no, line_ref, doc_date::text AS doc_date,
                    details, marker, category, tab, attempts`,
        [categories, MAX_ATTEMPTS, CLAIM_LIMIT, financialYearStart(fy), financialYearEnd(fy)],
      );
      result.claimed = claimed.length;
      if (claimed.length === 0) return;
      const client = await inventorySheetsClient(targets.ids);
      const groups = new Map<string, Claimed[]>();
      for (const e of claimed.sort((a, b) => Number(a.id) - Number(b.id))) {
        const k = `${e.category}\u0000${e.tab}`;
        groups.set(k, [...(groups.get(k) ?? []), { ...e, id: Number(e.id), attempts: Number(e.attempts) }]);
      }
      for (const [k, entries] of groups) {
        const [category, tab] = k.split('\u0000') as [InventoryCategory, string];
        const m = WRITE_MODEL[category];
        const spec = [m.outward, m.inward, m.adjustment].find((r) => r.tab === tab);
        const spreadsheetId = targets.ids[category]!;
        if (!spec || !isWritable(spec)) {
          for (const e of entries) await markDecision(e, 'TAB_NOT_WRITABLE', `'${tab}' is not a register the ERP writes.`);
          continue;
        }
        const pass = await withTabLock(`${spreadsheetId}\u0000${tab}`, () => writeTab(client, spreadsheetId, category, spec, entries, actor));
        result.tabs.push(pass);
        result.written += pass.written + pass.recovered;
        result.failed += pass.failed;
        result.decisions += pass.decisions;
      }
    });
  } catch (err) {
    if ((err as { code?: string }).code === 'SYNC_RUNNING') return { ...result, skipped: 'An inventory sync is running; written at the next pass.' };
    throw err;
  }

  if (result.written > 0 || result.failed > 0 || result.decisions > 0) {
    await audit({
      actor, action: 'EXPORT', entity: 'inventory_sheet_writeback', entityLabel: 'Inventory workbooks',
      after: { tabs: result.tabs },
      result: result.failed === 0 && result.decisions === 0 ? 'SUCCESS' : result.written > 0 ? 'PARTIAL' : 'FAILURE',
      message: `Inventory sheet write-back: ${result.written} movement(s) written and read back` +
        `${result.failed ? `, ${result.failed} failed (retried)` : ''}${result.decisions ? `, ${result.decisions} wait for a decision` : ''}: ` +
        result.tabs.map((t) => `${t.category} '${t.tab.trim()}' ${t.written + t.recovered}/${t.claimed}`).join('; ') + '.',
    }).catch(() => undefined);
  }
  return result;
}

/* ── scheduler ──────────────────────────────────────────────────────────────── */

export const INVENTORY_WRITEBACK_INTERVAL_MS = 60_000;
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastPass: { at: string; result: PassResult | null; error: string | null } | null = null;

export async function inventoryWritebackTick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    lastPass = { at: new Date().toISOString(), result: await runInventoryWritebackPass(), error: null };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    lastPass = { at: new Date().toISOString(), result: null, error };
    logger.warn('Inventory sheet write-back pass failed', { error });
  } finally {
    running = false;
  }
}

export function inventoryWritebackSchedulerStatus() {
  return { started: timer !== null, running, intervalSeconds: INVENTORY_WRITEBACK_INTERVAL_MS / 1000, lastPass };
}

export async function startInventoryWritebackScheduler(): Promise<void> {
  if (timer) return;
  // An entry a stopped server left SYNCING without a written row is retried; if the write landed,
  // the next pass finds its marker on the sheet and does not write it again.
  await query(
    `UPDATE inventory_sheet_outbox SET status = 'PENDING', last_error = 'Interrupted (the server stopped during the write); retried.'
      WHERE status = 'SYNCING' AND written_at IS NULL`,
  ).catch(() => undefined);
  timer = setInterval(() => { void inventoryWritebackTick(); }, INVENTORY_WRITEBACK_INTERVAL_MS);
  timer.unref?.();
  const gate = await writeGate().catch((err) => (err instanceof Error ? err.message : String(err)));
  logger.info(`Inventory sheet write-back: checking every ${INVENTORY_WRITEBACK_INTERVAL_MS / 1000} s; ${gate ?? 'writing is ON'}.`);
}

export function stopInventoryWritebackScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

