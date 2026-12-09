/**
 * Pushing queued SQL changes to the Google tabs — incrementally.
 *
 * What this replaces: previously, any changed table without an explicit row
 * mapping for a tab fell back to re-exporting that ENTIRE tab. Because `items`,
 * `users` and `lookups` are joined into almost every business tab and had no
 * such mapping, editing a single unit-of-measure rewrote roughly ten tabs
 * including all 12,461 rows of Item Master — a burst of API calls, a burst of
 * in-process query and string work, and (PGlite being in-process) a stalled ERP.
 *
 * What happens instead:
 *
 *   1. Coalesce the outbox into one set of changed keys per SQL table.
 *   2. For each affected tab, ask the database ONLY for the rows those keys
 *      touch, restricting the base tables through their indexes.
 *   3. Look each row's sheet position up in `google_db_rows` — no download.
 *   4. Skip rows whose rendered digest is unchanged.
 *   5. Send everything left, for every tab, as ONE `values.batchUpdate`.
 *
 * So 100 changes cost one API call, not 100 exports. A change whose fan-out is
 * genuinely large (renaming a UOM used by 9,000 items) is not forced through
 * this path at all: the tab is handed to the paced background job instead.
 *
 * p3-replica (2026-11-29) — what the drain also guarantees now:
 *
 *  • ROWS THAT ARE GONE LEAVE THE SHEET. A restricted query returns only rows that
 *    still exist, so a deleted record (a deleted draft, a soft-deleted item) kept
 *    its row forever — and every EDIT of a requisition, which deletes its lines
 *    and inserts them again with new ids, left the old lines behind as duplicates.
 *    Bindings now say which key component a record is (`keyPart`), so a row the
 *    index holds for a changed record but the query no longer returns is cleared;
 *    a re-inserted line takes the slot its predecessor freed.
 *
 *  • A BACKGROUND JOB NO LONGER STARVES EVERY TAB. While a full export runs, the
 *    changes to every tab it is NOT (still) writing drain as usual; only its own
 *    remaining tabs wait. (Job #68 rewrote one tab for three days while all 1,805
 *    requisitions sat in the queue, because nothing drained while a job was active.)
 *
 *  • ONE BAD ROW CANNOT BLOCK THE REST (writer.ts). Rows Google refuses are parked
 *    in `google_db_failed_rows` with Google's message, retried a few times, and
 *    listed for an operator's Retry; the rest are written. A change whose rows
 *    cannot even be rendered is retried, then dead-lettered (`attempts`).
 *
 *  • A NETWORK FAILURE IS ONLY A DELAY. DNS/timeouts/quota/5xx leave every queued
 *    change exactly as it was — no attempt counted, nothing parked or dead-lettered.
 *
 * Nothing here runs inside a business transaction, and every failure leaves the
 * outbox rows pending, so the worst case is a stale replica — never a blocked ERP.
 */
import { query, execute, withTransaction } from '../../db/index.js';
import { logger } from '../../core/logger.js';
import { BUSINESS_VIEWS, viewBySheet } from './views/index.js';
import { buildRestrictedSql, type BusinessView, type SourceBinding } from './views/types.js';
import { KEY_SEPARATOR } from './schema.js';
import { cellsOf, headerOf } from './render.js';
import { digestOf, positionsFor, nextRowNo, isDirty, rebuildFromSheet, FIRST_DATA_ROW } from './rowindex.js';
import {
  googleDbConfig, ensureGrid, listTabs, apiCallCount, classifyGoogleError, type GoogleErrorKind,
} from './client.js';
import { queueJob, activeJob, remainingSheetsOf } from './jobs.js';
import { writeRows, type RowWrite } from './writer.js';

/** Outbox rows examined per tick. Bounded so one tick is always short. */
const DEFAULT_LIMIT = 2000;

/** Changes to a running export's tables applied to the OTHER tabs, per tick. */
const PARTIAL_LIMIT = 500;

/**
 * Sheet rows one change may rewrite inline before the tab is handed to the
 * background job instead. A document edit touches a handful of rows; anything
 * in the thousands is a master-data rename, which is a bulk operation.
 */
const DEFAULT_FANOUT = 200;

/** A change whose rows cannot be rendered is tried this often, then dead-lettered. */
export const MAX_CHANGE_ATTEMPTS = 5;

/** A row Google refused is retried automatically this often, then waits for an operator. */
export const MAX_ROW_ATTEMPTS = 5;

/** Parked rows re-tried per drain. */
const ROW_RETRIES_PER_DRAIN = 20;

/** Extra calls one drain may spend isolating rows Google refused. */
const ISOLATION_BUDGET = 20;

/** Hands the event loop back so a long drain cannot stall in-process PGlite. */
const yieldLoop = () => new Promise((r) => setImmediate(r));

export interface DrainResult {
  status: 'SUCCESS' | 'PARTIAL' | 'SKIPPED' | 'FAILED';
  changes: number;
  rowsWritten: number;
  rowsUnchanged: number;
  /** Rows cleared from a sheet because their record no longer exists there. */
  rowsCleared: number;
  /** Rows Google refused this drain, now parked for retry. */
  rowsFailed: number;
  /** Changes dead-lettered this drain (their rows could not be rendered after repeated attempts). */
  deadLettered: number;
  apiCalls: number;
  sheets: string[];
  /** Tabs handed to the background export (never exported, fan-out too large, tab missing). */
  deferred: string[];
  /** Tabs a running export is still writing: their changes wait for it. */
  waitingForJob: string[];
  /** Set when the drain stopped on a failure that is not about any row (network, quota, access). */
  errorKind?: GoogleErrorKind;
  message: string;
}

interface Queued { id: number; table_name: string; row_key: string }

type SheetOutcome =
  | { kind: 'DONE' }                        // written / unchanged / parked — the change is delivered
  | { kind: 'HANDED' }                      // a full export will rewrite the tab from SQL
  | { kind: 'WAIT' }                        // cannot be done now (job running, grid growing, network)
  | { kind: 'FAILED'; error: string };      // rows could not be rendered — counts an attempt

interface SheetPlan {
  view: BusinessView;
  rows: Map<string, string[]>;              // key -> cells, current SQL state
  orphans: Map<string, number>;             // key -> row_no, held by the index but gone from SQL
}

/** Every table feeding `sheet`, from the declared bindings. */
function tablesOf(view: BusinessView): Set<string> {
  return new Set(view.sources.map((s) => s.table));
}

function sheetsFedBy(table: string): BusinessView[] {
  return BUSINESS_VIEWS.filter((v) => v.sources.some((s) => s.table === table));
}

/** Numeric-aware ordering of composite keys, so re-inserted lines keep their document order. */
function compareKeys(a: string, b: string): number {
  const pa = a.split(KEY_SEPARATOR); const pb = b.split(KEY_SEPARATOR);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? ''; const y = pb[i] ?? '';
    const nx = Number(x); const ny = Number(y);
    const c = x !== '' && y !== '' && Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y);
    if (c !== 0) return c;
  }
  return 0;
}

/** Index entries of `sheet` that belong to the changed records of one binding. */
async function claimedBy(sheet: string, binding: SourceBinding, keys: string[]): Promise<{ row_key: string; row_no: number }[]> {
  if (binding.keyPart === undefined) return [];
  if (binding.keyPart === 'ALL') {
    return query('SELECT row_key, row_no FROM google_db_rows WHERE sheet_name = $1', [sheet]);
  }
  const params: unknown[] = [sheet, binding.keyPart + 1, keys];
  const fixed = Object.entries(binding.keyFixed ?? {}).map(([part, value]) => {
    params.push(Number(part) + 1, value);
    return ` AND split_part(row_key, chr(31), $${params.length - 1}) = $${params.length}`;
  }).join('');
  return query(
    `SELECT row_key, row_no FROM google_db_rows
      WHERE sheet_name = $1 AND split_part(row_key, chr(31), $2) = ANY($3::text[])${fixed}`,
    params,
  );
}

/**
 * Hands a tab to the background export. `inPlace` (a change that fanned out past
 * the inline limit on a tab that is completely exported) asks for an IN-PLACE
 * refresh: the job re-reads the tab in bounded pages and rewrites only the rows
 * whose digest changed, at the positions the row index holds — the tab is never
 * cleared. (A fan-out used to clear and rewrite the whole tab: one sign-in on
 * 29-Nov emptied Requisition and History & Audit until the export caught up.)
 *
 * WAIT — the change stays queued — when another kind of job holds the queue, or
 * when the running export has already FINISHED this tab: handing it over then
 * would mark the change delivered although nothing would ever write it.
 */
async function handToExport(sheet: string, why: string, inPlace = false): Promise<SheetOutcome> {
  const job = await queueJob('FULL_EXPORT', [sheet], undefined, `queued automatically: ${why}`, { inPlace });
  if (job.kind !== 'FULL_EXPORT') return { kind: 'WAIT' };
  if (!(job.sheets.length === 0 || job.sheets.includes(sheet))) return { kind: 'WAIT' };
  const finished = ((job.detail as { completedSheets?: unknown } | undefined)?.completedSheets ?? []) as unknown[];
  if (Array.isArray(finished) && finished.map(String).includes(sheet)) return { kind: 'WAIT' };
  return { kind: 'HANDED' };
}

/** Synthetic changes that re-render parked rows: (table -> keys) per sheet. */
function retryKeysOf(view: BusinessView, rowKey: string): { table: string; key: string } | null {
  const parts = rowKey.split(KEY_SEPARATOR);
  const whole = view.sources.find((s) => s.keyPart === 'ALL');
  if (whole) return { table: whole.table, key: '*' };
  // The most specific binding: the highest key component (a line before its header).
  const candidates = view.sources
    .filter((s) => typeof s.keyPart === 'number'
      && Object.entries(s.keyFixed ?? {}).every(([p, v]) => parts[Number(p)] === v))
    .sort((a, b) => Number(b.keyPart) - Number(a.keyPart));
  const b = candidates[0];
  if (!b || typeof b.keyPart !== 'number') return null;
  const key = parts[b.keyPart];
  return key ? { table: b.table, key } : null;
}

export async function drainOutbox(limit = DEFAULT_LIMIT): Promise<DrainResult> {
  const cfg = googleDbConfig();
  const idle: DrainResult = {
    status: 'SKIPPED', changes: 0, rowsWritten: 0, rowsUnchanged: 0, rowsCleared: 0, rowsFailed: 0,
    deadLettered: 0, apiCalls: 0, sheets: [], deferred: [], waitingForJob: [], message: '',
  };
  if (!cfg.configured || !cfg.enabled) {
    return { ...idle, message: cfg.reason ?? 'Google replica sync is disabled.' };
  }

  const apiBefore = apiCallCount();

  // A row that came FROM the sheet is already in the sheet; echoing it back is
  // the first half of a SQL -> Google -> SQL cycle.
  // (RETURNING, counted here: on PGlite the driver's rowCount of an UPDATE is always 0.)
  const echoed = (await query(
    `UPDATE google_db_outbox SET processed_at = now(), last_error = NULL
      WHERE processed_at IS NULL AND source = 'GOOGLE_IMPORT' RETURNING id`,
  )).length;
  if (echoed > 0) logger.debug(`Google replica: skipped ${echoed} import-originated change(s).`);

  /* ── What to look at: fair to every tab while a job runs ───────────────── */

  const job = await activeJob();
  const waiting = job ? remainingSheetsOf(job) : new Set<string>();
  const waitingTables = [...new Set([...waiting].flatMap((s) => [...tablesOf(viewBySheet(s)!)]))];
  const partialFrom = Number((job?.detail as { partialDrainedThrough?: unknown } | undefined)?.partialDrainedThrough ?? 0);

  // Changes that feed no tab the job is still writing: delivered in full.
  const full = await query<Queued>(
    `SELECT id, table_name, row_key FROM google_db_outbox
      WHERE processed_at IS NULL AND attempts < $2 AND NOT (table_name = ANY($3::text[]))
      ORDER BY enqueued_at LIMIT $1`,
    [limit, MAX_CHANGE_ATTEMPTS, waitingTables],
  );
  // Changes that ALSO feed one of the job's remaining tabs: applied now to every
  // other tab, and left queued for the job's tabs. Each is applied once per job
  // (`partialDrainedThrough`), so a long job does not re-read them every tick.
  const partial = waitingTables.length === 0 ? [] : await query<Queued>(
    `SELECT id, table_name, row_key FROM google_db_outbox
      WHERE processed_at IS NULL AND attempts < $2 AND table_name = ANY($3::text[]) AND id > $4
      ORDER BY id LIMIT $1`,
    [Math.min(limit, PARTIAL_LIMIT), MAX_CHANGE_ATTEMPTS, waitingTables, partialFrom],
  );
  // Rows Google refused earlier, due for another try (backing off by attempt).
  const parked = await query<{ sheet_name: string; row_key: string }>(
    `SELECT sheet_name, row_key FROM google_db_failed_rows
      WHERE attempts < $1 AND last_failed_at <= now() - (interval '1 minute' * attempts)
      ORDER BY last_failed_at LIMIT $2`,
    [MAX_ROW_ATTEMPTS, ROW_RETRIES_PER_DRAIN],
  );

  if (full.length === 0 && partial.length === 0 && parked.length === 0) {
    return { ...idle, status: 'SUCCESS', message: 'Nothing pending.', waitingForJob: [...waiting] };
  }

  // Coalesce: N edits to one record become one refresh of one sheet row.
  const changedKeys = new Map<string, Set<string>>();
  for (const q of [...full, ...partial]) {
    changedKeys.set(q.table_name, (changedKeys.get(q.table_name) ?? new Set()).add(q.row_key));
  }
  // Parked rows re-render only on their own tab.
  const retryKeys = new Map<string, Map<string, Set<string>>>();     // sheet -> table -> keys
  for (const p of parked) {
    const view = viewBySheet(p.sheet_name);
    const k = view ? retryKeysOf(view, p.row_key) : null;
    if (!view || !k) continue;
    const byTable = retryKeys.get(p.sheet_name) ?? new Map<string, Set<string>>();
    byTable.set(k.table, (byTable.get(k.table) ?? new Set()).add(k.key));
    retryKeys.set(p.sheet_name, byTable);
  }
  const keysFor = (view: BusinessView, table: string): string[] =>
    [...new Set([...(changedKeys.get(table) ?? []), ...(retryKeys.get(view.sheet)?.get(table) ?? [])])];

  const states = new Map(
    (await query<{ sheet_name: string; sync_status: string }>('SELECT sheet_name, sync_status FROM google_db_state'))
      .map((r) => [r.sheet_name, r.sync_status]),
  );

  /* ── Render: the current rows, and the rows that are gone ─────────────── */

  const outcome = new Map<string, SheetOutcome>();
  const plans = new Map<string, SheetPlan>();
  const handed = new Set<string>();
  const refreshing = new Set<string>();             // of `handed`: refreshed in place, not cleared
  let transientAbort: unknown = null;

  for (const view of BUSINESS_VIEWS) {
    const bindings = view.sources.filter((s) => keysFor(view, s.table).length > 0);
    if (bindings.length === 0) continue;

    if (waiting.has(view.sheet)) { outcome.set(view.sheet, { kind: 'WAIT' }); continue; }

    const status = states.get(view.sheet);
    if (status === undefined) {
      // Never exported: no header, no index — the background export writes it whole.
      const o = await handToExport(view.sheet, 'the tab is not exported yet');
      outcome.set(view.sheet, o);
      if (o.kind === 'HANDED') handed.add(view.sheet);
      continue;
    }
    if (status === 'RUNNING' || status === 'NEEDS_EXPORT') {
      // An export of this tab stopped part-way (cancelled or retired). The tab is
      // incomplete, so row updates cannot make it right; the re-export an operator
      // queues from the replica panel rewrites it from SQL, covering this change.
      outcome.set(view.sheet, { kind: 'HANDED' });
      continue;
    }

    // A stale index would write rows to the wrong place, so repair it first —
    // reading the key column only, not the tab.
    try {
      if (await isDirty(view.sheet)) await rebuildFromSheet(view);
    } catch (err) {
      const kind = classifyGoogleError(err);
      if (kind === 'TRANSIENT' || kind === 'ACCESS' || kind === 'CONFIG') {
        transientAbort ??= err;
        outcome.set(view.sheet, { kind: 'WAIT' });
      } else {
        outcome.set(view.sheet, { kind: 'FAILED', error: err instanceof Error ? err.message : String(err) });
      }
      continue;
    }

    const rows = new Map<string, string[]>();
    const claimed = new Map<string, number>();
    let overflowed = false;
    let failure: string | null = null;
    let lastFanout = '';

    for (const binding of bindings) {
      const keys = keysFor(view, binding.table);
      // The guard is against FAN-OUT — one change exploding into many sheet
      // rows — not against volume. A thousand suppliers each changing once
      // legitimately produces a thousand sheet rows, and batching handles that
      // fine; renaming ONE unit-of-measure that 9,000 items reference does not.
      const cap = Math.max(binding.fanoutLimit ?? DEFAULT_FANOUT, keys.length);
      try {
        // cap + 1 detects "too many" without a separate COUNT.
        const affected = await query<Record<string, unknown>>(
          buildRestrictedSql(view, binding.restrict, cap + 1), [keys],
        );
        if (affected.length > cap) {
          // Only THIS binding's rows go to the background refresh. The tab's other
          // changed records — including ones that are gone, which an in-place refresh
          // does not look for — are still written (and cleared) inline below.
          overflowed = true;
          lastFanout = `${keys.length} change(s) to ${binding.table} fan out past ${cap} rows of ${view.sheet}`;
          continue;
        }
        for (const row of affected) {
          const key = view.primaryKey.map((p) => String(row[p] ?? '')).join(KEY_SEPARATOR);
          rows.set(key, cellsOf(view, row));
        }
        for (const e of await claimedBy(view.sheet, binding, keys)) claimed.set(e.row_key, Number(e.row_no));
      } catch (err) {
        failure = `${view.sheet}: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }
      await yieldLoop();
    }

    if (failure) { outcome.set(view.sheet, { kind: 'FAILED', error: failure }); continue; }
    if (overflowed) {
      const o = await handToExport(view.sheet, 'a change fanned out beyond the inline limit — refreshing it in place', true);
      if (o.kind !== 'HANDED') {
        // Nothing is written for this tab now; every change feeding it stays queued.
        logger.info(`Google replica: ${lastFanout}; waiting for the running job before refreshing it in place.`);
        outcome.set(view.sheet, o);
        continue;
      }
      logger.info(
        `Google replica: ${lastFanout}; queued a background in-place refresh of ${view.sheet} `
        + '(only rows whose content changed are rewritten; the tab is never cleared).',
      );
      handed.add(view.sheet);
      refreshing.add(view.sheet);
    }
    const orphans = new Map([...claimed].filter(([k]) => !rows.has(k)));
    plans.set(view.sheet, { view, rows, orphans });
  }

  /* ── Plan the writes: positions from the index, digests skip the unchanged ── */

  const writes: RowWrite[] = [];
  const resolved = new Map<string, Set<string>>();   // sheet -> keys whose sheet row is now right
  let unchanged = 0;

  for (const [sheet, plan] of plans) {
    const width = headerOf(plan.view).length;
    const positions = await positionsFor(sheet, [...plan.rows.keys()]);
    const freed = [...plan.orphans.entries()].sort((a, b) => a[1] - b[1]);   // [key, rowNo]
    let append = await nextRowNo(sheet);
    const fresh: { key: string; cells: string[] }[] = [];
    const ok = new Set<string>();

    for (const [key, cells] of plan.rows) {
      const at = positions.get(key);
      // Nothing about this record changed on the sheet — send no payload at all.
      if (at && at.digest === digestOf(cells)) { unchanged += 1; ok.add(key); continue; }
      if (at) writes.push({ sheet, rowNo: at.rowNo, cells, key });
      else fresh.push({ key, cells });
    }
    // A record re-inserted under a new id (every requisition edit) takes the row its
    // predecessor freed, so the document stays together on the sheet; the rest append.
    fresh.sort((a, b) => compareKeys(a.key, b.key));
    for (const f of fresh) {
      const slot = freed.shift();
      writes.push({ sheet, rowNo: slot ? slot[1] : append++, cells: f.cells, key: f.key, clears: slot ? slot[0] : null });
    }
    // Freed rows nothing re-used are blanked: the record is gone from SQL.
    for (const [key, rowNo] of freed) writes.push({ sheet, rowNo, cells: Array(width).fill(''), key: null, clears: key });
    // A parked row whose record no longer exists, and which holds no sheet row to
    // clear, has nothing left to retry: it is resolved, not retried forever.
    for (const p of parked) {
      if (p.sheet_name === sheet && !plan.rows.has(p.row_key) && !plan.orphans.has(p.row_key)) ok.add(p.row_key);
    }
    resolved.set(sheet, ok);
    await yieldLoop();
  }

  /* ── Send: one batch normally; rows Google refuses are isolated and parked ── */

  let pendingWrites = writes;
  const okWrites: RowWrite[] = [];
  const refused: { write: RowWrite; error: string }[] = [];
  let abort: unknown = null;

  if (pendingWrites.length > 0 && !transientAbort) {
    try {
      await growGrids(pendingWrites);
    } catch (err) {
      abort = err;
      pendingWrites = [];
    }
  }

  for (let round = 0; round < 3 && pendingWrites.length > 0 && !abort && !transientAbort; round += 1) {
    const res = await writeRows(pendingWrites, { budget: ISOLATION_BUDGET });
    okWrites.push(...res.ok);
    refused.push(...res.refused);
    pendingWrites = res.remaining;
    if (!res.abort) break;

    const message = res.abort instanceof Error ? res.abort.message : String(res.abort);
    const kind = classifyGoogleError(res.abort);
    if (kind !== 'REQUEST') { abort = res.abort; break; }

    // A tab that has been deleted or renamed in Google cannot be written row by
    // row: its range no longer parses, and because a batch is one request, that
    // one tab failed every other tab's rows with it — on every tick, forever. (On
    // the live system a missing 'Lookup & Configuration' tab held 2,215 changes to
    // all other tabs for days.) The background export recreates and rewrites it.
    const lost = /Unable to parse range:\s*'?((?:[^'!]|'')+)'?!/i.exec(message)?.[1]?.replace(/''/g, "'");
    const overflow = /Range\s+'?((?:[^'!]|'')+)'?!.*?exceeds grid limits/i.exec(message)?.[1]?.replace(/''/g, "'");
    if (lost && viewBySheet(lost)) {
      const o = await handToExport(lost, `the "${lost}" tab is missing in Google and is being recreated`);
      logger.warn(`Google replica: the "${lost}" tab is missing in Google — queued a full export to recreate it.`);
      outcome.set(lost, o);
      plans.delete(lost);
      if (o.kind === 'HANDED') handed.add(lost);
      pendingWrites = pendingWrites.filter((w) => w.sheet !== lost);
    } else if (overflow && viewBySheet(overflow)) {
      await execute('UPDATE google_db_state SET grid_rows = 0 WHERE sheet_name = $1', [overflow]);
      logger.warn(`Google replica: the "${overflow}" tab grid is smaller than the written range — it is grown on the next drain.`);
      outcome.set(overflow, { kind: 'WAIT' });
      plans.delete(overflow);
      pendingWrites = pendingWrites.filter((w) => w.sheet !== overflow);
    } else {
      // A whole-request refusal naming no tab: nothing to isolate, so park what is left.
      for (const w of pendingWrites) refused.push({ write: w, error: message.slice(0, 1000) });
      pendingWrites = [];
    }
  }
  if (pendingWrites.length > 0 && !abort) abort = transientAbort;

  /* ── Record what Google confirmed — and only that ─────────────────────── */

  const okBySheet = new Map<string, RowWrite[]>();
  for (const w of okWrites) okBySheet.set(w.sheet, [...(okBySheet.get(w.sheet) ?? []), w]);
  const refusedBySheet = new Map<string, { write: RowWrite; error: string }[]>();
  for (const r of refused) refusedBySheet.set(r.write.sheet, [...(refusedBySheet.get(r.write.sheet) ?? []), r]);
  const notSent = new Set(pendingWrites.map((w) => w.sheet));

  let written = 0;
  let cleared = 0;
  for (const [sheet, plan] of plans) {
    const ok = okBySheet.get(sheet) ?? [];
    const bad = refusedBySheet.get(sheet) ?? [];
    await commitSheet(sheet, ok, bad, [...(resolved.get(sheet) ?? [])]);
    written += ok.filter((w) => w.key !== null).length;
    cleared += ok.filter((w) => w.clears).length;
    if (notSent.has(sheet)) outcome.set(sheet, { kind: 'WAIT' });            // the rest goes next tick
    else outcome.set(sheet, { kind: 'DONE' });                               // written, unchanged or parked
    void plan;
  }

  if (abort) {
    const message = abort instanceof Error ? abort.message : String(abort);
    for (const sheet of notSent) {
      await execute(
        `UPDATE google_db_state SET sync_status = 'RETRYING', last_error = $2, updated_at = now()
          WHERE sheet_name = $1 AND sync_status <> 'NEEDS_REFRESH'`,
        [sheet, message.slice(0, 2000)],
      );
    }
  }

  /* ── Settle the outbox ────────────────────────────────────────────────── */

  const done: number[] = [];
  const failedChanges = new Map<string, number[]>();      // error -> ids
  for (const q of full) {
    let settled = true;
    let error: string | null = null;
    for (const view of sheetsFedBy(q.table_name)) {
      const o = outcome.get(view.sheet);
      if (!o) continue;                                    // that tab had nothing to do for this change
      if (o.kind === 'WAIT') settled = false;
      else if (o.kind === 'FAILED') { settled = false; error ??= o.error; }
    }
    if (error) failedChanges.set(error, [...(failedChanges.get(error) ?? []), q.id]);
    else if (settled) done.push(q.id);
  }
  await markProcessed(done);
  let deadLettered = 0;
  for (const [error, ids] of failedChanges) {
    const rows = await query<{ attempts: number }>(
      `UPDATE google_db_outbox SET attempts = attempts + 1, last_error = $2
        WHERE id = ANY($1) RETURNING attempts`,
      [ids, error.slice(0, 1000)],
    );
    deadLettered += rows.filter((r) => Number(r.attempts) >= MAX_CHANGE_ATTEMPTS).length;
  }
  // The job's own tabs still owe these changes a refresh: they stay queued, and are
  // not re-applied to the other tabs again during this job.
  if (job && partial.length > 0 && !abort) {
    await execute(
      `UPDATE google_db_jobs
          SET detail = COALESCE(detail, '{}'::jsonb) || jsonb_build_object('partialDrainedThrough', $2::bigint)
        WHERE id = $1`,
      [job.id, Math.max(...partial.map((p) => Number(p.id)))],
    );
  }

  const apiCalls = apiCallCount() - apiBefore;
  const failedSheets = [...outcome].filter(([, o]) => o.kind === 'FAILED').map(([s]) => s);
  const errorKind = abort ? classifyGoogleError(abort) : undefined;
  const status: DrainResult['status'] = abort && okWrites.length === 0 && done.length === 0
    ? 'FAILED'
    : abort || refused.length > 0 || failedSheets.length > 0 ? 'PARTIAL' : 'SUCCESS';
  const changes = full.length + partial.length;
  const parts = [
    `${changes} change(s) -> ${written} sheet row(s) written across ${[...okBySheet.keys()].length} tab(s) in ${apiCalls} Google API call(s)`,
    unchanged > 0 ? `${unchanged} row(s) were already identical` : '',
    cleared > 0 ? `${cleared} row(s) of records that no longer exist cleared` : '',
    refused.length > 0 ? `${refused.length} row(s) refused by Google and parked for retry` : '',
    failedSheets.length > 0 ? `rows of ${failedSheets.join(', ')} could not be rendered` : '',
    refreshing.size > 0 ? `queued a background in-place refresh (changed rows only, nothing cleared) for: ${[...refreshing].join(', ')}` : '',
    handed.size > refreshing.size
      ? `queued a background export (tab cleared and rewritten from SQL) for: ${[...handed].filter((s) => !refreshing.has(s)).join(', ')}`
      : '',
    waiting.size > 0 && partial.length + full.length > 0 ? `waiting for the running export: ${[...waiting].join(', ')}` : '',
    abort ? `stopped: ${abort instanceof Error ? abort.message : String(abort)}` : '',
  ].filter(Boolean);

  return {
    status,
    changes,
    rowsWritten: written,
    rowsUnchanged: unchanged,
    rowsCleared: cleared,
    rowsFailed: refused.length,
    deadLettered,
    apiCalls,
    sheets: [...okBySheet.keys()],
    deferred: [...handed],
    waitingForJob: [...waiting],
    errorKind,
    message: status === 'FAILED' ? (abort instanceof Error ? abort.message : String(abort)) : `${parts.join('; ')}.`,
  };
}

/**
 * Records, in one transaction, exactly what Google confirmed for one tab: the row
 * positions written (a cleared or re-used row's old record is forgotten), the
 * parked rows Google refused, and the tab's own counters.
 */
async function commitSheet(
  sheet: string,
  ok: RowWrite[],
  refused: { write: RowWrite; error: string }[],
  unchangedKeys: string[],
): Promise<void> {
  const resolvedKeys = [
    ...unchangedKeys,
    ...ok.flatMap((w) => [w.key, w.clears].filter((k): k is string => Boolean(k))),
  ];
  await withTransaction(async (tx) => {
    const rowNos = ok.map((w) => w.rowNo);
    if (rowNos.length > 0) {
      // Whatever the index held at a row Google just overwrote is no longer there.
      await tx.query('DELETE FROM google_db_rows WHERE sheet_name = $1 AND row_no = ANY($2::int[])', [sheet, rowNos]);
    }
    const entries = ok.filter((w) => w.key !== null);
    for (let i = 0; i < entries.length; i += 500) {
      const slice = entries.slice(i, i + 500);
      const params: unknown[] = [sheet];
      const tuples = slice.map((w) => {
        params.push(w.key, w.rowNo, digestOf(w.cells));
        return `($1, $${params.length - 2}, $${params.length - 1}, $${params.length})`;
      });
      await tx.query(
        `INSERT INTO google_db_rows (sheet_name, row_key, row_no, digest)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (sheet_name, row_key)
         DO UPDATE SET row_no = EXCLUDED.row_no, digest = EXCLUDED.digest, synced_at = now()`,
        params,
      );
    }
    if (resolvedKeys.length > 0) {
      await tx.query('DELETE FROM google_db_failed_rows WHERE sheet_name = $1 AND row_key = ANY($2::text[])', [sheet, resolvedKeys]);
    }
    for (const r of refused) {
      const key = r.write.key ?? r.write.clears;
      if (!key) continue;
      await tx.query(
        `INSERT INTO google_db_failed_rows (sheet_name, row_key, error)
         VALUES ($1, $2, $3)
         ON CONFLICT (sheet_name, row_key)
         DO UPDATE SET error = EXCLUDED.error, attempts = google_db_failed_rows.attempts + 1, last_failed_at = now()`,
        [sheet, key, r.error],
      );
    }
    await tx.query(
      `UPDATE google_db_state s
          SET last_row_export = CASE WHEN $2 THEN now() ELSE s.last_row_export END,
              last_success_at = CASE WHEN $2 THEN now() ELSE s.last_success_at END,
              sheet_row_count = (SELECT COUNT(*)::int FROM google_db_rows WHERE sheet_name = $1),
              failed_changes  = f.n,
              -- NEEDS_REFRESH (an in-place refresh that stopped part-way) is not cured by a
              -- row update: it stays until the tab is refreshed or re-exported.
              sync_status = CASE WHEN s.sync_status = 'NEEDS_REFRESH' THEN 'NEEDS_REFRESH'
                                 WHEN f.n > 0 THEN 'FAILED' ELSE 'OK' END,
              last_error  = CASE WHEN s.sync_status = 'NEEDS_REFRESH' THEN s.last_error ELSE f.error END,
              updated_at = now()
         FROM (SELECT COUNT(*)::int AS n,
                      (SELECT error FROM google_db_failed_rows WHERE sheet_name = $1
                        ORDER BY last_failed_at DESC LIMIT 1) AS error
                 FROM google_db_failed_rows WHERE sheet_name = $1) f
        WHERE s.sheet_name = $1`,
      [sheet, ok.length > 0],
    );
  });
}

/**
 * Grows tabs that an append would otherwise overflow.
 *
 * The grid height is remembered in `google_db_state`, so the usual case costs
 * nothing; Google is asked about tab geometry only when a tab actually needs to
 * get taller, roughly once per thousand appended rows.
 */
async function growGrids(writes: RowWrite[]): Promise<void> {
  const highest = new Map<string, number>();
  for (const w of writes) highest.set(w.sheet, Math.max(highest.get(w.sheet) ?? 0, w.rowNo));
  const needing: string[] = [];
  for (const [sheet, top] of highest) {
    const [state] = await query<{ grid_rows: number }>(
      'SELECT grid_rows FROM google_db_state WHERE sheet_name = $1', [sheet],
    );
    if (top > Number(state?.grid_rows ?? 0)) needing.push(sheet);
  }
  if (needing.length === 0) return;

  const tabs = await listTabs();
  for (const sheet of needing) {
    const tab = tabs.find((t) => t.title === sheet);
    if (!tab) continue;
    // Grow in blocks, so a steady trickle of new records does not ask Google to
    // resize the grid on every drain.
    const wanted = Math.max(highest.get(sheet)! + 500, tab.rowCount);
    await ensureGrid(tab.sheetId, wanted, tab.columnCount, tab);
    await execute(
      'UPDATE google_db_state SET sheet_id = $2, grid_rows = $3, updated_at = now() WHERE sheet_name = $1',
      [sheet, tab.sheetId, tab.rowCount],
    );
  }
}

let lastPrune = 0;
const PRUNE_EVERY_MS = 60 * 60_000;

async function markProcessed(ids: number[]): Promise<void> {
  if (ids.length > 0) {
    await execute(
      'UPDATE google_db_outbox SET processed_at = now(), last_error = NULL WHERE id = ANY($1)',
      [ids],
    );
  }
  // Drained rows are kept briefly for diagnostics, then pruned; only rows that
  // have already been processed are ever removed. Hourly, not every tick: it
  // scans the whole outbox.
  if (Date.now() - lastPrune < PRUNE_EVERY_MS) return;
  lastPrune = Date.now();
  await execute(
    `DELETE FROM google_db_outbox WHERE processed_at IS NOT NULL AND processed_at < now() - interval '7 days'`,
  );
}

/** Exposed for the status endpoint and the tests. */
export function bindingsOf(view: BusinessView): SourceBinding[] { return view.sources; }
export { FIRST_DATA_ROW, sheetsFedBy };
