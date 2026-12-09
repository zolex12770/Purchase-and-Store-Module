/**
 * ERP -> business Google Sheet write-back worker (migration 073).
 *
 * A pass over one tab (serialised per tab for every caller: scheduler, "Write now", "Sync Now"):
 *   1. claims the due entries of the outbox (PENDING, or FAILED and due for a retry);
 *   2. reads the tab once and plans each record in its own short transaction (planners.ts): the cells
 *      of the record's own row(s) that differ, and new rows;
 *   3. reads the tab AGAIN just before writing. If any targeted row's key moved (rows inserted, deleted
 *      or sorted meanwhile) nothing is written and the pass is retried. New rows go after the last row
 *      that has anything in ANY column, so a row a person is typing (without a key yet) is never taken;
 *      a new row repeats the tab's per-row formulas (e.g. Item Master "Indent Type");
 *   4. writes whole rows per request (USER_ENTERED; text always as literal text, see cells.ts);
 *   5. reads every written row back: every written cell AND the row's key must be as expected. Only
 *      then is the record SYNCED. A wrong key after the write is an alarm: the tab's write-back is
 *      switched OFF and the audit log says which rows to check.
 * Failures stay FAILED with the reason; transient ones (Google quota, 5xx, network) are retried in
 * 2 minutes without using an attempt, others with backoff (1, 2, 5, 10, 30, 60 min); after 8 attempts,
 * or a failure retrying cannot fix, the entry waits for "Retry failed".
 * Never: clearing a tab, deleting a row, writing a formula cell or a column the ERP does not own.
 */
import { query, queryOne, withTransaction } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { sheetsClient, writebackTarget, a1Tab, type SheetsClient, type Cell } from './client.js';
import { columnLetter, matches, isBlankCell, type SheetCell } from './cells.js';
import {
  PLANNERS, PlanError, buildGrid, colOf, keyText, type Grid, type Plan, type QueueEntry, type TabPlanner,
} from './planners.js';

export const MAX_AUTO_ATTEMPTS = 8;
const BACKOFF_MIN = [1, 2, 5, 10, 30, 60];
const CLAIM_LIMIT = 200;
const RANGES_PER_WRITE = 400;

export interface TabPassResult {
  tab: string;
  claimed: number;
  records: number;
  synced: number;
  failed: number;
  rowsUpdated: number;
  rowsAppended: number;
  cellsWritten: number;
  conflicts: number;
  skipped?: string;
  error?: string;
  alarm?: string;
}

interface Group {
  key: string;
  entries: QueueEntry[];
  merged: QueueEntry;
  plan?: Plan;
  error?: string;
  permanent?: boolean;
  settled?: boolean;
  /** 1-based rows the record occupies after the write (existing + appended). */
  rows: number[];
  cells: Array<{ row: number; col: number; cell: SheetCell }>;
}

async function liveSyncOn(): Promise<boolean> {
  const row = await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'google_sync.enabled'");
  return row?.value === true || row?.value === 'true';
}

export interface TabState { sheet_name: string; is_enabled: boolean; writeback_enabled: boolean }

/**
 * ERP-owned tabs (Requisition) keep inbound sync (`is_enabled`) OFF so deleted/historical
 * sheet rows are never re-imported, while outbound ERP -> sheet write-back still runs.
 */
export const ERP_OWNED_WRITEBACK_TABS = new Set(['Requisition']);

export async function tabStates(): Promise<TabState[]> {
  return query<TabState>(
    `SELECT sheet_name, is_enabled, writeback_enabled FROM google_sheet_mappings
      WHERE sheet_name = ANY($1::text[]) ORDER BY sync_order, sheet_name`,
    [Object.keys(PLANNERS)],
  );
}

/** Whether the tab may be written now, and why not. */
export async function writeGate(tab: string): Promise<string | null> {
  const target = writebackTarget();
  if (!target.configured) return target.reason ?? 'Write-back is not configured.';
  if (!(await liveSyncOn())) return 'Live Sync is OFF (google_sync.enabled): nothing is written until it is switched on.';
  const st = (await tabStates()).find((t) => t.sheet_name === tab);
  if (!st) return `No mapping for tab "${tab}".`;
  if (!ERP_OWNED_WRITEBACK_TABS.has(tab) && !st.is_enabled) return `Live Sync for the tab "${tab}" is OFF.`;
  if (!st.writeback_enabled) return `Write-back to the tab "${tab}" is OFF.`;
  return null;
}

/* ── one pass at a time per tab, whoever starts it ────────────────────────── */

const chains = new Map<string, Promise<unknown>>();
function withTabLock<T>(tab: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(tab) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  chains.set(tab, next.catch(() => undefined));
  return next;
}

function mergeEntries(entries: QueueEntry[]): QueueEntry {
  const sorted = [...entries].sort((a, b) => a.id - b.id);
  const fields = new Set<string>();
  const old: Record<string, unknown> = {};
  for (const e of sorted) {
    for (const f of e.changed_fields ?? []) fields.add(f);
    // the oldest unsynced value of a field is what the sheet still shows
    for (const [k, v] of Object.entries(e.old_values ?? {})) if (!(k in old)) old[k] = v;
  }
  const last = sorted[sorted.length - 1]!;
  return { ...last, changed_fields: [...fields], old_values: old, record_label: sorted.map((e) => e.record_label).filter(Boolean).pop() ?? null };
}

/**
 * The template row's per-row formula re-pointed at `row`: only references to the template's own row,
 * as whole A1 tokens (not inside a word, a quoted string's letters or a sheet name), are moved.
 */
export function formulaFor(template: string, fromRow: number, row: number): string | null {
  const own = new RegExp(`(?<![A-Za-z0-9_!'"])(\\$?[A-Z]{1,3})${fromRow}(?![0-9A-Za-z_(])`, 'g');
  if (!own.test(template)) return null;
  own.lastIndex = 0;
  return template.replace(own, (_m, c: string) => `${c}${row}`);
}

/**
 * The last row that shows anything (a non-blank value in any column; 1 = only the header). Formulas
 * pre-filled below the data that show nothing (the `=if(A9="","",...)` idiom of the Item Master) do
 * not occupy a row: a new row goes into the first row after the data and keeps those formulas.
 */
function lastUsedRow(grid: Grid): number {
  for (let r = grid.values.length; r >= 2; r -= 1) {
    if ((grid.values[r - 1] ?? []).some((c) => !isBlankCell(c))) return r;
  }
  return 1;
}

const hasFormula = (grid: Grid, row: number, col: number): boolean => {
  const f = grid.formulas[row - 1]?.[col];
  return typeof f === 'string' && f.startsWith('=');
};

/** Google quota, 5xx and network errors: retrying soon can succeed, and it does not use an attempt. */
export function isTransientError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown }; message?: unknown } | null;
  const status = Number(e?.response?.status ?? e?.status ?? e?.code);
  if ([408, 429, 500, 502, 503, 504].includes(status)) return true;
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network timeout/i.test(String(e?.message ?? ''));
}

function backoffMinutes(attempts: number): number {
  return BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] ?? 60;
}

async function settle(
  group: Group, ok: boolean,
  details: { error?: string; cells?: number; verified?: boolean; transient?: boolean; permanent?: boolean },
): Promise<void> {
  if (group.settled) return;
  group.settled = true;
  const ids = group.entries.map((e) => e.id);
  if (ok) {
    await query(
      `UPDATE sheet_writeback_queue
          SET status = 'SYNCED', synced_at = now(), last_error = NULL, verified = $2, cells_written = $3,
              sheet_rows = $4::int[], conflicts = $5::jsonb
        WHERE id = ANY($1::bigint[])`,
      [ids, details.verified ?? true, details.cells ?? 0, group.rows, group.plan?.conflicts.length ? JSON.stringify(group.plan.conflicts) : null],
    );
    return;
  }
  const prev = Math.max(...group.entries.map((e) => e.attempts));
  const attempts = details.permanent ? Math.max(prev + 1, MAX_AUTO_ATTEMPTS) : details.transient ? prev : prev + 1;
  await query(
    `UPDATE sheet_writeback_queue
        SET status = 'FAILED', attempts = $2, last_error = $3, verified = FALSE,
            next_attempt_at = now() + make_interval(mins => $4)
      WHERE id = ANY($1::bigint[])`,
    [ids, attempts, (details.error ?? 'failed').slice(0, 1000), details.transient ? 2 : backoffMinutes(attempts)],
  );
}

/** One pass over one tab (serialised per tab). `client` is injectable for tests. */
export function writeTab(planner: TabPlanner, opts: { client?: SheetsClient; actor?: AuditActor } = {}): Promise<TabPassResult> {
  return withTabLock(planner.tab, () => writeTabLocked(planner, opts));
}

async function writeTabLocked(planner: TabPlanner, opts: { client?: SheetsClient; actor?: AuditActor }): Promise<TabPassResult> {
  const tab = planner.tab;
  const result: TabPassResult = { tab, claimed: 0, records: 0, synced: 0, failed: 0, rowsUpdated: 0, rowsAppended: 0, cellsWritten: 0, conflicts: 0 };
  const gate = await writeGate(tab);
  if (gate) { result.skipped = gate; return result; }
  lastPassAt.set(tab, Date.now());

  const claimed = await query<QueueEntry>(
    `UPDATE sheet_writeback_queue SET status = 'SYNCING', started_at = now()
      WHERE id IN (
        SELECT id FROM sheet_writeback_queue
         WHERE tab = $1 AND next_attempt_at <= now()
           AND (status = 'PENDING' OR (status = 'FAILED' AND attempts < $2))
         ORDER BY id LIMIT $3)
      RETURNING id, tab, record_key, record_label, changed_fields, old_values, attempts`,
    [tab, MAX_AUTO_ATTEMPTS, CLAIM_LIMIT],
  );
  result.claimed = claimed.length;
  if (claimed.length === 0) return result;
  recentPasses.push(Date.now());

  const byKey = new Map<string, QueueEntry[]>();
  for (const e of claimed) {
    const list = byKey.get(e.record_key) ?? [];
    list.push({ ...e, id: Number(e.id), attempts: Number(e.attempts), changed_fields: e.changed_fields ?? [], old_values: e.old_values ?? {} });
    byKey.set(e.record_key, list);
  }
  const groups: Group[] = [...byKey.entries()].map(([key, entries]) => ({ key, entries, merged: mergeEntries(entries), rows: [], cells: [] }));
  result.records = groups.length;

  try {
    const client = opts.client ?? await sheetsClient();
    const grid = buildGrid(tab, await client.readTab(tab));

    // Plan each record in its own short transaction: one record's error never fails the others.
    for (const g of groups) {
      try {
        g.plan = await withTransaction((tx) => planner.plan(tx, grid, g.merged));
      } catch (err) {
        g.error = err instanceof Error ? err.message : String(err);
        g.permanent = err instanceof PlanError ? err.permanent : false;
      }
    }
    for (const g of groups.filter((x) => x.error)) {
      await settle(g, false, { error: g.error, permanent: g.permanent });
      result.failed += 1;
    }
    const live = groups.filter((g) => g.plan && !g.error);
    const keyCol = colOf(grid, planner.keyHeaders);
    for (const g of live.filter((x) => x.plan!.appends.length > 0 && keyCol < 0)) {
      g.error = `The tab has no "${planner.keyHeaders[0]}" column: a new row cannot be placed safely.`;
      await settle(g, false, { error: g.error, permanent: true });
      result.failed += 1;
    }
    const toWrite = live.filter((g) => !g.error && (g.plan!.writes.length > 0 || g.plan!.appends.length > 0));
    // Records whose rows already show the ERP's values: nothing to write, verified by the read.
    for (const g of live.filter((x) => !x.error && !toWrite.includes(x))) {
      g.rows.push(...g.plan!.rows);
      await settle(g, true, { cells: 0, verified: true });
      result.synced += 1;
      result.conflicts += g.plan!.conflicts.length;
    }

    if (toWrite.length > 0) {
      // Fresh read just before writing: rows must still be where they were planned.
      const fresh = buildGrid(tab, await client.readTab(tab));
      const moved: string[] = [];
      for (const g of toWrite) {
        for (const [row, k] of g.plan!.rowKeys) {
          if (keyText(fresh.values[row - 1]?.[k.col]) !== k.key) moved.push(`row ${row} (expected "${k.key}")`);
        }
      }
      if (moved.length > 0) {
        const msg = `TAB_CHANGED: rows of "${tab}" moved while writing (${moved.slice(0, 3).join(', ')}${moved.length > 3 ? ' ...' : ''}); nothing was written, retried shortly.`;
        for (const g of toWrite) { await settle(g, false, { error: msg, transient: true }); result.failed += 1; }
        result.error = msg;
      } else {
        await writeAndVerify(tab, planner, client, grid, fresh, keyCol, toWrite, result, opts.actor);
      }
    }
  } catch (err) {
    const msg = `${err instanceof Error ? err.message : String(err)}`;
    const transient = isTransientError(err);
    for (const g of groups.filter((x) => !x.settled)) {
      await settle(g, false, { error: msg, transient });
      result.failed += 1;
    }
    result.error = msg;
    logger.warn(`Sheet write-back: ${tab}: ${msg}`);
  } finally {
    // No claimed entry is ever left SYNCING (the import would wait for it).
    for (const g of groups.filter((x) => !x.settled)) {
      await settle(g, false, { error: g.error ?? 'Interrupted before it was settled; retried.', transient: true }).catch(() => undefined);
    }
  }

  if (result.cellsWritten > 0 || result.failed > 0) {
    const conflicts = groups.flatMap((g) => (g.plan?.conflicts ?? []).map((c) => ({ record: g.merged.record_label ?? g.key, ...c })));
    await audit({
      actor: opts.actor ?? SYSTEM_ACTOR,
      action: 'EXPORT',
      entity: 'google_sheet_writeback',
      entityLabel: `Business sheet tab ${tab}`,
      after: {
        records: result.records, synced: result.synced, failed: result.failed, rowsUpdated: result.rowsUpdated,
        rowsAppended: result.rowsAppended, cellsWritten: result.cellsWritten,
        ...(conflicts.length ? { conflicts: conflicts.slice(0, 50) } : {}),
        ...(result.alarm ? { alarm: result.alarm } : {}),
      },
      result: result.failed === 0 ? 'SUCCESS' : result.synced > 0 ? 'PARTIAL' : 'FAILURE',
      message: `Write-back to "${tab}": ${result.synced} record(s) written and verified (${result.rowsUpdated} row(s) updated, ` +
        `${result.rowsAppended} appended)${result.failed ? `, ${result.failed} failed${result.error ? ` (${result.error.slice(0, 200)})` : ''}` : ''}` +
        `${conflicts.length ? `; ${conflicts.length} field(s) differ in the sheet (kept in the entry; see Conflicts)` : ''}.`,
    }).catch(() => undefined);
  }
  return result;
}

async function writeAndVerify(
  tab: string, planner: TabPlanner, client: SheetsClient, grid: Grid, fresh: Grid, keyCol: number,
  groups: Group[], result: TabPassResult, actor?: AuditActor,
): Promise<void> {
  // New rows go after the last row that has anything in any column, in either read.
  const appendsWanted = groups.reduce((n, g) => n + g.plan!.appends.length, 0);
  const lastRow = Math.max(lastUsedRow(grid), lastUsedRow(fresh));
  if (appendsWanted > 0) {
    const needed = lastRow + appendsWanted - fresh.rowCount;
    if (needed > 0) await client.extendRows(tab, needed + 50);
  }
  // Next serial number for new rows ("Sr. no").
  const serialCol = planner.serialHeader ? colOf(fresh, [planner.serialHeader]) : -1;
  let serial = 0;
  if (serialCol >= 0) {
    for (let r = 2; r <= fresh.values.length; r += 1) {
      const n = Number(fresh.values[r - 1]?.[serialCol]);
      if (Number.isFinite(n) && n > serial) serial = n;
    }
  }
  // Per-row formula columns to repeat on new rows: a column counts only when the last (up to 3)
  // keyed rows all hold the SAME formula relative to their own row (one formula a person typed into
  // the last row is not a column convention, and never replaces an ERP value).
  const keyed: number[] = [];
  for (let r = fresh.values.length; r >= 2 && keyed.length < 3; r -= 1) if (!isBlankCell(fresh.values[r - 1]?.[keyCol])) keyed.push(r);
  const templateRow = keyed[0] ?? 1;
  const formulaCols = new Map<number, string>();
  if (keyed.length > 0) {
    (fresh.formulas[templateRow - 1] ?? []).forEach((f, c) => {
      if (typeof f !== 'string' || !f.startsWith('=')) return;
      const shape = formulaFor(f, templateRow, 0);
      if (shape === null) return;
      const same = keyed.every((r) => {
        const g = fresh.formulas[r - 1]?.[c];
        return typeof g === 'string' && formulaFor(g, r, 0) === shape;
      });
      if (same) formulaCols.set(c, f);
    });
  }
  // The last row WITH A KEY is re-checked after the write (a row inserted above during the write
  // would push it down and slide a person's row into the new rows' place).
  const anchorRow = templateRow;
  const anchorKey = anchorRow >= 2 ? keyText(fresh.values[anchorRow - 1]?.[keyCol]) : '';

  // Build whole-row update lists (a row never spans two requests).
  const rowsOut: Array<Array<{ range: string; values: string[][] }>> = [];
  const newRows: Array<{ row: number; written: Set<number>; g: Group }> = [];
  let nextRow = lastRow + 1;
  for (const g of groups) {
    const byRow = new Map<number, Array<{ range: string; values: string[][] }>>();
    for (const w of g.plan!.writes) {
      const list = byRow.get(w.row) ?? [];
      list.push({ range: `${a1Tab(tab)}!${columnLetter(w.col)}${w.row}`, values: [[w.cell.write]] });
      byRow.set(w.row, list);
      g.cells.push({ row: w.row, col: w.col, cell: w.cell });
    }
    g.rows.push(...g.plan!.rows);
    for (const cells of g.plan!.appends) {
      const row = nextRow++;
      if (serialCol >= 0 && !cells.has(serialCol)) {
        serial += 1;
        cells.set(serialCol, { write: String(serial), expect: { kind: 'num', v: serial } });
      }
      const list: Array<{ range: string; values: string[][] }> = [];
      // the key cell first
      const ordered = [...cells.entries()].sort(([a], [b]) => (a === keyCol ? -1 : b === keyCol ? 1 : a - b));
      for (const [c, cell] of ordered) {
        if (formulaCols.has(c)) continue; // the column is a per-row formula: the formula is repeated instead
        if (hasFormula(fresh, row, c)) continue; // a formula pre-filled in that cell is kept
        list.push({ range: `${a1Tab(tab)}!${columnLetter(c)}${row}`, values: [[cell.write]] });
        g.cells.push({ row, col: c, cell });
      }
      for (const [c, f] of formulaCols) {
        if (hasFormula(fresh, row, c)) continue; // already pre-filled
        const nf = formulaFor(f, templateRow, row);
        if (nf) list.push({ range: `${a1Tab(tab)}!${columnLetter(c)}${row}`, values: [[nf]] });
      }
      newRows.push({ row, written: new Set([...cells.keys()].filter((c) => !formulaCols.has(c))), g });
      byRow.set(row, list);
      g.rows.push(row);
      result.rowsAppended += 1;
    }
    rowsOut.push(...byRow.values());
  }
  // Chunks of whole rows.
  let chunk: Array<{ range: string; values: string[][] }> = [];
  for (const rowList of rowsOut) {
    if (chunk.length > 0 && chunk.length + rowList.length > RANGES_PER_WRITE) { await client.write(chunk); chunk = []; }
    chunk.push(...rowList);
  }
  if (chunk.length > 0) await client.write(chunk);
  result.cellsWritten = rowsOut.reduce((n, l) => n + l.length, 0);
  result.rowsUpdated = new Set(groups.flatMap((g) => g.plan!.writes.map((w) => w.row))).size;

  // Read back every written row; check every written cell and every existing row's key.
  const touched = [...new Set([
    ...groups.flatMap((g) => [...g.cells.map((c) => c.row), ...g.plan!.rowKeys.keys()]),
    ...(appendsWanted > 0 && anchorRow >= 2 ? [anchorRow] : []),
  ])].sort((a, b) => a - b);
  const width = Math.max(
    (fresh.values[0] ?? []).length - 1,
    ...groups.flatMap((g) => g.cells.map((c) => c.col)),
    ...groups.flatMap((g) => [...g.plan!.rowKeys.values()].map((k) => k.col)),
  );
  const readBack = new Map<number, Cell[]>();
  for (let i = 0; i < touched.length; i += 200) {
    const part = touched.slice(i, i + 200);
    const got = await client.readRanges(part.map((r) => `${a1Tab(tab)}!A${r}:${columnLetter(width)}${r}`));
    part.forEach((r, k) => readBack.set(r, got[k]?.[0] ?? []));
  }
  const alarms: string[] = [];
  const anchorMoved = appendsWanted > 0 && anchorRow >= 2 && keyText(readBack.get(anchorRow)?.[keyCol]) !== anchorKey;
  // In a new row, the TYPED columns (plain values people enter on the data rows) that were not written
  // must still be empty: anything there is a person's row that slid into the new row's place. Columns
  // filled by formulas — per-row, pre-filled, or an ARRAYFORMULA spilling a computed value into every
  // row that has a key (the Item Master's Live Stock) — are not typed and are not checked.
  const typedCols = new Set<number>();
  for (const r of keyed) {
    (fresh.formulas[r - 1] ?? []).forEach((f, c) => {
      if (!isBlankCell(f) && !(typeof f === 'string' && f.startsWith('='))) typedCols.add(c);
    });
  }
  const intruded = new Map<Group, string>();
  for (const n of newRows) {
    const got = readBack.get(n.row) ?? [];
    got.forEach((v, c) => {
      if (!typedCols.has(c) || n.written.has(c) || formulaCols.has(c) || hasFormula(fresh, n.row, c)) return;
      if (!isBlankCell(v) && !intruded.has(n.g)) intruded.set(n.g, `${columnLetter(c)}${n.row} holds "${String(v).slice(0, 40)}"`);
    });
  }
  for (const g of groups) {
    const rewritten = new Set(g.cells.map((c) => `${c.row}:${c.col}`));
    const keyWrong = [...g.plan!.rowKeys.entries()].filter(([row, k]) =>
      !rewritten.has(`${row}:${k.col}`) && keyText(readBack.get(row)?.[k.col]) !== k.key);
    if ((anchorMoved && g.plan!.appends.length > 0) || intruded.has(g)) {
      const why = anchorMoved
        ? `row ${anchorRow} no longer holds "${anchorKey}" (a row was inserted or moved above the new rows)`
        : `the new row is not empty where nothing was written (${intruded.get(g)}): a person's row may have moved into it`;
      const msg = `ROW_SHIFTED: in "${tab}", ${why}. Check rows ${anchorRow}-${anchorRow + appendsWanted + 1} in the sheet; ` +
        'write-back to this tab was switched OFF.';
      alarms.push(msg);
      await settle(g, false, { error: msg, permanent: true });
      result.failed += 1;
      continue;
    }
    if (keyWrong.length > 0) {
      const [row, k] = keyWrong[0]!;
      const msg = `ROW_SHIFTED: after the write, row ${row} of "${tab}" holds "${keyText(readBack.get(row)?.[k.col])}" instead of "${k.key}" ` +
        '(rows were moved during the write). Check this row in the sheet; write-back to this tab was switched OFF.';
      alarms.push(msg);
      await settle(g, false, { error: msg, permanent: true });
      result.failed += 1;
      continue;
    }
    const wrong = g.cells.filter((c) => !matches(readBack.get(c.row)?.[c.col], c.cell.expect));
    if (wrong.length > 0) {
      const w = wrong[0]!;
      await settle(g, false, {
        error: `Read-back mismatch at ${columnLetter(w.col)}${w.row}: wrote "${w.cell.write}", the sheet shows "${String(readBack.get(w.row)?.[w.col] ?? '')}" (${wrong.length} cell(s)).`,
      });
      result.failed += 1;
      continue;
    }
    await settle(g, true, { cells: g.cells.length, verified: true });
    result.synced += 1;
    result.conflicts += g.plan!.conflicts.length;
  }
  if (alarms.length > 0) {
    result.alarm = alarms[0];
    await query('UPDATE google_sheet_mappings SET writeback_enabled = FALSE WHERE sheet_name = $1', [tab]);
    await audit({
      actor: actor ?? SYSTEM_ACTOR, action: 'SYNC_TOGGLE', entity: 'google_sheet_writeback', entityLabel: tab,
      after: { writeback_enabled: false, alarms: alarms.slice(0, 10) }, result: 'FAILURE',
      message: `Write-back to "${tab}" switched OFF automatically: ${alarms[0]}`,
    }).catch(() => undefined);
    logger.error(`Sheet write-back: ${tab}: ${alarms[0]}`);
  }
}

/** One pass over every tab whose write-back is on (or just `tab`). */
export async function runWritebackPass(opts: { tab?: string; client?: SheetsClient; actor?: AuditActor } = {}): Promise<TabPassResult[]> {
  const out: TabPassResult[] = [];
  for (const planner of Object.values(PLANNERS)) {
    if (opts.tab && planner.tab !== opts.tab) continue;
    out.push(await writeTab(planner, opts));
  }
  return out;
}

/* ── scheduler ────────────────────────────────────────────────────────────── */

let timer: NodeJS.Timeout | null = null;
let kickTimer: NodeJS.Timeout | null = null;
let running = false;
const lastPassAt = new Map<string, number>();
export const WRITEBACK_INTERVAL_MS = 20_000;
/** A tab is passed at most this often by the scheduler and kicks (the Google read quota is shared). */
const MIN_TAB_GAP_MS = 30_000;
/** At most this many reading passes per minute across all tabs (each reads 2-3 times): about 12 reads/min. */
const MAX_PASSES_PER_MIN = 4;
const recentPasses: number[] = [];

export async function writebackTick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const planner of Object.values(PLANNERS)) {
      while (recentPasses.length && Date.now() - recentPasses[0]! > 60_000) recentPasses.shift();
      if (recentPasses.length >= MAX_PASSES_PER_MIN) break; // the rest wait for the next tick
      if (Date.now() - (lastPassAt.get(planner.tab) ?? 0) < MIN_TAB_GAP_MS) continue;
      await writeTab(planner);
    }
  } catch (err) {
    logger.warn('Sheet write-back pass failed', { error: err instanceof Error ? err.message : String(err) });
  } finally {
    running = false;
  }
}

/** Starts a pass soon after an ERP change; many changes in a burst start one pass. */
export function kickWriteback(): void {
  if (kickTimer || !timer) return;
  kickTimer = setTimeout(() => { kickTimer = null; void writebackTick(); }, 5_000);
  kickTimer.unref?.();
}

export async function startWritebackScheduler(): Promise<void> {
  if (timer) return;
  const target = writebackTarget();
  if (!target.configured) {
    logger.info(`Sheet write-back: not started (${target.reason ?? 'not configured'}).`);
    return;
  }
  // Entries left SYNCING by a stopped process are retried.
  await query(
    `UPDATE sheet_writeback_queue SET status = 'FAILED', last_error = 'Interrupted (the server stopped during the write); retried.',
            next_attempt_at = now() WHERE status = 'SYNCING'`,
  ).catch(() => undefined);
  timer = setInterval(() => { void writebackTick(); }, WRITEBACK_INTERVAL_MS);
  timer.unref?.();
  logger.info(`Sheet write-back: started (every ${WRITEBACK_INTERVAL_MS / 1000} s) to spreadsheet ${target.spreadsheetId}.`);
}

export function stopWritebackScheduler(): void {
  if (timer) clearInterval(timer);
  if (kickTimer) clearTimeout(kickTimer);
  timer = null;
  kickTimer = null;
}
