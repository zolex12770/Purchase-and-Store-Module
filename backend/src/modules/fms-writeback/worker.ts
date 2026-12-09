/**
 * The Purchase FMS / Store GRN writer (migration 105). One pass (never two at once):
 *   1. nothing at all while fms_writeback.enabled is false (jobs stay PENDING, nothing is lost);
 *   2. claims the due PENDING jobs (one per document; repeated changes were coalesced);
 *      the financial year guard (fy.ts, migration 130): a document is written to its FY's files
 *      (fms_writeback.config financialYear / previousFiles); a document of any other FY is SKIPPED
 *      (OTHER_FY) and its earlier rows are left alone; a document whose rows the ERP wrote in another
 *      file than its FY maps to now FAILS without a write;
 *   3. per spreadsheet: reads the tabs' prefill / input / extra (Purchase FMS L/M, migration 148) /
 *      status columns in ONE values.batchGet (FORMULA render: formula cells are recognised, other
 *      cells read as raw values);
 *   4. plans each document against the tab as read (plan.ts) — the cells that differ only;
 *      a full APPEND tab ('PO DATA') gets exactly the rows the pass needs added at its bottom
 *      (appendDimension) right before the write, at most maxAppendRows per pass (0 = never);
 *   5. writes every planned cell of the spreadsheet in ONE values.batchUpdate (USER_ENTERED);
 *   6. reads the written rows back (stored values, FORMULA render): every written cell must read as planned and
 *      every row must still carry its document's key. A wrong key means rows moved during the write:
 *      the writer switches itself OFF and the audit log names the rows to check.
 *   7. DONE (with rows/cells/notes) and the ledger of written rows updated; a draft or a cancelled
 *      document the ERP never wrote is SKIPPED. Errors: retried with backoff (1, 2, 5, 10, 30, 60 min;
 *      Google's quota answer 429 in 2 minutes without using an attempt); after 8 attempts,
 *      or an error retrying cannot fix, the job is FAILED and waits for "Retry failed".
 * Never: a formula cell, a column outside the tab's input, status and extra columns, an extra-column cell
 * holding a value typed in the sheet, inserting or deleting rows (rows are only ever added at the bottom
 * of a full APPEND tab, step 4).
 */
import { query, queryOne } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { env } from '../../config/env.js';
import { matches, isBlankCell } from '../sheet-writeback/cells.js';
import { fmsClient, a1Tab, type Cell, type FmsSheetsClient } from './client.js';
import { isEnabled, readConfig, setEnabled, spreadsheetRefusal, configuredSpreadsheetIds } from './config.js';
import { project, tabSpecs, TAB_OF, colIndex, colLetter, type DocType, type Projection, type TabKey, type TabSpec } from './projection.js';
import { buildGrid, planDocument, readRanges, rowCols, keyOfCells, type DocPlan, type LedgerRow, type TabGrid } from './plan.js';
import { targetOf } from './fy.js';

export const MAX_ATTEMPTS = 8;
const BACKOFF_MIN = [1, 2, 5, 10, 30, 60];
const CLAIM_LIMIT = 50;

export interface Job { id: number; doc_type: DocType; doc_id: number; doc_no: string | null; attempts: number }

export interface PassResult {
  skipped?: string;
  claimed: number;
  done: number;
  skippedDocs: number;
  failed: number;
  retrying: number;
  cellsWritten: number;
  newRows: number;
  /** Rows added at the bottom of full APPEND tabs (migration 130). */
  rowsAdded: number;
  requests: number;
  alarm?: string;
  errors: string[];
}

async function ledgerOf(docType: DocType, docId: number, tab: TabKey): Promise<LedgerRow[]> {
  return query<LedgerRow>(
    `SELECT row_key, cells, sheet_row, state, spreadsheet_id
       FROM fms_writeback_rows WHERE doc_type = $1 AND doc_id = $2 AND tab = $3 ORDER BY id`,
    [docType, docId, tab],
  );
}

/** Reads the tabs of one spreadsheet (one request) into grids. */
export async function readGrids(client: FmsSheetsClient, spreadsheetId: string, specs: TabSpec[]): Promise<Map<TabKey, TabGrid>> {
  const plan = specs.map((spec) => ({ spec, ranges: readRanges(spec, a1Tab) }));
  const all = plan.flatMap((p) => p.ranges.map((r) => r.range));
  const values = await client.batchGet(spreadsheetId, all, 'FORMULA');
  const out = new Map<TabKey, TabGrid>();
  let i = 0;
  for (const p of plan) {
    const parts = p.ranges.map((r) => ({ startCol: r.startCol, startRow: r.startRow, answeredRange: values.ranges?.[i], values: values[i++] ?? [] }));
    out.set(p.spec.key, buildGrid(p.spec, parts));
  }
  return out;
}

const cellRange = (spec: TabSpec, row: number, col: string) => `${a1Tab(spec.tab)}!${col}${row}`;

function backoffMinutes(attempts: number): number {
  return BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] ?? 60;
}

async function settleFailure(job: Job, error: string, opts: { transient?: boolean; permanent?: boolean }): Promise<'FAILED' | 'RETRY'> {
  const attempts = opts.transient ? job.attempts : job.attempts + 1;
  const failed = opts.permanent || attempts >= MAX_ATTEMPTS;
  await query(
    `UPDATE fms_writeback_queue
        SET status = $2, attempts = $3, last_error = $4, next_attempt_at = now() + make_interval(mins => $5)
      WHERE id = $1 AND status = 'PENDING'`,
    [job.id, failed ? 'FAILED' : 'PENDING', attempts, error.slice(0, 1000), opts.transient ? 2 : backoffMinutes(attempts)],
  );
  return failed ? 'FAILED' : 'RETRY';
}

/**
 * Marks the job DONE/SKIPPED — unless a newer change arrived meanwhile (the open job then has more
 * events than were claimed, and stays PENDING so the newer state is written next pass).
 */
async function settleDone(job: Job & { events: number }, status: 'DONE' | 'SKIPPED', result: unknown): Promise<void> {
  await query(
    `UPDATE fms_writeback_queue
        SET status = CASE WHEN events = $4 THEN $2 ELSE 'PENDING' END,
            done_at = CASE WHEN events = $4 THEN now() ELSE NULL END,
            last_error = NULL, result = $3::jsonb
      WHERE id = $1 AND status = 'PENDING'`,
    [job.id, status, JSON.stringify(result), job.events],
  );
}

/** The rows of a document as written, with the spreadsheet they are in (the FY guard's evidence). */
async function saveLedger(p: Projection, tab: TabKey, plan: DocPlan, spreadsheetId: string): Promise<void> {
  for (const l of plan.ledger) {
    await query(
      `INSERT INTO fms_writeback_rows (doc_type, doc_id, tab, row_key, cells, sheet_row, state, spreadsheet_id, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, now())
       ON CONFLICT (doc_type, doc_id, tab, row_key) DO UPDATE
         SET cells = EXCLUDED.cells, sheet_row = EXCLUDED.sheet_row, state = EXCLUDED.state,
             spreadsheet_id = EXCLUDED.spreadsheet_id, updated_at = now()`,
      [p.docType, p.docId, tab, l.row_key, JSON.stringify(l.cells), l.sheet_row, l.state, spreadsheetId],
    );
  }
}

/* ── one pass ───────────────────────────────────────────────────────────── */

let running: Promise<PassResult> | null = null;

export function runFmsWritebackPass(opts: { client?: FmsSheetsClient; actor?: AuditActor; force?: boolean } = {}): Promise<PassResult> {
  if (running) return running;
  running = pass(opts).finally(() => { running = null; });
  return running;
}

async function pass(opts: { client?: FmsSheetsClient; actor?: AuditActor }): Promise<PassResult> {
  const result: PassResult = { claimed: 0, done: 0, skippedDocs: 0, failed: 0, retrying: 0, cellsWritten: 0, newRows: 0, rowsAdded: 0, requests: 0, errors: [] };
  if (!(await isEnabled())) { result.skipped = 'The Purchase FMS / Store GRN write-back is OFF (fms_writeback.enabled).'; return result; }
  const cfg = await readConfig();
  const specs = tabSpecs(cfg);
  const client = opts.client ?? fmsClient();
  const actor = opts.actor ?? SYSTEM_ACTOR;

  const jobs = await query<Job & { events: number }>(
    `UPDATE fms_writeback_queue SET started_at = now()
      WHERE id IN (SELECT id FROM fms_writeback_queue WHERE status = 'PENDING' AND next_attempt_at <= now()
                    ORDER BY id LIMIT ${CLAIM_LIMIT})
      RETURNING id, doc_type, doc_id, doc_no, attempts, events`,
  );
  result.claimed = jobs.length;
  if (jobs.length === 0) return result;
  jobs.sort((a, b) => Number(a.id) - Number(b.id));

  // the documents, projected now, each with the file of its financial year (fy.ts)
  const work: Array<{ job: Job & { events: number }; p: Projection; tab: TabKey; spreadsheetId: string; fy: string | null; ledger: LedgerRow[] }> = [];
  for (const job of jobs) {
    const p = await project(job.doc_type, Number(job.doc_id));
    if (!p.erpIssued) {
      await settleDone(job, 'SKIPPED', { reason: 'sheet-owned document (created_by is empty): never written back' });
      result.skippedDocs += 1;
      continue;
    }
    const tab = TAB_OF[job.doc_type];
    const ledger = await ledgerOf(p.docType, p.docId, tab);
    const target = targetOf(cfg, specs[tab].spreadsheet, p, ledger);
    if (target.kind === 'SKIP') {
      await settleDone(job, 'SKIPPED', target.result);
      result.skippedDocs += 1;
      continue;
    }
    if (target.kind === 'FAIL') {
      result.errors.push(`${p.docNo ?? job.doc_no ?? `${job.doc_type} ${job.doc_id}`}: ${target.message}`);
      await tally(result, await settleFailure(job, target.message, { permanent: true }));
      continue;
    }
    work.push({ job, p, tab, spreadsheetId: target.spreadsheetId, fy: target.financialYear, ledger });
  }

  // one spreadsheet at a time: the current FY's Purchase FMS, its Store GRN, then earlier years' files
  const order = configuredSpreadsheetIds(cfg);
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const files = [...new Set(work.map((w) => w.spreadsheetId))].sort((a, b) => rank(a) - rank(b));
  for (const spreadsheetId of files) {
    const mine = work.filter((w) => w.spreadsheetId === spreadsheetId);
    const refusal = spreadsheetRefusal(spreadsheetId);
    if (refusal) {
      for (const w of mine) await tally(result, await settleFailure(w.job, refusal, { permanent: true }));
      result.errors.push(refusal);
      continue;
    }
    const tabs = [...new Set(mine.map((w) => w.tab))].map((k) => specs[k]);
    // a full APPEND tab may grow at its bottom, when this client can add rows (migration 130)
    const growable = !!client.appendRows && cfg.maxAppendRows > 0 && tabs.some((t) => t.mode === 'APPEND');
    let grids: Map<TabKey, TabGrid>;
    try {
      // read, check the new rows, write, read back (+ the tab's sheetId and the added rows when it may
      // grow): room for all of them first, so the rate limit never makes the write wait after the free
      // rows were read (the teams type into those rows)
      await client.reserve?.(growable ? 6 : 4);
      result.requests += 1;
      grids = await readGrids(client, spreadsheetId, tabs);
    } catch (err) {
      const msg = `Reading the spreadsheet failed: ${errText(err)}`;
      result.errors.push(msg);
      for (const w of mine) await tally(result, await settleFailure(w.job, msg, { transient: isQuotaError(err) }));
      continue;
    }
    for (const spec of tabs) grids.get(spec.key)!.appendCap = growable && spec.mode === 'APPEND' ? cfg.maxAppendRows : 0;

    // plan every document against the tabs as read
    const planned: Array<{ w: (typeof mine)[number]; plan: DocPlan }> = [];
    for (const w of mine) {
      const grid = grids.get(w.tab)!;
      let plan: DocPlan;
      try {
        plan = planDocument(grid, w.p, w.ledger, cfg.cancelMarker);
      } catch (err) {
        await tally(result, await settleFailure(w.job, `Planning failed: ${errText(err)}`, {}));
        continue;
      }
      if (plan.error) {
        result.errors.push(`${w.p.docNo}: ${plan.error}`);
        await tally(result, await settleFailure(w.job, plan.error, { permanent: plan.permanent, transient: plan.transient }));
        continue;
      }
      if (plan.skipped) {
        await settleDone(w.job, 'SKIPPED', { reason: plan.skipped });
        result.skippedDocs += 1;
        continue;
      }
      planned.push({ w, plan });
    }

    // The rows new lines take are the rows the teams type into next: read them again just before the
    // write; a document whose new row was typed into meanwhile (any column the ERP writes, the URS
    // columns L/M included) is left for the next pass. Rows after the grid's end are not there yet
    // (nobody can type into them, and Google refuses to read them).
    const inGrid = (spec: TabSpec, rows: number[]) => {
      const end = grids.get(spec.key)!.gridRows;
      return end === undefined ? rows : rows.filter((r) => r <= end);
    };
    const withNew = planned.filter(({ w, plan }) => inGrid(specs[w.tab], plan.newRowList).length > 0);
    if (withNew.length > 0) {
      let fresh: Map<string, Map<number, Map<string, Cell>>>;
      try {
        result.requests += 1;
        fresh = await readRowRanges(client, spreadsheetId, withNew.flatMap(({ w, plan }) => {
          const spec = specs[w.tab];
          const span = rowCols(spec).map(colIndex);
          return inGrid(spec, plan.newRowList).map((row) => ({ spec, row, from: colLetter(Math.min(...span)), to: colLetter(Math.max(...span)) }));
        }));
      } catch (err) {
        const msg = `Checking the new rows before the write failed: ${errText(err)}`;
        result.errors.push(msg);
        for (const { w } of planned) await tally(result, await settleFailure(w.job, msg, { transient: isQuotaError(err) }));
        continue;
      }
      for (const item of withNew) {
        const spec = specs[item.w.tab];
        const watched = rowCols(spec);
        const taken = inGrid(spec, item.plan.newRowList).filter((r) => {
          const m = fresh.get(spec.key)?.get(r) ?? new Map<string, Cell>();
          return watched.some((c) => !isBlankCell(m.get(c)));
        });
        if (taken.length === 0) continue;
        planned.splice(planned.indexOf(item), 1);
        const msg = `'${spec.tab}' row ${taken.join(', ')} was typed into while the ERP was about to write ${item.w.p.docNo} there: nothing written, retried on the next pass.`;
        result.errors.push(msg);
        await tally(result, await settleFailure(item.w.job, msg, { transient: true }));
      }
    }

    // A full APPEND tab: exactly the rows the documents left need, added at its bottom immediately before
    // the write. Google answers the tab's row count: anything but the grid as read plus those rows means
    // someone added or deleted rows meanwhile, and nothing of that tab is written now (the rows added
    // stay as empty rows: the next pass takes them as free rows instead of adding more).
    for (const spec of tabs) {
      const end = grids.get(spec.key)!.gridRows;
      if (spec.mode !== 'APPEND' || end === undefined) continue;
      const onTab = planned.filter(({ w }) => w.tab === spec.key);
      const needing = onTab.filter(({ plan }) => plan.newRowList.some((r) => r > end));
      if (needing.length === 0) continue;
      const need = Math.max(...needing.flatMap(({ plan }) => plan.newRowList)) - end;
      const drop = async (items: typeof planned, msg: string, transient: boolean) => {
        result.errors.push(msg);
        for (const it of items) {
          planned.splice(planned.indexOf(it), 1);
          await tally(result, await settleFailure(it.w.job, msg, { transient }));
        }
      };
      let rowCount: number | null;
      try {
        result.requests += 1;
        ({ rowCount } = await client.appendRows!(spreadsheetId, spec.tab, need));
      } catch (err) {
        await drop(needing, `Adding ${need} row(s) at the bottom of '${spec.tab}' failed: ${errText(err)}`, isQuotaError(err));
        continue;
      }
      // (a count Google did not report is not a mismatch: the read-back of every written row's key
      // still catches rows that moved, and refusing would retry this tab for ever)
      if (rowCount !== null && rowCount !== end + need) {
        await drop(onTab, `'${spec.tab}' changed while the ERP added ${need} row(s) at its bottom (its grid had ${end} rows; now `
          + `${rowCount}, not ${end + need}): nothing written to it, retried on the next pass.`, true);
        continue;
      }
      result.rowsAdded += need;
      const docs = needing.map(({ w }) => w.p.docNo ?? `${w.p.docType} ${w.p.docId}`);
      const message = `Purchase FMS / Store GRN write-back: ${need} row(s) added at the bottom of '${spec.tab}' `
        + `(rows ${end + 1}-${end + need}) for ${docs.join(', ')}.`;
      logger.info(message, { spreadsheetId, rowsAdded: need, rowCountReported: rowCount });
      await audit({
        actor, action: 'SYNC', entity: 'fms_writeback', entityLabel: spec.tab,
        after: { spreadsheetId, tab: spec.tab, rowsAdded: need, gridRowsBefore: end, gridRowsAfter: rowCount, documents: docs },
        message,
      });
    }

    const writes = planned.flatMap(({ w, plan }) => plan.writes.map((c) => ({ spec: specs[w.tab], ...c })));
    if (writes.length > 0) {
      // The ledger first: if the write lands but its confirmation is lost (timeout, failed read-back),
      // the next pass still knows these rows are the ERP's (a later cancel then marks them). Clearing
      // entries are saved only after the read-back, so a failed clear is retried.
      for (const { w, plan } of planned) {
        await saveLedger(w.p, w.tab, { ...plan, ledger: plan.ledger.filter((l) => l.state !== 'CLEARED') }, spreadsheetId);
      }
      try {
        result.requests += 1;
        await client.batchUpdate(spreadsheetId, writes.map((c) => ({ range: cellRange(c.spec, c.row, c.col), values: [[c.cell.write]] })));
      } catch (err) {
        const msg = `Writing to the spreadsheet failed: ${errText(err)}`;
        result.errors.push(msg);
        for (const { w } of planned) await tally(result, await settleFailure(w.job, msg, { transient: isQuotaError(err) }));
        continue;
      }
    }

    // read back: every written cell and every row's key
    const verify = planned.filter(({ plan }) => plan.writes.length > 0 || plan.rowKeys.size > 0);
    let readBack = new Map<string, Map<number, Map<string, Cell>>>();
    if (verify.length > 0 && writes.length > 0) {
      try {
        result.requests += 1;
        readBack = await readRows(client, spreadsheetId, verify.map(({ w, plan }) => ({ spec: specs[w.tab], plan })));
      } catch (err) {
        const msg = `Reading the written rows back failed: ${errText(err)}`;
        result.errors.push(msg);
        for (const { w } of planned) await tally(result, await settleFailure(w.job, msg, { transient: isQuotaError(err) }));
        continue;
      }
    }

    for (const { w, plan } of planned) {
      const spec = specs[w.tab];
      if (plan.writes.length > 0) {
        const rows = readBack.get(spec.key)!;
        const wrongCells = plan.writes.filter((c) => !matches(rows.get(c.row)?.get(c.col), c.cell.expect));
        const movedRows = [...plan.rowKeys].filter(([row, key]) => keyOfCells(spec, rows.get(row) ?? new Map()) !== key);
        if (movedRows.length > 0) {
          const where = movedRows.map(([r]) => r).join(', ');
          const alarm = `'${spec.tab}' rows ${where} no longer carry ${w.p.docNo}'s key after the write (rows sorted, moved or typed over meanwhile). The write-back was switched OFF: check those rows, then switch it on again.`;
          result.alarm = alarm;
          await setEnabled(false, null);
          await audit({
            actor, action: 'SYNC_TOGGLE', entity: 'fms_writeback', entityLabel: spec.tab,
            before: { enabled: true }, after: { enabled: false }, message: alarm,
          });
          await tally(result, await settleFailure(w.job, alarm, { permanent: true }));
          continue;
        }
        if (wrongCells.length > 0) {
          const msg = `Read-back differs at ${wrongCells.slice(0, 5).map((c) => `${c.col}${c.row}`).join(', ')}${wrongCells.length > 5 ? ' ...' : ''}: not reported as written.`;
          await tally(result, await settleFailure(w.job, msg, {}));
          continue;
        }
      }
      await saveLedger(w.p, w.tab, plan, spreadsheetId);
      result.cellsWritten += plan.writes.length;
      result.newRows += plan.newRows;
      await settleDone(w.job, 'DONE', {
        tab: spec.tab, spreadsheetId, financialYear: w.fy, rows: [...plan.rowKeys.keys()].sort((a, b) => a - b),
        cellsWritten: plan.writes.length, newRows: plan.newRows, rowsAdded: plan.rowsAdded, notes: plan.notes.slice(0, 20),
      });
      result.done += 1;
    }
  }
  if (result.done || result.failed || result.alarm || result.rowsAdded) {
    logger.info('FMS write-back pass', { ...result, errors: result.errors.slice(0, 3) });
  }
  return result;
}

async function tally(result: PassResult, outcome: 'FAILED' | 'RETRY'): Promise<void> {
  if (outcome === 'FAILED') result.failed += 1; else result.retrying += 1;
}

/**
 * Google's quota answer (429): retried in 2 minutes without using an attempt (the quota is shared with
 * the other syncs, it frees up by itself). Every other failure (5xx, network, refused) uses an attempt
 * and backs off, so a persistent fault ends FAILED and visible instead of retrying for ever.
 */
export function isQuotaError(err: unknown): boolean {
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } } | null;
  return Number(e?.response?.status ?? e?.status ?? e?.code) === 429;
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

/**
 * Reads back every row a pass wrote or relies on (key columns + written columns), one request. FORMULA
 * render: the stored values themselves (dates as serials), without waiting for the tab's formulas to
 * recalculate (the Store GRN tab's IMPORTRANGE formulas made a computed read time out).
 */
async function readRows(
  client: FmsSheetsClient, spreadsheetId: string, items: Array<{ spec: TabSpec; plan: DocPlan }>,
): Promise<Map<string, Map<number, Map<string, Cell>>>> {
  const wanted: Array<{ spec: TabSpec; row: number; from: string; to: string }> = [];
  for (const { spec, plan } of items) {
    const rowCols = new Map<number, Set<string>>();
    for (const r of plan.rowKeys.keys()) rowCols.set(r, new Set(spec.keyCols));
    for (const c of plan.writes) (rowCols.get(c.row) ?? rowCols.set(c.row, new Set(spec.keyCols)).get(c.row)!).add(c.col);
    for (const [row, set] of rowCols) {
      const idx = [...set].map(colIndex);
      wanted.push({ spec, row, from: colLetter(Math.min(...idx)), to: colLetter(Math.max(...idx)) });
    }
  }
  return readRowRanges(client, spreadsheetId, wanted);
}

/** One request: columns from..to of each (tab, row); tab key -> row -> column -> stored value. */
async function readRowRanges(
  client: FmsSheetsClient, spreadsheetId: string, items: Array<{ spec: TabSpec; row: number; from: string; to: string }>,
): Promise<Map<string, Map<number, Map<string, Cell>>>> {
  const seen = new Set<string>();
  const wanted = items.filter((w) => { const k = `${w.spec.key}:${w.row}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const values = await client.batchGet(spreadsheetId, wanted.map((w) => `${a1Tab(w.spec.tab)}!${w.from}${w.row}:${w.to}${w.row}`), 'FORMULA');
  const out = new Map<string, Map<number, Map<string, Cell>>>();
  wanted.forEach((w, i) => {
    const m = new Map<string, Cell>();
    const row = values[i]?.[0] ?? [];
    row.forEach((v, j) => m.set(colLetter(colIndex(w.from) + j), v));
    const tabMap = out.get(w.spec.key) ?? new Map();
    tabMap.set(w.row, m);
    out.set(w.spec.key, tabMap);
  });
  return out;
}

/* ── dry run ────────────────────────────────────────────────────────────── */

export interface Preview {
  docType: DocType; docId: number; docNo: string | null; state: string; erpIssued: boolean;
  /** The document's financial year (its header's financial_year, else the FY of its date). */
  financialYear: string | null;
  /** The file it is written to; null when the financial year guard does not write it (plan says why). */
  spreadsheetId: string | null; tab: string;
  /** cells: the values per column, the extra columns (Purchase FMS L/M of a line with a URS) included. */
  lines: Array<{ label: string; key: Record<string, string>; cancelled: boolean; cells: Record<string, string> }>;
  sheetRead: boolean; readError?: string;
  plan?: { writes: Array<{ cell: string; value: string }>; newRows: number; rowsAdded: number; notes: string[]; skipped?: string; error?: string };
}

/** What the writer would do for one document: the projection and, when the sheet can be read, the planned cells. Writes nothing. */
export async function previewDocument(docType: DocType, docId: number, client?: FmsSheetsClient): Promise<Preview> {
  const cfg = await readConfig();
  const specs = tabSpecs(cfg);
  const p = await project(docType, docId);
  const tab = TAB_OF[docType];
  const spec = specs[tab];
  const ledger = await ledgerOf(docType, docId, tab);
  const target = targetOf(cfg, spec.spreadsheet, p, ledger);
  const out: Preview = {
    docType, docId, docNo: p.docNo, state: p.state, erpIssued: p.erpIssued, financialYear: p.financialYear,
    spreadsheetId: target.kind === 'WRITE' ? target.spreadsheetId : null, tab: spec.tab, sheetRead: false,
    lines: p.rows.map((r) => ({
      label: r.label, key: r.key, cancelled: !!r.cancelled,
      cells: Object.fromEntries(Object.entries({ ...r.cells, ...(r.extra ?? {}) }).map(([c, v]) => [c, v.write])),
    })),
  };
  if (target.kind !== 'WRITE') {
    // not written at all: nothing to read
    out.plan = {
      writes: [], newRows: 0, rowsAdded: 0, notes: [],
      ...(target.kind === 'SKIP' ? { skipped: target.result.message } : { error: target.message }),
    };
    return out;
  }
  try {
    const c = client ?? fmsClient();
    const grids = await readGrids(c, target.spreadsheetId, [spec]);
    const grid = grids.get(tab)!;
    grid.appendCap = spec.mode === 'APPEND' && c.appendRows ? cfg.maxAppendRows : 0;
    const plan = planDocument(grid, p, ledger, cfg.cancelMarker);
    out.sheetRead = true;
    out.plan = {
      writes: plan.writes.map((w) => ({ cell: `${w.col}${w.row}`, value: w.cell.write })),
      newRows: plan.newRows, rowsAdded: plan.rowsAdded, notes: plan.notes, skipped: plan.skipped, error: plan.error,
    };
  } catch (err) {
    out.readError = errText(err);
  }
  return out;
}

/* ── backfill ───────────────────────────────────────────────────────────── */

export interface BackfillResult { dryRun: boolean; indents: number; pos: number; grns: number; queued: number; sample: Array<{ docType: DocType; docNo: string }> }

/** Every ERP-issued Indent / PO / GRN (created_by NOT NULL); the real run only queues them. */
export async function backfill(dryRun: boolean): Promise<BackfillResult> {
  const docs = await query<{ doc_type: DocType; id: string; doc_no: string }>(
    `SELECT 'INDENT' AS doc_type, id, indent_no AS doc_no FROM purchase_indent_headers
      WHERE created_by IS NOT NULL AND indent_no NOT LIKE '%-VOID-%'
     UNION ALL SELECT 'PO', id, po_no FROM purchase_order_headers
      WHERE created_by IS NOT NULL AND po_no NOT LIKE '%-VOID-%'
     UNION ALL SELECT 'GRN', id, grn_no FROM grn_headers
      WHERE created_by IS NOT NULL AND grn_no NOT LIKE '%-VOID-%'
     ORDER BY 1, 2`,
  );
  const count = (t: DocType) => docs.filter((d) => d.doc_type === t).length;
  let queued = 0;
  if (!dryRun) {
    for (const d of docs) {
      await query('SELECT fms_writeback_enqueue($1, $2)', [d.doc_type, Number(d.id)]);
      queued += 1;
    }
  }
  return {
    dryRun, indents: count('INDENT'), pos: count('PO'), grns: count('GRN'), queued,
    sample: docs.slice(0, 200).map((d) => ({ docType: d.doc_type, docNo: d.doc_no })),
  };
}

/* ── scheduler ──────────────────────────────────────────────────────────── */

const INTERVAL_MS = 2 * 60_000;
let timer: NodeJS.Timeout | null = null;
let lastRun: { at: string; result: PassResult } | null = null;

export function fmsSchedulerStatus() {
  return { running: timer !== null, intervalMs: INTERVAL_MS, lastRun };
}

export async function fmsTick(): Promise<void> {
  try {
    if (!(await isEnabled())) return;
    const due = await queryOne<{ n: string }>(
      "SELECT count(*) AS n FROM fms_writeback_queue WHERE status = 'PENDING' AND next_attempt_at <= now()",
    );
    if (Number(due?.n ?? 0) === 0) return;
    const result = await runFmsWritebackPass();
    lastRun = { at: new Date().toISOString(), result };
  } catch (err) {
    logger.error('FMS write-back pass failed', { error: errText(err) });
  }
}

export function startFmsWritebackScheduler(): void {
  if (timer || env.NODE_ENV === 'test') return;
  timer = setInterval(() => { void fmsTick(); }, INTERVAL_MS);
  timer.unref?.();
}

export function stopFmsWritebackScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
