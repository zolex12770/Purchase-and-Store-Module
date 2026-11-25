/**
 * Google Sheets synchronisation engine (SRS §8, §9; ADR-006, ADR-007).
 *
 * Design constraints taken directly from the specification:
 *
 *  • SQL is the system of record. Sync is ONE-WAY, Sheets → SQL.
 *  • Sync must NEVER silently overwrite protected/approved transactional records.
 *    Master data is upserted; transactional documents that have left DRAFT are
 *    never touched — a divergence is recorded as a CONFLICT for an administrator.
 *  • Sheet columns are mapped declaratively with header ALIASES, so the
 *    `Cost Center` sheet's mis-named header (SRS §9/§44) is absorbed by data, not
 *    by a special case in this file.
 *  • Every run produces status, timings, row counts, validation errors and audit.
 *  • Derived values in the sheet (Live Qty, Pending GRN Qty, Final Rate, Amount)
 *    are NEVER imported — they are computed here (ADR-004, ADR-005).
 */
import { query, queryOne, withTransaction, txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../core/logger.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';
import { IntegrationError, NotConfiguredError, ConflictError } from '../../core/errors.js';
import { googleKeyFile, googleKeyFileProblem, GOOGLE_KEY_FILE_NOT_FOUND } from '../../config/google.js';
import { analyseStaleTables } from '../../db/statistics.js';
import { parseNumericInput, toRate, dec, toQty } from '../../domain/money.js';
import { nextMln } from '../../domain/stock.js';

export interface SyncOptions {
  trigger: 'MANUAL' | 'SCHEDULED' | 'STARTUP';
  actor?: AuditActor;
  /** Restrict the run to specific sheet names. */
  sheets?: string[];
  /** Parse and validate without writing anything. */
  dryRun?: boolean;
  /** Replaces the Google read — tests supply the sheet grid directly. */
  reader?: (sheetName: string) => Promise<string[][]>;
  /** Force GRN mode ('INGEST' | 'RECONCILE') overriding the app_settings default. */
  grnMode?: 'INGEST' | 'RECONCILE';
  /** Allow sync to execute even when google_sync.enabled is switched OFF (for one-off maintenance/cutover imports). */
  allowWhenDisabled?: boolean;
}

export interface SheetOutcome {
  sheet: string;
  entity: string;
  rowsRead: number;
  inserted: number;
  updated: number;
  skipped: number;
  rejected: number;
  conflicts: number;
  /** Open issues this run no longer reports, closed automatically (see resolveVanishedIssues). */
  issuesResolved?: number;
  message?: string;
}

/** A read sheet's message in a dry run; the system-health checks tell a dry run's job from a real one by it. */
export const DRY_RUN_MESSAGE = 'Dry run — nothing was written.';

export interface SyncResult {
  jobId: number | null;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  durationMs: number;
  sheets: SheetOutcome[];
  totals: { read: number; inserted: number; updated: number; skipped: number; rejected: number; conflicts: number };
  message: string;
}

export interface ColumnMap {
  field: string;
  headers: string[];
  required?: boolean;
  lookup?: string;
  numeric?: boolean;
}

interface Mapping {
  sheet_name: string;
  target_entity: string;
  is_enabled: boolean;
  sync_order: number;
  key_fields: string[];
  column_map: ColumnMap[];
}

/* ── Configuration state ────────────────────────────────────────────────────── */

export async function isSyncEnabled(): Promise<boolean> {
  const row = await queryOne<{ value: unknown }>(
    "SELECT value FROM app_settings WHERE key = 'google_sync.enabled'",
  );
  return row?.value === true || row?.value === 'true';
}

export async function setSyncEnabled(enabled: boolean, actor: AuditActor): Promise<void> {
  await query(
    `UPDATE app_settings SET value = $1::jsonb, updated_at = now(), updated_by = $2
      WHERE key = 'google_sync.enabled'`,
    [JSON.stringify(enabled), actor.userId ?? null],
  );
  await audit({
    actor, action: 'SYNC_TOGGLE', entity: 'google_sync', entityLabel: 'Live Sync',
    after: { enabled },
    message: enabled
      ? 'Google Sheets Live Sync switched ON.'
      : 'Google Sheets Live Sync switched OFF — the ERP continues on its own database.',
  });
}

export async function getGrnMode(tx?: Queryable): Promise<'INGEST' | 'RECONCILE'> {
  const row = tx
    ? await txQueryOne<{ value: unknown }>(tx, "SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'")
    : await queryOne<{ value: unknown }>("SELECT value FROM app_settings WHERE key = 'google_sync.grn_mode'");
  if (!row || !row.value) return 'INGEST';
  const val = typeof row.value === 'string' ? row.value.replace(/"/g, '').trim() : String(row.value).replace(/"/g, '').trim();
  return val.toUpperCase() === 'RECONCILE' ? 'RECONCILE' : 'INGEST';
}

export interface SyncConfig {
  configured: boolean;
  mode: 'service-account' | 'api-key' | 'none';
  sheetId: string;
  reason?: string;
}

/**
 * Reports whether credentials exist WITHOUT throwing.
 * Absent credentials must degrade to a clear "not configured" state, never a crash
 * (SRS §8 — the ERP has to keep working with sync off). A named key file that is not
 * on disk is not configured either (the check config/google.ts gives every reader):
 * it used to count as configured, and each sheet then failed with an ENOENT naming
 * the path.
 */
export function syncConfig(): SyncConfig {
  const sheetId = env.GOOGLE_SHEET_ID;
  if (googleKeyFile()) {
    if (googleKeyFileProblem() === GOOGLE_KEY_FILE_NOT_FOUND) {
      return {
        configured: false, mode: 'service-account', sheetId,
        reason: `${GOOGLE_KEY_FILE_NOT_FOUND} The ERP operates normally from its own database; the sheets are read again once the file is back.`,
      };
    }
    return { configured: true, mode: 'service-account', sheetId };
  }
  if (env.GOOGLE_API_KEY && env.GOOGLE_API_KEY.trim()) {
    return { configured: true, mode: 'api-key', sheetId };
  }
  return {
    configured: false, mode: 'none', sheetId,
    reason:
      'No Google credentials configured. Set GOOGLE_SERVICE_ACCOUNT_KEY_FILE (recommended) or ' +
      'GOOGLE_API_KEY in backend/.env. The ERP operates normally from its own database with sync off.',
  };
}

/* ── Sheet reading ──────────────────────────────────────────────────────────── */

/**
 * A tab name must be quoted in A1 notation once it carries spaces or
 * punctuation — `Indent / PO / GRN Type!A1:ZZ` does not parse, which Google
 * reports with the same "Unable to parse range" it uses for a missing tab.
 */
function a1Tab(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

/** One slow or flaky Google call must not hang a sync run, or fail it outright. */
const READ_TIMEOUT_MS = 45_000;
const READ_ATTEMPTS = 3;

function isTransientReadError(message: string): boolean {
  return /\b(429|500|502|503|504)\b|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up|timeout|network|internal error/i.test(message);
}

/** Exported for the DATABASE/GOOGLE_SHEET archive export (admin/export.routes.ts) — same read path the sync engine itself uses, so the archive is never a second implementation. */
export async function readSheet(sheetName: string): Promise<string[][]> {
  const cfg = syncConfig();
  if (!cfg.configured) {
    throw NotConfiguredError(cfg.reason ?? 'Google Sheets is not configured.');
  }

  const { google } = await import('googleapis');
  let auth: unknown;

  if (cfg.mode === 'service-account') {
    const { GoogleAuth } = await import('google-auth-library');
    auth = new GoogleAuth({
      keyFile: googleKeyFile()!,
      scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });
  }

  const sheets = google.sheets({
    version: 'v4',
    ...(cfg.mode === 'api-key' ? { auth: env.GOOGLE_API_KEY } : { auth: auth as never }),
  });

  let lastMessage = '';
  for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt += 1) {
    try {
      const res = await sheets.spreadsheets.values.get(
        {
          spreadsheetId: cfg.sheetId,
          range: `${a1Tab(sheetName)}!A1:ZZ`,
          valueRenderOption: 'UNFORMATTED_VALUE',
          dateTimeRenderOption: 'FORMATTED_STRING',
        },
        { timeout: READ_TIMEOUT_MS },
      );
      return (res.data.values ?? []).map((row) => (row ?? []).map((c) => (c === null || c === undefined ? '' : String(c).trim())));
    } catch (err) {
      lastMessage = err instanceof Error ? err.message : String(err);
      if (/not found|Unable to parse range/i.test(lastMessage)) {
        throw IntegrationError(`Sheet "${sheetName}" was not found in the configured spreadsheet.`);
      }
      if (/permission|forbidden|403/i.test(lastMessage)) {
        throw IntegrationError(
          `Access to the spreadsheet was denied. Share it with the service account, or make it link-viewable when using an API key.`,
        );
      }
      if (attempt < READ_ATTEMPTS && isTransientReadError(lastMessage)) {
        logger.warn(`Google sync: reading "${sheetName}" failed (attempt ${attempt} of ${READ_ATTEMPTS}) — retrying. ${lastMessage}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        continue;
      }
      break;
    }
  }
  throw IntegrationError(`Could not read sheet "${sheetName}": ${lastMessage}`);
}

/**
 * Resolves a field's column index using its header aliases (ADR-006). Exported for the
 * store-GRN link repair (admin/store-grn-links.ts), which reads the GRN tab with the
 * sync's own columns rather than a second set of header names.
 */
export function resolveColumns(headerRow: string[], columns: ColumnMap[]): Map<string, number> {
  const normalised = new Map<string, number>();
  headerRow.forEach((h, i) => {
    const key = h.toLowerCase().trim();
    if (key && !normalised.has(key)) normalised.set(key, i);
  });

  const map = new Map<string, number>();
  for (const col of columns) {
    for (const alias of col.headers) {
      const idx = normalised.get(alias.toLowerCase().trim());
      if (idx !== undefined) { map.set(col.field, idx); break; }
    }
  }
  return map;
}

interface ErrorRecord {
  sheet: string; row: number | null; column: string | null; businessKey: string | null;
  severity: 'ERROR' | 'WARNING' | 'CONFLICT'; code: string; message: string;
  rawValue?: string | null; existing?: unknown; incoming?: unknown;
}

const issueKey = (code: string, row: number | null | undefined, key: string | null | undefined): string =>
  `${code}|${row ?? ''}|${key ?? ''}`;

/**
 * Drops issues that are already open for this sheet.
 *
 * Every run used to re-insert every issue it found, so one unchanged sheet row
 * was logged again every 15 minutes: 202,324 "unresolved" entries on the live
 * database described about 5,200 real ones. An issue is now recorded once and
 * stays open until an administrator resolves it.
 */
async function onlyNewIssues(tx: Queryable, sheet: string, errors: ErrorRecord[]): Promise<ErrorRecord[]> {
  if (errors.length === 0) return errors;
  const open = await txQuery<{ error_code: string; row_number: number | null; business_key: string | null }>(
    tx,
    `SELECT DISTINCT error_code, row_number, business_key
       FROM google_sync_errors
      WHERE sheet_name = $1 AND resolved_at IS NULL`,
    [sheet],
  );
  const seen = new Set(open.map((o) => issueKey(o.error_code, o.row_number, o.business_key)));
  const fresh: ErrorRecord[] = [];
  for (const e of errors) {
    const key = issueKey(e.code, e.row, e.businessKey);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(e);
  }
  return fresh;
}

/**
 * Closes the open issues of a sheet that a complete run of it no longer reports: the
 * sheet row or the ERP record has changed since. Without this an issue stayed open for
 * good — on 2026-10-16, 18,800 of 19,483 open issues described indent, PO and GRN rows
 * that had been imported two days earlier. Only called after the sheet's transaction
 * has evaluated every row; an issue that comes back is simply recorded again. A row that
 * failed this run (`failedRows`) was not evaluated, so its open issues stay open.
 */
async function resolveVanishedIssues(
  tx: Queryable, sheet: string, current: ErrorRecord[], jobId: number, failedRows: ReadonlySet<number> = new Set(),
): Promise<number> {
  const still = new Set(current.map((e) => issueKey(e.code, e.row, e.businessKey)));
  // The code this run reports a row under, so an issue it now reports under another code
  // (a GRN line once MISSING_IN_ERP, now GRN_NUMBER_REUSED) is closed as replaced, not as
  // changed: neither the row nor the ERP record has to have changed for that.
  const nowReportedAs = new Map(current.map((e) => [`${e.row ?? ''}|${e.businessKey ?? ''}`, e.code]));
  const open = await txQuery<{ id: number; error_code: string; row_number: number | null; business_key: string | null }>(
    tx,
    'SELECT id, error_code, row_number, business_key FROM google_sync_errors WHERE sheet_name = $1 AND resolved_at IS NULL',
    [sheet],
  );
  const gone = open
    .filter((o) => !still.has(issueKey(o.error_code, o.row_number, o.business_key)))
    .filter((o) => o.row_number === null || !failedRows.has(Number(o.row_number)));
  const byResolution = new Map<string, number[]>();
  for (const o of gone) {
    const now = nowReportedAs.get(`${o.row_number ?? ''}|${o.business_key ?? ''}`);
    const resolution = now && now !== o.error_code
      ? `Replaced by a ${now} issue from sync run #${jobId}.`
      : `No longer reported by sync run #${jobId}: the sheet row or the ERP record has changed.`;
    const ids = byResolution.get(resolution);
    if (ids) ids.push(Number(o.id));
    else byResolution.set(resolution, [Number(o.id)]);
  }
  for (const [resolution, ids] of byResolution) {
    await tx.query(
      'UPDATE google_sync_errors SET resolved_at = now(), resolution = $2 WHERE id = ANY($1::bigint[])',
      [ids, resolution],
    );
  }
  return gone.length;
}

async function recordErrors(tx: Queryable, jobId: number, errors: ErrorRecord[]): Promise<void> {
  for (const e of errors) {
    await tx.query(
      `INSERT INTO google_sync_errors
         (job_id, sheet_name, row_number, column_name, business_key, severity,
          error_code, error_message, raw_value, existing_value, incoming_value)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)`,
      [
        jobId, e.sheet, e.row, e.column, e.businessKey, e.severity, e.code, e.message,
        e.rawValue ?? null,
        e.existing === undefined ? null : JSON.stringify(e.existing),
        e.incoming === undefined ? null : JSON.stringify(e.incoming),
      ],
    );
  }
}

/* ── Per-entity sync ────────────────────────────────────────────────────────── */

type LookupIndex = Map<string, number>;

async function loadLookupIndex(tx: Queryable): Promise<LookupIndex> {
  const rows = await txQuery<{ id: number; category: string; code: string; name: string }>(
    tx, 'SELECT id, category, code, name FROM lookups WHERE deleted_at IS NULL',
  );
  const idx: LookupIndex = new Map();
  for (const r of rows) {
    idx.set(`${r.category}:${r.name.toLowerCase().trim()}`, Number(r.id));
    idx.set(`${r.category}:${r.code.toLowerCase().trim()}`, Number(r.id));
  }
  return idx;
}

/**
 * Refills the run's lookup index in place after a row's savepoint was rolled back: a
 * value the failed row created no longer exists, and a later row must not be given its id.
 */
async function reloadLookupIndex(tx: Queryable, idx: LookupIndex): Promise<void> {
  const fresh = await loadLookupIndex(tx);
  idx.clear();
  for (const [key, id] of fresh) idx.set(key, id);
}

/** The code a sheet value is stored under — one definition, so "is it already here?" and "create it" agree. */
function lookupCodeOf(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 40) || 'VALUE';
}

/**
 * Ensures a lookup value exists, creating it if the sheet introduces a new one.
 *
 * This is deliberate: the sheets ARE the migration source for PO Type, Indent Type
 * and Cost Centre (SRS §9), so an unseen value is new master data, not an error.
 * Auto-created rows are tagged so an administrator can review what sync introduced.
 */
async function ensureLookup(
  tx: Queryable, idx: LookupIndex, category: string, value: string,
): Promise<number | null> {
  const clean = value.trim();
  if (!clean) return null;

  const hit = idx.get(`${category}:${clean.toLowerCase()}`);
  if (hit !== undefined) return hit;

  const code = lookupCodeOf(clean);
  const created = await txQueryOne<{ id: number }>(
    tx,
    `INSERT INTO lookups (category, code, name, extra)
     VALUES ($1,$2,$3,'{"seed":"google-sync"}'::jsonb)
     ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL DO NOTHING
     RETURNING id`,
    [category, code, clean],
  );
  if (created) {
    idx.set(`${category}:${clean.toLowerCase()}`, Number(created.id));
    idx.set(`${category}:${code.toLowerCase()}`, Number(created.id));
    return Number(created.id);
  }
  // Lost the race, or the code collided with a different name — read it back.
  const existing = await txQueryOne<{ id: number }>(
    tx, 'SELECT id FROM lookups WHERE category = $1 AND upper(code) = upper($2) AND deleted_at IS NULL',
    [category, code],
  );
  if (existing) {
    idx.set(`${category}:${clean.toLowerCase()}`, Number(existing.id));
    return Number(existing.id);
  }
  return null;
}

interface RowContext {
  tx: Queryable;
  jobId: number;
  sheet: string;
  rowNumber: number;
  values: Record<string, string>;
  lookups: LookupIndex;
  errors: ErrorRecord[];
  outcome: SheetOutcome;
  /** Business keys already handled in THIS sheet, so a repeated row is applied once. */
  seenKeys: Set<string>;
  /** Lookup ids the combined type tab listed, per category (see reconcileDocumentTypes). */
  typeIds: Map<string, Set<number>>;
  /** Per document line key (document no + item): see matchSheetLine. */
  tally: Map<string, { newThisRun: boolean; seen: Map<string, number> }>;
  /**
   * Every row of THIS sheet per document number (code + description): see replacedLines.
   * On the GRN tab keyed by the upper-case GRN number: see grnNumberReused.
   */
  docRows: Map<string, Array<{ code: string; desc: string }>>;
  /** replacedLines' answer per document, worked out once per run. */
  replaced: Map<string, Array<{ id: number; item_code: string; qty: string }>>;
  /** GRN and Requisition tabs: the quantity per document number + item code, summed over the sheet's rows. */
  sheetTotals: Map<string, number>;
  /** GRN tab: grnNumberReused's answer per upper-case GRN number, worked out once per run. */
  reusedGrns: Map<string, ReusedGrn | null>;
  /** Undoes this row's changes to the run's tallies when its savepoint is rolled back (runSyncLocked). */
  undo: Array<() => void>;
}

/**
 * The lines a document held before this run that no row of the sheet describes any
 * more — matched as the row lookup matches them: by the resolved item, the code, or
 * the description. When a document gains a row for an item it does not hold while one
 * of its old lines has lost its row, that row almost certainly REPLACES the line (its
 * item code was edited in the sheet: ZI/RM/0156 ASB-3020 -> ASB3020 on 2026-10-16).
 * Adding it would keep both, so the caller records a conflict instead.
 */
async function replacedLines(
  ctx: RowContext,
  kind: 'indent' | 'po',
  docNo: string,
): Promise<Array<{ id: number; item_code: string; qty: string }>> {
  const cacheKey = `${kind}|${docNo}`;
  const cached = ctx.replaced.get(cacheKey);
  if (cached) return cached;
  // Lines made earlier in this same transaction carry created_at = now(); only the
  // lines held before the run count.
  const stored = await txQuery<{ id: number; item_id: number | null; item_code: string; item_description: string; qty: string }>(
    ctx.tx,
    kind === 'indent'
      ? `SELECT l.id, l.item_id, l.item_code, l.item_description, l.indent_qty AS qty
           FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
          WHERE h.indent_no = $1 AND l.created_at < now()`
      : `SELECT l.id, l.item_id, l.item_code, l.item_description, l.po_qty AS qty
           FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id
          WHERE h.po_no = $1 AND l.created_at < now()`,
    [docNo],
  );
  let lost: Array<{ id: number; item_code: string; qty: string }> = [];
  if (stored.length > 0) {
    const rows = ctx.docRows.get(docNo) ?? [];
    const codes = new Set(rows.map((r) => r.code.toUpperCase()));
    const texts = new Set(rows.flatMap((r) => [r.desc.toLowerCase(), r.code.toLowerCase()]).filter(Boolean));
    const ids = new Set<number>();
    for (const r of rows) {
      const it = await findItem(ctx.tx, r.code, r.desc || r.code);
      if (it) ids.add(Number(it.id));
    }
    lost = stored
      .filter((l) => !(ids.has(Number(l.item_id)) || codes.has(l.item_code.toUpperCase()) || texts.has(l.item_description.toLowerCase())))
      .map((l) => ({ id: Number(l.id), item_code: l.item_code, qty: l.qty }));
  }
  ctx.replaced.set(cacheKey, lost);
  return lost;
}

/**
 * Decides what one sheet row means for the stored lines of the same document and item:
 *
 *  - The ERP already held line(s) for this document and item when the run began: the
 *    row is PRESENT when any stored line carries its values, otherwise CHANGED (a
 *    conflict to review — the ERP value is kept). Nothing is ever added to such a
 *    document, exactly as before: a sheet that lists one item twice must not raise
 *    the quantity of an order the ERP already holds.
 *  - The document/item is new to the ERP in this run: its rows are imported one-for-one
 *    (an indent may list one item twice, e.g. ZI/RM/0005 at 150 and 300 Kg), and a
 *    later run finds every one of them PRESENT.
 */
function matchSheetLine(
  ctx: RowContext,
  key: string,
  signature: string,
  stored: string[],
): 'PRESENT' | 'NEW' | 'CHANGED' {
  const prior = ctx.tally.get(key);
  const state = prior ?? { newThisRun: stored.length === 0, seen: new Map<string, number>() };
  ctx.tally.set(key, state);
  const seenBefore = state.seen.get(signature);
  // A row that fails is rolled back, so it must not count as seen for the rows after it.
  ctx.undo.push(() => {
    if (!prior) ctx.tally.delete(key);
    else if (seenBefore === undefined) state.seen.delete(signature);
    else state.seen.set(signature, seenBefore);
  });
  const seenSame = (seenBefore ?? 0) + 1;
  state.seen.set(signature, seenSame);
  if (!state.newThisRun) return stored.includes(signature) ? 'PRESENT' : 'CHANGED';
  const seenAll = [...state.seen.values()].reduce((a, b) => a + b, 0);
  if (stored.filter((s) => s === signature).length >= seenSame) return 'PRESENT';
  return stored.length < seenAll ? 'NEW' : 'CHANGED';
}

/**
 * The combined `Indent / PO / GRN Type` tab: ONE tab, three columns, each the
 * option list of its own form field. It is not three tabs and the columns are
 * not interchangeable — each is read into its own lookup category.
 */
const DOCUMENT_TYPE_COLUMNS = [
  { field: 'indent_type', category: 'INDENT_TYPE', label: 'Indent Type' },
  { field: 'grn_type', category: 'GRN_TYPE', label: 'GRN Type' },
  { field: 'po_type', category: 'PO_TYPE', label: 'PO Type' },
] as const;

async function syncDocumentTypeRow(ctx: RowContext): Promise<void> {
  let present = 0;
  let created = 0;

  for (const { field, category, label } of DOCUMENT_TYPE_COLUMNS) {
    const name = (ctx.values[field] ?? '').trim();
    if (!name) continue;
    present += 1;

    const before = ctx.lookups.get(`${category}:${name.toLowerCase()}`)
      ?? ctx.lookups.get(`${category}:${lookupCodeOf(name).toLowerCase()}`);
    const id = await ensureLookup(ctx.tx, ctx.lookups, category, name);
    if (id === null) {
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: label, businessKey: name,
        severity: 'ERROR', code: 'LOOKUP_CREATE_FAILED',
        message: `Could not create the ${label} value "${name}".`,
      });
      continue;
    }
    const ids = ctx.typeIds.get(category) ?? new Set<number>();
    ids.add(id);
    ctx.typeIds.set(category, ids);
    if (before === undefined) created += 1;
  }

  if (present === 0) { ctx.outcome.skipped += 1; return; }
  if (created > 0) ctx.outcome.inserted += 1; else ctx.outcome.skipped += 1;
}

/**
 * Makes each type dropdown offer exactly what its sheet column lists.
 *
 * A value the tab lists is (re)activated. A value the tab does NOT list is
 * switched off — never deleted, so every document that already carries it
 * still shows its type — but only when that value came from a seed or an
 * earlier sync. A type an administrator added through Supporting Masters is
 * left alone. A column that came back empty changes nothing: an unreadable or
 * blank column must never be able to empty a dropdown.
 */
async function reconcileDocumentTypes(ctx: Pick<RowContext, 'tx' | 'typeIds' | 'outcome'>): Promise<void> {
  const notes: string[] = [];
  for (const { category, label } of DOCUMENT_TYPE_COLUMNS) {
    const ids = [...(ctx.typeIds.get(category) ?? [])];
    if (ids.length === 0) continue;

    const on = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE lookups SET is_active = TRUE, updated_at = now()
        WHERE id = ANY($1) AND is_active = FALSE AND deleted_at IS NULL
        RETURNING id`,
      [ids],
    );
    const off = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE lookups SET is_active = FALSE, updated_at = now()
        WHERE category = $1 AND deleted_at IS NULL AND is_active = TRUE
          AND id <> ALL($2::bigint[])
          AND COALESCE(extra->>'seed', '') IN ('demo', 'google-sync')
        RETURNING id`,
      [category, ids],
    );
    ctx.outcome.updated += on.length + off.length;
    notes.push(`${label}: ${ids.length} listed${off.length > 0 ? `, ${off.length} old value(s) switched off` : ''}`);
  }
  if (notes.length > 0) ctx.outcome.message = notes.join('; ') + '.';
}

/** Simple lookup-category masters: PO Type, Indent Type, Cost Centre. */
async function syncLookupSheet(ctx: RowContext, category: string): Promise<void> {
  const name = (ctx.values.name ?? '').trim();
  if (!name) { ctx.outcome.skipped += 1; return; }

  // "Already here" means found by name OR by the code that name produces. Two
  // sheet spellings of one value ("Sheet Metal Cost Centre" / "sheet metal  cost
  // centre") share a code, so the second is not found by name and was reported
  // as "1 created" on every run although nothing was ever inserted.
  const before = ctx.lookups.get(`${category}:${name.toLowerCase()}`)
    ?? ctx.lookups.get(`${category}:${lookupCodeOf(name).toLowerCase()}`);
  const id = await ensureLookup(ctx.tx, ctx.lookups, category, name);
  if (id === null) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'name', businessKey: name,
      severity: 'ERROR', code: 'LOOKUP_CREATE_FAILED',
      message: `Could not create the ${category.replace(/_/g, ' ').toLowerCase()} value "${name}".`,
    });
    return;
  }

  // Set B optionally supplies an explicit code and an Is Active flag for these
  // masters (Cost Centre / Indent Type / PO Type). Applied on top of whatever
  // ensureLookup() just resolved/created — never overwrites `name` itself,
  // which stays the sheet's own row identity.
  const explicitCode = (ctx.values.code ?? '').trim();
  const activeRaw = (ctx.values.is_active ?? '').trim();
  if (explicitCode || activeRaw) {
    const isActive = activeRaw ? isTruthyFlag(activeRaw) : null;
    await ctx.tx.query(
      `UPDATE lookups
          SET code = CASE WHEN $2 <> '' THEN $2 ELSE code END,
              is_active = COALESCE($3, is_active),
              updated_at = now()
        WHERE id = $1
          AND (code, is_active) IS DISTINCT FROM
              (CASE WHEN $2::text <> '' THEN $2::text ELSE code END,
               COALESCE($3::boolean, is_active))`,
      [id, explicitCode, isActive],
    );
  }

  if (before === undefined) ctx.outcome.inserted += 1;
  else ctx.outcome.skipped += 1;
}

/**
 * Machine-Machine sheet -> MACHINE lookups, cascading from DEPARTMENT
 * (migration 015 / lookup.routes.ts's PARENT_OF['MACHINE'] = 'DEPARTMENT').
 *
 * Unlike PO Type / Indent Type / Cost Centre, the parent Department is NOT
 * auto-created here — a machine sheet is not the migration source for the
 * Department master, and silently inventing a department from a typo would
 * misfile real equipment. An unresolvable Department is rejected with a
 * clear, row-specific error instead.
 */
async function syncMachineSheet(ctx: RowContext): Promise<void> {
  const machineNo = (ctx.values.machine_no ?? '').trim();
  const departmentName = (ctx.values.department ?? '').trim();
  if (!machineNo) { ctx.outcome.skipped += 1; return; }
  if (!departmentName) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Department', businessKey: machineNo,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `Machine ${machineNo} has no Department in the sheet.`,
    });
    return;
  }

  const departmentId = ctx.lookups.get(`DEPARTMENT:${departmentName.toLowerCase()}`);
  if (departmentId === undefined) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Department', businessKey: machineNo,
      severity: 'ERROR', code: 'DEPARTMENT_NOT_FOUND',
      message: `Machine ${machineNo}: department "${departmentName}" does not exist in the ERP. Create it in Supporting Masters first — a machine sheet does not create departments.`,
      incoming: { machineNo, departmentName },
    });
    return;
  }

  const before = ctx.lookups.get(`MACHINE:${machineNo.toLowerCase()}`);
  const code = machineNo.toUpperCase().replace(/[^A-Z0-9-]+/g, '_').slice(0, 40) || 'MACHINE';

  // A machine that is already here and unchanged costs nothing. The upsert
  // below rewrote every row on every run (`updated_at = now()` made each one a
  // real UPDATE), so an idle system reported 167 machines "updated" every 15
  // minutes and queued the same number of replica changes each time.
  if (before !== undefined) {
    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE lookups SET name = $2, parent_id = $3, updated_at = now()
        WHERE id = $1 AND (name, parent_id) IS DISTINCT FROM ($2::text, $3::bigint)
        RETURNING id`,
      [before, machineNo, departmentId],
    );
    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
    return;
  }

  const upserted = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO lookups (category, code, name, parent_id, extra)
     VALUES ('MACHINE',$1,$2,$3,'{"seed":"google-sync"}'::jsonb)
     ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL
       DO UPDATE SET name = EXCLUDED.name, parent_id = EXCLUDED.parent_id, updated_at = now()
     RETURNING id`,
    [code, machineNo, departmentId],
  );
  if (!upserted) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Machine No', businessKey: machineNo,
      severity: 'ERROR', code: 'LOOKUP_CREATE_FAILED',
      message: `Could not create or update machine "${machineNo}".`,
    });
    return;
  }
  ctx.lookups.set(`MACHINE:${machineNo.toLowerCase()}`, Number(upserted.id));
  ctx.lookups.set(`MACHINE:${code.toLowerCase()}`, Number(upserted.id));

  ctx.outcome.inserted += 1;
}

/** Parses a sheet "Is Active"-style flag. Blank stays unspecified (returns null upstream). */
function isTruthyFlag(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === 'y' || v === '1' || v === 'active';
}

async function syncSupplierRow(ctx: RowContext): Promise<void> {
  const name = (ctx.values.supplier_name ?? '').trim();
  if (!name) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Supplier Name', businessKey: null,
      severity: 'ERROR', code: 'REQUIRED', message: 'Supplier Name is required.',
    });
    return;
  }

  // Set B supplies Supplier Code as the sheet's own key. When present it takes
  // priority for matching (two suppliers can share a name); a sheet without a
  // code keeps matching by name exactly as before (Set A behaviour, unchanged).
  const sheetCode = (ctx.values.supplier_code ?? '').trim();
  const existing = sheetCode
    ? await txQueryOne<{ id: number; supplier_code: string }>(
        ctx.tx, 'SELECT id, supplier_code FROM suppliers WHERE upper(supplier_code) = upper($1) AND deleted_at IS NULL', [sheetCode],
      )
    : await txQueryOne<{ id: number; supplier_code: string }>(
        ctx.tx, 'SELECT id, supplier_code FROM suppliers WHERE lower(supplier_name) = lower($1) AND deleted_at IS NULL', [name],
      );

  const activeRaw = (ctx.values.is_active ?? '').trim();
  // A currency is a three-letter code. Anything else in that cell is not one.
  const currencyRaw = (ctx.values.currency_code ?? '').trim().toUpperCase();
  const fields = {
    address: ctx.values.address ?? '',
    state: ctx.values.state ?? '',
    city: ctx.values.city ?? '',
    country: ctx.values.country ?? '',
    mobile_no: ctx.values.mobile_no ?? '',
    email: ctx.values.email ?? '',
    gst_no: (ctx.values.gst_no ?? '').toUpperCase(),
    payment_terms: ctx.values.payment_terms ?? '',
    currency_code: /^[A-Z]{3}$/.test(currencyRaw) ? currencyRaw : '',
    contact_person: ctx.values.contact_person ?? '',
    pin_code: ctx.values.pin_code ?? '',
    is_active: activeRaw ? isTruthyFlag(activeRaw) : null,
  };

  if (existing) {
    // Unchanged rows are not rewritten -- see the note on the item sync above.
    // A blank sheet cell keeps the supplier's existing value, for the same
    // reason as on items: the live sheet heads these columns "Email ID",
    // "Currancy" and "Zip", none of which used to be recognised, so every sync
    // blanked the email and pin code an administrator had entered.
    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE suppliers
          SET supplier_name = $2,
              address = COALESCE(NULLIF($3, ''), address), state = COALESCE(NULLIF($4, ''), state),
              city = COALESCE(NULLIF($5, ''), city), country = COALESCE(NULLIF($6, ''), country),
              mobile_no = COALESCE(NULLIF($7, ''), mobile_no), email = COALESCE(NULLIF($8, ''), email),
              gst_no = COALESCE(NULLIF($9, ''), gst_no),
              payment_terms = COALESCE(NULLIF($10, ''), payment_terms),
              currency_code = COALESCE(NULLIF($11, ''), currency_code),
              contact_person = COALESCE(NULLIF($12, ''), contact_person),
              pin_code = COALESCE(NULLIF($13, ''), pin_code), is_active = COALESCE($14, is_active),
              updated_at = now()
        WHERE id = $1
          AND (supplier_name, address, state, city, country, mobile_no, email, gst_no,
               payment_terms, currency_code, contact_person, pin_code, is_active)
              IS DISTINCT FROM
              ($2::text, COALESCE(NULLIF($3::text, ''), address), COALESCE(NULLIF($4::text, ''), state),
               COALESCE(NULLIF($5::text, ''), city), COALESCE(NULLIF($6::text, ''), country),
               COALESCE(NULLIF($7::text, ''), mobile_no), COALESCE(NULLIF($8::text, ''), email),
               COALESCE(NULLIF($9::text, ''), gst_no), COALESCE(NULLIF($10::text, ''), payment_terms),
               COALESCE(NULLIF($11::text, ''), currency_code), COALESCE(NULLIF($12::text, ''), contact_person),
               COALESCE(NULLIF($13::text, ''), pin_code), COALESCE($14::boolean, is_active))
        RETURNING id`,
      [existing.id, name, fields.address, fields.state, fields.city, fields.country,
       fields.mobile_no, fields.email, fields.gst_no, fields.payment_terms, fields.currency_code,
       fields.contact_person, fields.pin_code, fields.is_active],
    );
    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
    return;
  }

  let code = sheetCode;
  if (!code) {
    const codeRow = await txQueryOne<{ max_num: string | null }>(
      ctx.tx,
      `SELECT MAX(CAST(substring(supplier_code FROM 'SUP-([0-9]+)$') AS INTEGER)) AS max_num
         FROM suppliers WHERE supplier_code ~ '^SUP-[0-9]+$'`,
    );
    code = `SUP-${String(Number(codeRow?.max_num ?? 0) + 1).padStart(4, '0')}`;
  }

  await ctx.tx.query(
    `INSERT INTO suppliers (supplier_code, supplier_name, address, state, city, country,
                            mobile_no, email, gst_no, payment_terms, currency_code,
                            contact_person, pin_code, is_active, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'Imported from Google Sheets')`,
    [code, name, fields.address, fields.state, fields.city, fields.country || 'India',
     fields.mobile_no, fields.email, fields.gst_no, fields.payment_terms, fields.currency_code || 'INR',
     fields.contact_person, fields.pin_code, fields.is_active ?? true],
  );
  ctx.outcome.inserted += 1;
}

/**
 * A unit of measure is a short word ("NOS", "KG", "Sq.Mtr"). The live sheet's
 * Unit column also holds cells Google has re-rendered as dates or bare numbers
 * ("31-12-99", "12"); those are slips in the sheet, not units, and must not be
 * turned into unit master records.
 */
function looksLikeUnit(value: string): boolean {
  return /^[A-Za-z][A-Za-z .\/-]{0,14}$/.test(value.trim());
}

async function syncItemRow(ctx: RowContext): Promise<void> {
  const code = (ctx.values.item_code ?? '').trim();
  // The live Item Master carries BOTH "Item Name" and "Item Description", and
  // 1,196 of its 3,213 rows fill in only the name. Requiring the description
  // column alone rejected every one of them on every run, so those items never
  // reached the ERP. The name is the description when no longer one is given.
  const description = ((ctx.values.item_description ?? '').trim() || (ctx.values.item_name ?? '').trim());

  if (!code || !description) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber,
      column: !code ? 'Item Code' : 'Item Description', businessKey: code || null,
      severity: 'ERROR', code: 'REQUIRED',
      message: !code ? 'Item Code is required.' : `Item ${code} has no name or description.`,
    });
    return;
  }

  // The same Item Code on two rows used to be applied twice — the second row
  // overwrote the first, and the next run did it again, forever. The first row
  // wins and the repeat is reported once so it can be corrected in the sheet.
  const dedupeKey = code.toUpperCase();
  if (ctx.seenKeys.has(dedupeKey)) {
    ctx.outcome.skipped += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: code,
      severity: 'WARNING', code: 'DUPLICATE_KEY',
      message: `Item Code ${code} appears more than once in the sheet. The first row was used; this row was ignored.`,
    });
    return;
  }
  ctx.seenKeys.add(dedupeKey);

  const L = async (category: string, field: string) =>
    ensureLookup(ctx.tx, ctx.lookups, category, ctx.values[field] ?? '');

  const unitRaw = (ctx.values.uom ?? '').trim();
  const [itemType, department, costCentre, mainGroup, subGroup, indentType, uom] = await Promise.all([
    L('ITEM_TYPE', 'item_type'), L('DEPARTMENT', 'department'), L('COST_CENTRE', 'cost_centre'),
    L('MAIN_GROUP', 'main_group'), L('SUB_MAIN_GROUP', 'sub_main_group'),
    L('INDENT_TYPE', 'indent_type'),
    looksLikeUnit(unitRaw) ? ensureLookup(ctx.tx, ctx.lookups, 'UOM', unitRaw) : Promise.resolve(null),
  ]);
  if (unitRaw && !looksLikeUnit(unitRaw)) {
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Unit', businessKey: code,
      severity: 'WARNING', code: 'INVALID_UNIT', rawValue: unitRaw,
      message: `Item ${code}: "${unitRaw}" is not a unit of measure. The item's existing unit was kept — correct the Unit cell in the sheet.`,
    });
  }

  const existing = await txQueryOne<{ id: number }>(
    ctx.tx, 'SELECT id FROM items WHERE upper(item_code) = upper($1) AND deleted_at IS NULL', [code],
  );

  // Set B stock-planning fields. Blank cells leave the existing value alone on
  // update (COALESCE) so a partially-filled sheet can't erase what an
  // administrator already set through the UI; on insert a blank is just NULL.
  const minStock = parseNumericInput(ctx.values.min_stock);
  const maxStock = parseNumericInput(ctx.values.max_stock);
  const reorderLevel = parseNumericInput(ctx.values.reorder_level);
  const reorderQty = parseNumericInput(ctx.values.reorder_qty);
  const standardRate = parseNumericInput(ctx.values.standard_rate);
  const gstRate = parseNumericInput(ctx.values.gst_rate);
  const activeRaw = (ctx.values.is_active ?? '').trim();
  const isActive = activeRaw ? isTruthyFlag(activeRaw) : null;
  const qcRaw = (ctx.values.qc_required ?? '').trim();
  const qcRequired = qcRaw ? isTruthyFlag(qcRaw) : null;

  const params = [
    description, itemType, department, costCentre, mainGroup, subGroup,
    indentType, uom, ctx.values.hsn_code ?? '', ctx.values.item_specification ?? '',
    minStock, maxStock, reorderLevel, reorderQty, standardRate, gstRate,
  ];

  if (existing) {
    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE items
          SET item_description = $2,
              item_type_id = COALESCE($3, item_type_id), department_id = COALESCE($4, department_id),
              cost_centre_id = COALESCE($5, cost_centre_id), main_group_id = COALESCE($6, main_group_id),
              sub_main_group_id = COALESCE($7, sub_main_group_id),
              indent_type_id = COALESCE($8, indent_type_id), uom_id = COALESCE($9, uom_id),
              hsn_code = COALESCE(NULLIF($10, ''), hsn_code),
              item_specification = COALESCE(NULLIF($11, ''), item_specification),
              min_stock = COALESCE($12, min_stock), max_stock = COALESCE($13, max_stock),
              reorder_level = COALESCE($14, reorder_level), reorder_qty = COALESCE($15, reorder_qty),
              standard_rate = COALESCE($16, standard_rate), gst_rate = COALESCE($17, gst_rate),
              is_active = COALESCE($18, is_active),
              qc_required = COALESCE($19, qc_required),
              updated_at = now()
        WHERE id = $1
          AND (item_description, item_type_id, department_id, cost_centre_id, main_group_id,
               sub_main_group_id, indent_type_id, uom_id, hsn_code, item_specification,
               min_stock, max_stock, reorder_level, reorder_qty, standard_rate, gst_rate, is_active, qc_required)
              IS DISTINCT FROM
              ($2::text, COALESCE($3::bigint, item_type_id), COALESCE($4::bigint, department_id),
               COALESCE($5::bigint, cost_centre_id), COALESCE($6::bigint, main_group_id),
               COALESCE($7::bigint, sub_main_group_id), COALESCE($8::bigint, indent_type_id),
               COALESCE($9::bigint, uom_id),
               COALESCE(NULLIF($10::text, ''), hsn_code), COALESCE(NULLIF($11::text, ''), item_specification),
               COALESCE($12::numeric, min_stock), COALESCE($13::numeric, max_stock),
               COALESCE($14::numeric, reorder_level), COALESCE($15::numeric, reorder_qty),
               COALESCE($16::numeric, standard_rate), COALESCE($17::numeric, gst_rate),
               COALESCE($18::boolean, is_active),
               COALESCE($19::boolean, qc_required))
        RETURNING id`,
      [existing.id, ...params, isActive, qcRequired],
    );
    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
  } else {
    await ctx.tx.query(
      `INSERT INTO items (item_code, item_description, item_type_id, department_id, cost_centre_id,
                          main_group_id, sub_main_group_id, indent_type_id, uom_id, hsn_code,
                          item_specification, min_stock, max_stock, reorder_level, reorder_qty,
                          standard_rate, gst_rate, is_active, source_date, source_time, qc_required)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
      [code, ...params, isActive ?? true,
       ctx.values.source_date && /^\d{4}-\d{2}-\d{2}$/.test(ctx.values.source_date) ? ctx.values.source_date : null,
       ctx.values.source_time ?? '', qcRequired ?? false],
    );
    ctx.outcome.inserted += 1;
  }
}

/**
 * Reconciles the database items against the authoritative source sheet.
 * Preserves transaction-referenced items while marking unreferenced excess items deleted.
 */
async function reconcileItemsMaster(ctx: { tx: Queryable; seenKeys: Set<string>; outcome: SheetOutcome }): Promise<void> {
  if (ctx.seenKeys.size === 0) return;
  const activeCodes = Array.from(ctx.seenKeys).map((k) => k.toUpperCase());

  // 1. Ensure all items present in the authoritative source sheet are active.
  //    A code can have several soft-deleted rows (the old inventory sync re-created
  //    sheet codes on every run), but only ONE live row may exist per code — so an
  //    inactive live row is re-activated, and a soft-deleted row is restored only
  //    when the code has no live row, and then only the most recent one.
  await ctx.tx.query(
    `UPDATE items
        SET is_active = TRUE
      WHERE upper(item_code) = ANY($1::text[])
        AND deleted_at IS NULL AND is_active = FALSE`,
    [activeCodes],
  );
  await ctx.tx.query(
    `UPDATE items
        SET deleted_at = NULL, is_active = TRUE
      WHERE id IN (
        SELECT DISTINCT ON (upper(d.item_code)) d.id
          FROM items d
         WHERE upper(d.item_code) = ANY($1::text[])
           AND d.deleted_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM items a
                            WHERE upper(a.item_code) = upper(d.item_code) AND a.deleted_at IS NULL)
         ORDER BY upper(d.item_code), d.deleted_at DESC, d.id DESC)`,
    [activeCodes],
  );

  // 2. Transaction-referenced items not in the authoritative sheet: preserve for FKs, mark inactive
  await ctx.tx.query(
    `UPDATE items
        SET is_active = FALSE, deleted_at = NULL
      WHERE upper(item_code) != ALL($1::text[])
        AND deleted_at IS NULL
        AND is_active = TRUE
        AND id IN (
          SELECT item_id FROM purchase_indent_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM purchase_order_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM grn_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM requisition_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM stock_ledger WHERE item_id IS NOT NULL
        )`,
    [activeCodes],
  );

  // 3. Stale excess items not in authoritative sheet and NOT referenced anywhere: soft-delete
  const pruned = await txQuery<{ id: number }>(
    ctx.tx,
    `UPDATE items
        SET deleted_at = now(), is_active = FALSE
      WHERE upper(item_code) != ALL($1::text[])
        AND deleted_at IS NULL
        AND id NOT IN (
          SELECT item_id FROM purchase_indent_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM purchase_order_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM grn_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM requisition_lines WHERE item_id IS NOT NULL
          UNION
          SELECT item_id FROM stock_ledger WHERE item_id IS NOT NULL
        )
      RETURNING id`,
    [activeCodes],
  );

  if (pruned.length > 0) {
    logger.info(`Reconciled items master: ${pruned.length} excess unreferenced stale items marked deleted.`);
  }
}

async function syncUserRow(ctx: RowContext): Promise<void> {
  const employeeId = (ctx.values.employee_id ?? '').trim();
  const name = (ctx.values.employee_name ?? '').trim();

  if (!employeeId || !name) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber,
      column: !employeeId ? 'Employee ID' : 'Employee Name', businessKey: employeeId || null,
      severity: 'ERROR', code: 'REQUIRED', message: 'Employee ID and Employee Name are both required.',
    });
    return;
  }

  const existing = await txQueryOne<{ id: number }>(
    ctx.tx, 'SELECT id FROM users WHERE employee_id = $1 AND deleted_at IS NULL', [employeeId],
  );

  // Set B adds Email / Department / Mobile to the synced profile fields.
  // Role and Is Active are still deliberately NOT synced — account activation
  // and role grants stay ERP-owned security decisions, never set by a
  // spreadsheet (unchanged from Set A; see the INSERT below).
  const department = await ensureLookup(ctx.tx, ctx.lookups, 'DEPARTMENT', ctx.values.department ?? '');

  if (existing) {
    // Unchanged rows are not rewritten -- see the note on the item sync above.
    // Designation follows the same rule as the rest: the live User Master has
    // no Designation column at all, so writing the (always blank) sheet value
    // would erase every designation set in the ERP.
    const changed = await txQuery<{ id: number }>(
      ctx.tx,
      `UPDATE users
          SET employee_name = $2, designation = COALESCE(NULLIF($3, ''), designation),
              email = COALESCE(NULLIF($4, ''), email),
              mobile_no = COALESCE(NULLIF($5, ''), mobile_no), department_id = COALESCE($6, department_id),
              updated_at = now()
        WHERE id = $1
          AND (employee_name, designation, email, mobile_no, department_id)
              IS DISTINCT FROM
              ($2::text, COALESCE(NULLIF($3::text, ''), designation), COALESCE(NULLIF($4::text, ''), email),
               COALESCE(NULLIF($5::text, ''), mobile_no), COALESCE($6::bigint, department_id))
        RETURNING id`,
      [existing.id, name, ctx.values.designation ?? '', ctx.values.email ?? '', ctx.values.mobile_no ?? '', department],
    );
    if (changed.length > 0) ctx.outcome.updated += 1; else ctx.outcome.skipped += 1;
  } else {
    // New users arrive INACTIVE with an unusable password hash. An administrator
    // must activate them and set a password — a spreadsheet must never be able to
    // create a usable login.
    const created = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO users (employee_id, employee_name, designation, email, mobile_no, department_id,
                          password_hash, is_active, must_change_password)
       VALUES ($1,$2,$3,$4,$5,$6,'!',FALSE,TRUE)
       RETURNING id`,
      [employeeId, name, ctx.values.designation ?? '', ctx.values.email ?? '', ctx.values.mobile_no ?? '', department],
    );
    if (created) {
      await ctx.tx.query(
        "INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE code = 'VIEWER' ON CONFLICT DO NOTHING",
        [created.id],
      );
    }
    ctx.outcome.inserted += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: null, businessKey: employeeId,
      severity: 'WARNING', code: 'USER_INACTIVE',
      message: `User ${employeeId} (${name}) was created as INACTIVE with Viewer role. An administrator must activate the account and set a password before it can sign in.`,
    });
  }

  // Populate HOD Name onto DEPARTMENT lookup extra field if provided in sheet
  const deptName = (ctx.values.dept_name ?? ctx.values.department ?? '').trim();
  const hodName = (ctx.values.hod_name ?? '').trim();
  if (deptName && hodName) {
    await ctx.tx.query(
      `UPDATE lookups
          SET extra = jsonb_set(COALESCE(extra, '{}'::jsonb), '{hodName}', to_jsonb($1::text))
        WHERE category = 'DEPARTMENT'
          AND (upper(code) = upper($2) OR upper(name) = upper($2))
          AND deleted_at IS NULL`,
      [hodName, deptName],
    );
  }
}

const MONTH_NAMES: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

function parseDateRobust(raw: unknown): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;

  const dMonMatch = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
  if (dMonMatch) {
    const day = dMonMatch[1]!.padStart(2, '0');
    const monStr = dMonMatch[2]!.toLowerCase();
    const month = MONTH_NAMES[monStr];
    let year = dMonMatch[3]!;
    if (year.length === 2) year = '20' + year;
    if (month) return `${year}-${month}-${day}`;
  }

  if (/^\d{5}$/.test(s)) {
    const serial = parseInt(s, 10);
    const utcDays = serial - 25569;
    const date = new Date(utcDays * 86400 * 1000);
    return date.toISOString().slice(0, 10);
  }

  const dmyMatch = s.match(/^(\d{1,2})[\/\.-](\d{1,2})[\/\.-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1]!.padStart(2, '0');
    const month = dmyMatch[2]!.padStart(2, '0');
    let year = dmyMatch[3]!;
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }

  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return null;
}

function parseSheetDate(val: string | null | undefined): string {
  if (!val || !val.trim()) return new Date().toISOString().slice(0, 10);
  const robust = parseDateRobust(val);
  if (robust) return robust;

  const s = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Indian numeric format DD/MM/YYYY or DD-MM-YYYY
  const mParts = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (mParts) {
    const day = mParts[1]!.padStart(2, '0');
    const month = mParts[2]!.padStart(2, '0');
    let year = mParts[3]!;
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }

  // Textual months e.g. "3-Apr-2026", "1 October 2026", "24-Mar-2026"
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  return new Date().toISOString().slice(0, 10);
}

/**
 * The live item a sheet row refers to — by code, else by description — without
 * creating one. A transaction sheet may use a different code for the same item
 * (the purchase code "CCETP625075" for item "FCETP62.5 X 0.75"), so a row is
 * often matched by its description and stored under the item master's code.
 */
async function findItem(
  tx: Queryable,
  code: string,
  description: string,
): Promise<{ id: number; item_code: string; item_description: string } | null> {
  let it = await txQueryOne<{ id: number; item_code: string; item_description: string }>(
    tx,
    'SELECT id, item_code, item_description FROM items WHERE upper(item_code) = upper($1) AND deleted_at IS NULL LIMIT 1',
    [code],
  );
  if (!it && description) {
    it = await txQueryOne<{ id: number; item_code: string; item_description: string }>(
      tx,
      'SELECT id, item_code, item_description FROM items WHERE lower(item_description) = lower($1) AND deleted_at IS NULL LIMIT 1',
      [description],
    );
  }
  return it;
}

async function resolveOrCreateItem(
  tx: Queryable,
  code: string,
  description: string,
  uomId: number | null,
): Promise<{ id: number; itemCode: string; itemDescription: string }> {
  const it = await findItem(tx, code, description);
  if (!it) {
    const cleanCode = code || ('ITM_' + Math.random().toString(36).slice(2, 8).toUpperCase());
    const cleanDesc = description || cleanCode;
    const ins = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO items (item_code, item_description, uom_id, is_active, live_stock_qty)
       VALUES ($1, $2, $3, TRUE, 0)
       RETURNING id`,
      [cleanCode, cleanDesc, uomId],
    );
    return { id: Number(ins!.id), itemCode: cleanCode, itemDescription: cleanDesc };
  }
  return { id: Number(it.id), itemCode: it.item_code, itemDescription: it.item_description };
}

async function resolveOrCreateSupplier(
  tx: Queryable,
  supplierName: string,
  supplierCode?: string,
): Promise<number> {
  const cleanName = supplierName.trim() || 'General Supplier';
  let s = await txQueryOne<{ id: number }>(
    tx,
    'SELECT id FROM suppliers WHERE lower(supplier_name) = lower($1) AND deleted_at IS NULL LIMIT 1',
    [cleanName],
  );
  if (!s && supplierCode) {
    s = await txQueryOne<{ id: number }>(
      tx,
      'SELECT id FROM suppliers WHERE upper(supplier_code) = upper($1) AND deleted_at IS NULL LIMIT 1',
      [supplierCode.trim()],
    );
  }
  if (!s) {
    const code = supplierCode?.trim() || ('SUP_' + Math.random().toString(36).slice(2, 8).toUpperCase());
    const ins = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO suppliers (supplier_code, supplier_name, is_active)
       VALUES ($1, $2, TRUE)
       RETURNING id`,
      [code, cleanName],
    );
    return Number(ins!.id);
  }
  return Number(s.id);
}

/**
 * The owner's cutover rule (2026-10-22): new indents and POs are made in the ERP, which
 * continues each register series; the sync keeps importing the sheet's own rows but refuses
 * a sheet row whose number the ERP has already issued - reported as a conflict, never
 * imported, merged into the ERP document or linked to it. Numbers are compared without
 * their zero padding (the ERP issued Z/PM/0381 while the register writes Z/PM/00381).
 * ERP-made documents are the ones with created_by set; the sync never sets it.
 */
export function normalizeDocNo(no: string): string {
  const s = no.trim().toUpperCase();
  const m = /^(.*\/)0*(\d+)$/.exec(s);
  return m ? `${m[1]}${Number(m[2])}` : s;
}

/** Per sheet run (keyed by its seenKeys set): the numbers the ERP itself issued. */
const erpNumbersByRun = new WeakMap<object, Map<string, { no: string; createdAt: string }>>();

async function erpIssuedNumber(ctx: RowContext, kind: 'INDENT' | 'PO' | 'REQUISITION', docNo: string) {
  let issued = erpNumbersByRun.get(ctx.seenKeys);
  if (!issued) {
    issued = new Map();
    for (const [k, table, column] of [
      ['INDENT', 'purchase_indent_headers', 'indent_no'],
      ['PO', 'purchase_order_headers', 'po_no'],
      ['REQUISITION', 'requisition_headers', 'requisition_no'],
    ] as const) {
      const rows = await txQuery<{ no: string; created_at: string }>(
        ctx.tx, `SELECT ${column} AS no, created_at FROM ${table} WHERE created_by IS NOT NULL`,
      );
      for (const r of rows) issued.set(`${k}|${normalizeDocNo(r.no)}`, { no: r.no, createdAt: String(r.created_at) });
    }
    erpNumbersByRun.set(ctx.seenKeys, issued);
  }
  return issued.get(`${kind}|${normalizeDocNo(docNo)}`) ?? null;
}

function refuseErpNumber(ctx: RowContext, kind: 'Indent' | 'PO' | 'GRN' | 'Requisition', sheetNo: string, erpNo: string, column: string, about: string): void {
  ctx.outcome.conflicts += 1;
  ctx.errors.push({
    sheet: ctx.sheet, row: ctx.rowNumber, column, businessKey: about, severity: 'CONFLICT',
    code: kind === 'Indent' ? 'INDENT_NUMBER_ISSUED_BY_ERP' : kind === 'PO' ? 'PO_NUMBER_ISSUED_BY_ERP' : kind === 'Requisition' ? 'REQUISITION_NUMBER_ISSUED_BY_ERP' : 'GRN_NUMBER_ISSUED_BY_ERP',
    message: `${kind} number ${sheetNo} was already issued by the ERP (${erpNo}). Since the cutover the ERP issues these numbers, `
      + 'so this sheet row was not imported, merged or linked. Enter the document in the ERP, or give the sheet row its own number.',
    existing: { erpNumber: erpNo },
    incoming: { sheetNumber: sheetNo },
  });
}

async function syncPurchaseIndentRow(ctx: RowContext): Promise<void> {
  const indentNo = (ctx.values.indent_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const qty = parseNumericInput(ctx.values.indent_qty);
  if (!indentNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (indentNo && !itemCode) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: indentNo,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `Indent ${indentNo} row ${ctx.rowNumber} is missing Item Code.`,
      incoming: { indentNo },
    });
    return;
  }
  if (!indentNo && itemCode) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent No', businessKey: itemCode,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `Indent row ${ctx.rowNumber} for item "${itemCode}" is missing Indent Number.`,
      incoming: { itemCode },
    });
    return;
  }
  if (qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Qty', businessKey: `${indentNo} / ${itemCode}`,
      severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
      message: `Indent ${indentNo} item "${itemCode}" on row ${ctx.rowNumber} has missing or non-positive quantity (${ctx.values.indent_qty ?? 'blank'}). Quarantined for review.`,
      incoming: { indentNo, itemCode, indentQty: ctx.values.indent_qty },
    });
    return;
  }
  const erpIndent = await erpIssuedNumber(ctx, 'INDENT', indentNo);
  if (erpIndent) { refuseErpNumber(ctx, 'Indent', indentNo, erpIndent.no, 'Indent No', `${indentNo} / ${itemCode}`); return; }

  // 1. Already in the ERP? The line may be stored under the item master's code
  //    rather than the sheet's (see findItem), so it is matched by the resolved
  //    item as well as by the sheet's own code and description. Matching only the
  //    sheet code — and comparing the stored DESCRIPTION with that code — missed
  //    such lines, and every 15-minute scheduled sync appended them again
  //    (62 lines x 38 runs in production, 2026-10-14..16).
  const sheetDesc = (ctx.values.item_description ?? '').trim();
  // Some sheets carry the DESCRIPTION in the code column (Purchase Order: "Brown Corrugated
  // Box 330X330X215 5ply PB20" with a blank description) — so, like resolveOrCreateItem,
  // fall back to the code cell as the description.
  const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
  const existingLines = await txQuery<{ id: number; indent_qty: string; status: string }>(
    ctx.tx,
    `SELECT l.id, l.indent_qty, h.status
       FROM purchase_indent_lines l
       JOIN purchase_indent_headers h ON h.id = l.indent_id
      WHERE h.indent_no = $1
        AND (l.item_id = $2 OR upper(l.item_code) = upper($3) OR lower(l.item_description) = lower($3)
             OR ($4 <> '' AND lower(l.item_description) = lower($4)))`,
    [indentNo, known?.id ?? null, itemCode, sheetDesc],
  );

  // One indent can list the same item more than once (ZI/RM/0005: 150 and 300 Kg),
  // so rows and stored lines are matched one-for-one by quantity.
  const match = matchSheetLine(
    ctx,
    // Keyed by the sheet's own code: stable for every row of this run, even after
    // the first row created the item.
    `${indentNo}|${itemCode.toUpperCase()}`,
    Number(qty).toFixed(4),
    existingLines.map((l) => Number(l.indent_qty).toFixed(4)),
  );
  if (match !== 'NEW') {
    if (match === 'CHANGED') {
      const held = existingLines.map((l) => l.indent_qty).join(', ');
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Qty',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Indent ${indentNo} line ${itemCode}: the sheet says ${qty} but the ERP holds ${held} (document is ${existingLines[0]!.status}). The ERP value has been kept.`,
        existing: { indentQty: held, status: existingLines[0]!.status },
        incoming: { indentQty: qty },
      });
    } else {
      ctx.outcome.skipped += 1;
    }
    return;
  }

  // 1b. An item this indent does not hold yet. If one of its old lines has lost its
  //     sheet row, this row most likely replaces it: hold it for review, add nothing.
  if (existingLines.length === 0) {
    const lost = await replacedLines(ctx, 'indent', indentNo);
    if (lost.length > 0) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'ITEM_CHANGED',
        message: `Indent ${indentNo}: the sheet lists ${itemCode} (${qty}), which this indent does not hold, while its line(s) `
          + `${lost.map((l) => `${l.item_code} (${Number(l.qty)})`).join(', ')} are no longer in the sheet. The item was probably `
          + 'changed in the sheet, so nothing was added. Correct the indent in the ERP, or the sheet row.',
        existing: { lines: lost },
        incoming: { itemCode, indentQty: qty },
      });
      return;
    }
  }

  // 2. Resolve lookups
  const rawDate = ctx.values.date || ctx.values.source_date || '';
  const indentDate = parseSheetDate(rawDate);
  const rawTime = (ctx.values.time || ctx.values.source_time || '').trim();

  const indentTypeName = (ctx.values.indent_type ?? '').trim() || 'Consumable';
  const indentTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'INDENT_TYPE', indentTypeName);

  const deptName = (ctx.values.department ?? '').trim();
  const departmentId = deptName ? (ctx.lookups.get(`DEPARTMENT:${deptName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'DEPARTMENT', deptName)) : null;

  const ccName = (ctx.values.cost_centre ?? '').trim();
  const costCentreId = ccName ? (ctx.lookups.get(`COST_CENTRE:${ccName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'COST_CENTRE', ccName)) : null;

  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;

  // 3. Resolve Header
  let header = await txQueryOne<{ id: number; status: string; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, created_by FROM purchase_indent_headers WHERE indent_no = $1',
    [indentNo],
  );
  // Never add a sheet line to a document the ERP made (cutover rule above).
  if (header?.created_by != null) { refuseErpNumber(ctx, 'Indent', indentNo, indentNo, 'Indent No', `${indentNo} / ${itemCode}`); return; }

  if (!header) {
    const rawStatus = (ctx.values.status || ctx.values.indent_approval || '').trim();
    const isApproved = /approv/i.test(rawStatus) || Boolean(ctx.values.approved_date);
    const status = isApproved ? 'APPROVED' : 'PENDING_APPROVAL';
    const approvedAt = isApproved ? indentDate : null;

    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO purchase_indent_headers
         (indent_no, indent_date, indent_time, indent_type_id, department_id, cost_centre_id, remarks, status, approved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [indentNo, indentDate, rawTime, indentTypeId, departmentId, costCentreId, (ctx.values.remarks ?? '').trim(), status, approvedAt],
    );
    header = { id: Number(insH!.id), status, created_by: null };
  }

  // 4. Resolve Item
  const itemDesc = (ctx.values.item_description ?? '').trim() || itemCode;
  const item = await resolveOrCreateItem(ctx.tx, itemCode, itemDesc, uomId);

  // 5. Insert Line
  const nextLineNo = (await txQueryOne<{ n: number }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM purchase_indent_lines WHERE indent_id = $1',
    [header.id],
  ))?.n ?? 1;

  const itemSpec = (ctx.values.item_specification ?? '').trim();
  await ctx.tx.query(
    `INSERT INTO purchase_indent_lines
       (indent_id, line_no, item_id, item_code, item_description, indent_qty, uom_id,
        item_specification, department_id, cost_centre_id, remarks)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      header.id, nextLineNo, item.id, item.itemCode, item.itemDescription,
      qty, uomId, itemSpec, departmentId, costCentreId, (ctx.values.remarks ?? '').trim(),
    ],
  );

  ctx.outcome.inserted += 1;
}

async function syncPurchaseOrderRow(ctx: RowContext): Promise<void> {
  const poNo = (ctx.values.po_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const qty = parseNumericInput(ctx.values.po_qty);
  const rate = parseNumericInput(ctx.values.rate) ?? 0;
  const discountPct = parseNumericInput(ctx.values.discount_pct) ?? 0;
  if (!poNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (poNo && !itemCode) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code', businessKey: poNo,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `PO ${poNo} row ${ctx.rowNumber} is missing Item Code.`,
      incoming: { poNo },
    });
    return;
  }
  if (!poNo && itemCode) {
    // The PO tab lists every indent line: one still waiting for its PO has an indent number
    // and no PO number yet. That is the normal state of the sheet, not a missing field.
    if ((ctx.values.indent_no ?? '').trim()) {
      ctx.outcome.skipped += 1;
      return;
    }
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'PO No', businessKey: itemCode,
      severity: 'ERROR', code: 'REQUIRED_FIELD_MISSING',
      message: `PO row ${ctx.rowNumber} for item "${itemCode}" is missing PO Number.`,
      incoming: { itemCode },
    });
    return;
  }
  if (qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'PO Qty', businessKey: `${poNo} / ${itemCode}`,
      severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
      message: `PO ${poNo} item "${itemCode}" on row ${ctx.rowNumber} has missing or non-positive quantity (${ctx.values.po_qty ?? 'blank'}). Quarantined for review.`,
      incoming: { poNo, itemCode, poQty: ctx.values.po_qty },
    });
    return;
  }
  const erpPo = await erpIssuedNumber(ctx, 'PO', poNo);
  if (erpPo) { refuseErpNumber(ctx, 'PO', poNo, erpPo.no, 'Po no', `${poNo} / ${itemCode}`); return; }
  // A sheet PO naming an indent number the ERP issued cannot say which indent it means
  // (the sheet's own, refused above, or the ERP's): held for review, never linked.
  const namedIndent = (ctx.values.indent_no ?? '').trim();
  const erpNamedIndent = namedIndent ? await erpIssuedNumber(ctx, 'INDENT', namedIndent) : null;
  if (erpNamedIndent) { refuseErpNumber(ctx, 'Indent', namedIndent, erpNamedIndent.no, 'Indent No', `${poNo} / ${itemCode}`); return; }

  // 1. Already in the ERP? Same matching as indent lines (see syncPurchaseIndentRow).
  const sheetDesc = (ctx.values.item_description ?? '').trim();
  // Some sheets carry the DESCRIPTION in the code column (Purchase Order: "Brown Corrugated
  // Box 330X330X215 5ply PB20" with a blank description) — so, like resolveOrCreateItem,
  // fall back to the code cell as the description.
  const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
  const existingLines = await txQuery<{ id: number; po_qty: string; rate: string; status: string }>(
    ctx.tx,
    `SELECT l.id, l.po_qty, l.rate, h.status
       FROM purchase_order_lines l
       JOIN purchase_order_headers h ON h.id = l.po_id
      WHERE h.po_no = $1
        AND (l.item_id = $2 OR upper(l.item_code) = upper($3) OR lower(l.item_description) = lower($3)
             OR ($4 <> '' AND lower(l.item_description) = lower($4)))`,
    [poNo, known?.id ?? null, itemCode, sheetDesc],
  );

  const signature = (q: unknown, r: unknown) => `${Number(q).toFixed(4)}@${Number(r).toFixed(4)}`;
  const match = matchSheetLine(
    ctx,
    `${poNo}|${itemCode.toUpperCase()}`,
    signature(qty, rate),
    existingLines.map((l) => signature(l.po_qty, l.rate)),
  );
  if (match !== 'NEW') {
    const existingLine = existingLines.find((l) => Number(l.po_qty) === Number(qty) && Number(l.rate) === Number(rate))
      ?? existingLines[0]!;
    const qtyDiffers = Number(existingLine.po_qty) !== Number(qty);
    const rateDiffers = Number(existingLine.rate) !== Number(rate);
    if (match === 'CHANGED') {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: qtyDiffers ? 'Po qty' : 'Rate/pc',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
        message: `PO ${poNo} line ${itemCode} differs from the sheet (document is ${existingLine.status}). The ERP value has been kept.`,
        existing: { poQty: existingLine.po_qty, rate: existingLine.rate, status: existingLine.status },
        incoming: { poQty: qty, rate },
      });
    } else {
      ctx.outcome.skipped += 1;
    }
    return;
  }

  // 1b. As for indents: an item this PO does not hold, while one of its old lines has
  //     lost its sheet row, is held for review rather than added beside it.
  if (existingLines.length === 0) {
    const lost = await replacedLines(ctx, 'po', poNo);
    if (lost.length > 0) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Item Code',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'ITEM_CHANGED',
        message: `PO ${poNo}: the sheet lists ${itemCode} (${qty} @ ${rate}), which this PO does not hold, while its line(s) `
          + `${lost.map((l) => `${l.item_code} (${Number(l.qty)})`).join(', ')} are no longer in the sheet. The item was probably `
          + 'changed in the sheet, so nothing was added. Correct the PO in the ERP, or the sheet row.',
        existing: { lines: lost },
        incoming: { itemCode, poQty: qty, rate },
      });
      return;
    }
  }

  // 2. Resolve lookups & dates
  const rawDate = ctx.values.date || ctx.values.source_date || '';
  const poDate = parseSheetDate(rawDate);
  const rawTime = (ctx.values.time || ctx.values.source_time || '').trim();

  const poTypeName = (ctx.values.po_type ?? '').trim() || 'Standard';
  const poTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'PO_TYPE', poTypeName);

  const supplierName = (ctx.values.supplier_name ?? '').trim() || (ctx.values.supplier ?? '').trim();
  const supplierCode = (ctx.values.supplier_code ?? '').trim();
  const supplierId = await resolveOrCreateSupplier(ctx.tx, supplierName, supplierCode);

  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;

  const rawDeliv = ctx.values.delivery_date || ctx.values.expected_date || '';
  const deliveryDate = rawDeliv ? parseSheetDate(rawDeliv) : null;

  const indentNo = (ctx.values.indent_no ?? '').trim();

  // 3. Resolve Header
  let header = await txQueryOne<{ id: number; status: string; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, created_by FROM purchase_order_headers WHERE po_no = $1',
    [poNo],
  );
  if (header?.created_by != null) { refuseErpNumber(ctx, 'PO', poNo, poNo, 'Po no', `${poNo} / ${itemCode}`); return; }

  if (!header) {
    const sourceMode = indentNo ? 'INDENT' : 'DIRECT';
    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO purchase_order_headers
         (po_no, po_date, po_time, po_type_id, supplier_id, source_mode, status, remarks, delivery_date)
       VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $8)
       RETURNING id`,
      [poNo, poDate, rawTime, poTypeId, supplierId, sourceMode, (ctx.values.remarks ?? '').trim(), deliveryDate],
    );
    header = { id: Number(insH!.id), status: 'OPEN', created_by: null };
  }

  // 4. Resolve Item
  const itemDesc = (ctx.values.item_description ?? '').trim() || itemCode;
  const item = await resolveOrCreateItem(ctx.tx, itemCode, itemDesc, uomId);

  // 5. Insert Line
  const nextLineNo = (await txQueryOne<{ n: number }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM purchase_order_lines WHERE po_id = $1',
    [header.id],
  ))?.n ?? 1;

  const itemSpec = (ctx.values.item_specification ?? '').trim();
  const insL = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO purchase_order_lines
       (po_id, line_no, item_id, item_code, item_description, po_qty, uom_id, rate, discount_pct, item_specification, delivery_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      header.id, nextLineNo, item.id, item.itemCode, item.itemDescription,
      qty, uomId, rate, discountPct, itemSpec, deliveryDate,
    ],
  );

  const poLineId = Number(insL!.id);

  // 6. Trace to Indent if indent_no provided
  if (indentNo) {
    const indLine = await txQueryOne<{ id: number; indent_id: number }>(
      ctx.tx,
      `SELECT l.id, l.indent_id
         FROM purchase_indent_lines l
         JOIN purchase_indent_headers h ON h.id = l.indent_id
        WHERE h.indent_no = $1 AND (l.item_id = $2 OR upper(l.item_code) = upper($3))
        LIMIT 1`,
      [indentNo, item.id, itemCode],
    );
    if (indLine) {
      await ctx.tx.query(
        `INSERT INTO po_indent_sources (po_line_id, indent_line_id, indent_id, consumed_qty)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (po_line_id, indent_line_id) DO NOTHING`,
        [poLineId, indLine.id, indLine.indent_id, qty],
      );
    }
  }

  // 7. Link to any existing matching GRN lines
  await ctx.tx.query(
    `UPDATE grn_lines gl
        SET po_line_id = $1
       FROM grn_headers gh
      WHERE gh.id = gl.grn_id
        AND gl.po_line_id IS NULL
        AND (gl.item_id = $2 OR upper(gl.item_code) = upper($3))
        AND (gh.remarks LIKE '%' || $4 || '%' OR gh.challan_no LIKE '%' || $4 || '%')`,
    [poLineId, item.id, itemCode, poNo],
  );

  ctx.outcome.inserted += 1;
}

async function syncGrnRow(ctx: RowContext): Promise<void> {
  const grnNo = (ctx.values.grn_no ?? '').trim();
  const poNo = (ctx.values.po_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const sheetDesc = (ctx.values.item_description ?? '').trim();
  const qty = parseNumericInput(ctx.values.grn_qty);
  const rate = parseNumericInput(ctx.values.rate) ?? 0;

  if (!grnNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (!grnNo || !itemCode || qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet,
      row: ctx.rowNumber,
      column: !grnNo ? 'GRN No' : !itemCode ? 'Item Code' : 'Recieved Qty',
      businessKey: `${grnNo || 'No GRN'} / ${itemCode || 'No Item'}`,
      severity: 'WARNING',
      code: 'REQUIRED_FIELD_MISSING',
      message: `GRN row ${ctx.rowNumber}: missing required field (${!grnNo ? 'GRN No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
    });
    return;
  }

  // 1. Resolve or create header
  let header = await txQueryOne<{ id: number; status: string; grn_no: string; grn_date: string; supplier_id: number; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, grn_no, grn_date::text AS grn_date, supplier_id, created_by FROM grn_headers WHERE upper(grn_no) = upper($1)',
    [grnNo],
  );

  if (header?.created_by != null) {
    refuseErpNumber(ctx, 'GRN', grnNo, grnNo, 'GRN No', `${grnNo} / ${itemCode}`);
    return;
  }

  const rawDate = ctx.values.date || ctx.values.source_date || '';
  const grnDate = parseSheetDate(rawDate) || '2026-10-13';
  const rawTime = (ctx.values.time || ctx.values.source_time || '').trim();

  if (!header) {
    const suppName = (ctx.values.supplier_name ?? '').trim() || (ctx.values.supplier ?? '').trim();
    const supplierId = await resolveOrCreateSupplier(ctx.tx, suppName, '');
    const grnTypeName = (ctx.values.grn_type ?? '').trim() || 'Standard';
    const grnTypeId = await ensureLookup(ctx.tx, ctx.lookups, 'GRN_TYPE', grnTypeName);
    const invoiceNo = (ctx.values.bill_no ?? '').trim() || (ctx.values.invoice_no ?? '').trim();
    const rawBillDate = ctx.values.bill_date || ctx.values.invoice_date || '';
    const invoiceDate = rawBillDate ? parseSheetDate(rawBillDate) : null;
    const vehicleNo = (ctx.values.vehicle_no ?? '').trim();
    const remarks = (ctx.values.remarks ?? '').trim() || 'Imported from Google Sheets source';

    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO grn_headers
         (grn_no, grn_date, grn_time, supplier_id, grn_type_id, invoice_no, invoice_date, vehicle_no, remarks, status, posted_at, qc_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'POSTED', $10, 'NOT_APPLICABLE')
       RETURNING id`,
      [grnNo, grnDate, rawTime, supplierId, grnTypeId, invoiceNo, invoiceDate, vehicleNo, remarks, `${grnDate}T00:00:00.000Z`],
    );
    header = {
      id: Number(insH!.id),
      status: 'POSTED',
      grn_no: grnNo,
      grn_date: grnDate,
      supplier_id: supplierId,
      created_by: null,
    };
  }

  // 2. Resolve Item
  const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;
  const itObj = known ?? await resolveOrCreateItem(ctx.tx, itemCode, sheetDesc || itemCode, uomId);
  const itemId = itObj.id;
  const itCode = 'itemCode' in itObj ? itObj.itemCode : itObj.item_code;
  const itDesc = 'itemDescription' in itObj ? itObj.itemDescription : itObj.item_description;

  // Check if line exists on this GRN
  const existingLine = await txQueryOne<{ id: number; grn_qty: string }>(
    ctx.tx,
    `SELECT gl.id, gl.grn_qty
       FROM grn_lines gl
      WHERE gl.grn_id = $1
        AND (gl.item_id = $2 OR upper(gl.item_code) = upper($3))`,
    [header.id, itemId, itemCode],
  );

  if (existingLine) {
    const sheetQty = Number(qty);
    const erpQty = Number(existingLine.grn_qty);
    if (Math.abs(erpQty - sheetQty) > 0.0001) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Recieved Qty',
        businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `GRN ${grnNo} line ${itemCode}: the sheet records ${sheetQty} received but the ERP holds ${erpQty}. The ERP value has been kept.`,
        existing: { receivedQty: erpQty },
        incoming: { grnQty: sheetQty },
      });
    } else {
      ctx.outcome.skipped += 1;
    }
    return;
  }

  // 3. Resolve PO Line if poNo provided
  let poLineId: number | null = null;
  if (poNo && poNo !== '-' && poNo !== 'N/A') {
    const poLine = await txQueryOne<{ id: number; po_id: number }>(
      ctx.tx,
      `SELECT pol.id, pol.po_id
         FROM purchase_order_lines pol
         JOIN purchase_order_headers poh ON poh.id = pol.po_id
        WHERE upper(poh.po_no) = upper($1)
          AND (pol.item_id = $2 OR upper(pol.item_code) = upper($3))
        LIMIT 1`,
      [poNo, itemId, itemCode],
    );
    if (poLine) {
      poLineId = poLine.id;
      await ctx.tx.query('UPDATE grn_headers SET po_id = COALESCE(po_id, $2) WHERE id = $1', [header.id, poLine.po_id]);
    }
  }

  // 4. Line Number
  const nextLineNo = (await txQueryOne<{ n: number }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS n FROM grn_lines WHERE grn_id = $1',
    [header.id],
  ))?.n ?? 1;

  // 5. QC requirement check
  const itemRow = await txQueryOne<{ qc_required: boolean }>(
    ctx.tx,
    'SELECT qc_required FROM items WHERE id = $1',
    [itemId],
  );
  const isQcRequired = Boolean(itemRow?.qc_required);

  // 6. Insert Line
  const insL = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO grn_lines
       (grn_id, line_no, po_line_id, item_id, item_code, item_description, grn_qty, invoice_qty, uom_id, rate,
        accepted_qty, rejected_qty, qc_required, remarks)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      header.id, nextLineNo, poLineId, itemId, itCode, itDesc,
      toQty(qty), uomId, rate,
      isQcRequired ? null : toQty(qty),
      isQcRequired ? null : 0,
      isQcRequired,
      (ctx.values.remarks ?? '').trim(),
    ],
  );
  const lineId = Number(insL!.id);

  // 7. Postings: QC Inspection vs Stock Inward
  if (isQcRequired) {
    const suppRow = await txQueryOne<{ supplier_name: string }>(
      ctx.tx,
      'SELECT supplier_name FROM suppliers WHERE id = $1',
      [header.supplier_id],
    );
    await ctx.tx.query(
      `INSERT INTO qc_inspections
         (grn_id, grn_line_id, grn_no, item_id, item_code, item_name, supplier_id, supplier_name,
          received_qty, accepted_qty, rejected_qty, uom_id, uom_code, status, remarks)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, $10, COALESCE((SELECT code FROM lookups WHERE id = $10), ''), 'PENDING_QC', 'Awaiting quality inspection')`,
      [
        header.id, lineId, grnNo, itemId, itCode, itDesc,
        header.supplier_id, suppRow?.supplier_name ?? '', toQty(qty), uomId,
      ],
    );
    await ctx.tx.query("UPDATE grn_headers SET qc_status = 'PENDING_QC', updated_at = now() WHERE id = $1", [header.id]);
  } else {
    const mlnNo = await nextMln(ctx.tx);
    await ctx.tx.query(
      `INSERT INTO grn_line_mlns
         (mln_no, grn_line_id, grn_id, item_id, sr_no, qty, uom_id, issued_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [mlnNo, lineId, header.id, itemId, nextLineNo, toQty(qty), uomId, `${grnDate}T00:00:00.000Z`],
    );

    const itemLocked = await txQueryOne<{ live_stock_qty: string }>(
      ctx.tx,
      'SELECT live_stock_qty FROM items WHERE id = $1 FOR UPDATE',
      [itemId],
    );
    const newBal = toQty(dec(itemLocked?.live_stock_qty ?? 0).plus(dec(qty)));
    await ctx.tx.query('UPDATE items SET live_stock_qty = $2, updated_at = now() WHERE id = $1', [itemId, newBal]);

    await ctx.tx.query(
      `INSERT INTO stock_ledger
         (item_id, txn_type, reference_type, reference_id, reference_no, grn_line_id, mln_no, po_line_id,
          supplier_id, inward_qty, outward_qty, balance_qty, uom_id, txn_date, created_at)
       VALUES ($1, 'GRN_INWARD', 'GRN', $2, $3, $4, $5, $6, $7, $8, 0, $9, $10, $11, $12)`,
      [
        itemId, header.id, grnNo, lineId, mlnNo, poLineId,
        header.supplier_id, toQty(qty), newBal, uomId, grnDate, `${grnDate}T00:00:00.000Z`,
      ],
    );
  }

  ctx.outcome.inserted += 1;
}

/**
 * Brings purchase_order_headers.status in line with v_po_header_balance's derived
 * status (DRAFT / CANCELLED / SHORT_CLOSED are never changed by the view). Only the
 * headers whose status actually differs are written — it used to rewrite every PO's
 * updated_at on every 15-minute run. Optionally limited to some POs.
 */
export async function recomputePoStatuses(tx: Queryable, poIds?: number[]): Promise<number> {
  const rows = await txQuery<{ id: number }>(
    tx,
    `UPDATE purchase_order_headers poh
        SET status = hb.derived_status,
            updated_at = now()
       FROM v_po_header_balance hb
      WHERE hb.po_id = poh.id
        AND poh.status NOT IN ('CANCELLED', 'SHORT_CLOSED')
        AND poh.status IS DISTINCT FROM hb.derived_status
        AND ($1::bigint[] IS NULL OR poh.id = ANY($1::bigint[]))
      RETURNING poh.id`,
    [poIds ?? null],
  );
  return rows.length;
}

async function reconcilePurchaseOrdersPostSync(ctx: { tx: Queryable; outcome: SheetOutcome }): Promise<void> {
  await recomputePoStatuses(ctx.tx);
}

/** The ERP GRN a store-sheet GRN number also names, when it is a different receipt. */
interface ReusedGrn {
  grnNo: string;
  status: string;
  items: string[];
}

/**
 * The ERP's GRN of a sheet GRN number, when it is a DIFFERENT receipt: none of the sheet's
 * rows under that number matches any line of it (by the resolved item, the code or the
 * description, as reconcileTransactionalSheet matches a row). The store sheet and the ERP's
 * GRN screen both continue the register series, so one number can name two receipts: on
 * 2026-11-22 ZG/CM/230, ZG/PM/467 and ZG/SS/1259 did, and their sheet rows were reported as
 * missing from the ERP. A GRN that shares an item with the sheet's rows is the same receipt,
 * and its other rows stay MISSING_IN_ERP. Null when the number is not reused.
 */
async function grnNumberReused(ctx: RowContext, grnNo: string): Promise<ReusedGrn | null> {
  const key = grnNo.toUpperCase();
  const cached = ctx.reusedGrns.get(key);
  if (cached !== undefined) return cached;
  const held = await txQuery<{ grn_no: string; status: string; item_id: number | null; item_code: string | null; item_description: string | null }>(
    ctx.tx,
    `SELECT g.grn_no, g.status, gl.item_id, gl.item_code, gl.item_description
       FROM grn_headers g
       LEFT JOIN grn_lines gl ON gl.grn_id = g.id
      WHERE upper(g.grn_no) = upper($1)
      ORDER BY g.id, gl.line_no`,
    [grnNo],
  );
  let reused: ReusedGrn | null = null;
  if (held.length > 0) {
    const lines = held.filter((l) => l.item_code !== null);
    let shared = false;
    for (const r of ctx.docRows.get(key) ?? []) {
      if (!r.code) continue;
      const it = await findItem(ctx.tx, r.code, r.desc || r.code);
      const code = r.code.toUpperCase();
      const text = r.code.toLowerCase();
      const desc = r.desc.toLowerCase();
      shared = lines.some((l) => (it !== null && l.item_id !== null && Number(l.item_id) === Number(it.id))
        || (l.item_code ?? '').toUpperCase() === code
        || (l.item_description ?? '').toLowerCase() === text
        || (desc !== '' && (l.item_description ?? '').toLowerCase() === desc));
      if (shared) break;
    }
    if (!shared) {
      reused = {
        grnNo: held[0]!.grn_no,
        status: [...new Set(held.map((l) => l.status))].join(', '),
        items: [...new Set(lines.map((l) => l.item_code!))],
      };
    }
  }
  ctx.reusedGrns.set(key, reused);
  return reused;
}

/**
 * Transactional sheets (Purchase Indent / Purchase Order / GRN).
 *
 * Requisition and GRN are reconciled against ERP numbers.
 */
async function reconcileTransactionalSheet(
  ctx: RowContext, entity: 'purchase_indents' | 'purchase_orders' | 'grns' | 'requisitions',
): Promise<void> {
  if (entity === 'requisitions') {
    // Requisition is architecturally independent of the Indent/PO/GRN chain
    // (SRS: a material REQUEST, not a purchase document) but gets the exact
    // same treatment: the sheet is compared against the ERP's own numbers,
    // never used to create or mutate a requisition. HOD Approval Status /
    // Issue Slip No / Issue Date / Issued Qty are ERP-derived (v_requisition_
    // line_balance, migration 015) and are read here for the conflict
    // message only — never written back into that derivation.
    const requisitionNo = (ctx.values.requisition_no ?? '').trim();
    const itemCode = (ctx.values.item_code ?? '').trim();
    if (!requisitionNo || !itemCode) { ctx.outcome.skipped += 1; return; }
    // One verdict per requisition + item: the rows of an item listed twice are summed
    // (sheetTotals) and compared with the ERP's lines together. Comparing each row with
    // the first matching line flagged RN-0034 SA005 (48 and 12 on both sides) as 12 vs 48.
    const key = `${requisitionNo.toUpperCase()}|${itemCode.toUpperCase()}`;
    if (ctx.seenKeys.has(`req|${key}`)) { ctx.outcome.skipped += 1; return; }
    ctx.seenKeys.add(`req|${key}`);
    const total = ctx.sheetTotals.get(key);
    const qty = total === undefined ? null : Number(total.toFixed(4));

    const line = await txQueryOne<{ lines: number; requested_qty: string; issued_qty: string; hod_status: string; status: string }>(
      ctx.tx,
      `SELECT COUNT(*)::int AS lines, SUM(v.requested_qty) AS requested_qty, SUM(v.issued_qty) AS issued_qty,
              MIN(hb.hod_status) AS hod_status, MIN(h.status) AS status
         FROM requisition_lines l
         JOIN requisition_headers h ON h.id = l.requisition_id
         JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
         JOIN v_requisition_header_balance hb ON hb.requisition_id = h.id
        WHERE h.requisition_no = $1 AND upper(l.item_code) = upper($2)`,
      [requisitionNo, itemCode],
    );

    if (!line || Number(line.lines) === 0) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Requisition No',
        businessKey: `${requisitionNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `Requisition ${requisitionNo} line for ${itemCode} exists in the sheet but not in the ERP. Requisitions are not created by sync — raise it through the Requisition screen if it is genuine.`,
        incoming: { requisitionNo, itemCode, requisitionQty: qty },
      });
      return;
    }
    if (qty !== null && Math.abs(Number(line.requested_qty) - qty) > 0.0001) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Requisition Qty',
        businessKey: `${requisitionNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Requisition ${requisitionNo} line ${itemCode}: the sheet asks for ${qty} in total but the ERP holds ${Number(line.requested_qty)} over ${line.lines} line(s) ` +
          `(HOD status ${line.hod_status}, document is ${line.status}). The ERP value has been kept — requested quantity is never overwritten by a spreadsheet.`,
        existing: { requestedQty: line.requested_qty, issuedQty: line.issued_qty, hodStatus: line.hod_status, status: line.status },
        incoming: { requisitionQty: qty },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  if (entity === 'purchase_indents') {
    const indentNo = (ctx.values.indent_no ?? '').trim();
    const itemCode = (ctx.values.item_code ?? '').trim();
    const qty = parseNumericInput(ctx.values.indent_qty);
    if (!indentNo && !itemCode) { ctx.outcome.skipped += 1; return; }
    if (!indentNo || !itemCode || qty === null || Number(qty) <= 0) {
      ctx.outcome.rejected += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: !indentNo ? 'Indent No' : !itemCode ? 'Item Code' : 'Indent Qty',
        businessKey: `${indentNo || 'No Indent'} / ${itemCode || 'No Item'}`, severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
        message: `Indent row ${ctx.rowNumber}: missing required field (${!indentNo ? 'Indent No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
      });
      return;
    }

    const line = await txQueryOne<{ indent_qty: string; status: string }>(
      ctx.tx,
      `SELECT l.indent_qty, h.status
         FROM purchase_indent_lines l
         JOIN purchase_indent_headers h ON h.id = l.indent_id
        WHERE h.indent_no = $1 AND upper(l.item_code) = upper($2)`,
      [indentNo, itemCode],
    );

    if (!line) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent No',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `Indent ${indentNo} line for ${itemCode} exists in the sheet but not in the ERP. Transactional documents are not created by sync — raise it through the Purchase Indent screen if it is genuine.`,
        incoming: { indentNo, itemCode, indentQty: qty },
      });
      return;
    }
    if (qty !== null && Number(line.indent_qty) !== Number(qty)) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Indent Qty',
        businessKey: `${indentNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Indent ${indentNo} line ${itemCode}: the sheet says ${qty} but the ERP holds ${line.indent_qty} (document is ${line.status}). The ERP value has been kept.`,
        existing: { indentQty: line.indent_qty, status: line.status },
        incoming: { indentQty: qty },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  if (entity === 'purchase_orders') {
    const poNo = (ctx.values.po_no ?? '').trim();
    const itemCode = (ctx.values.item_code ?? '').trim();
    const qty = parseNumericInput(ctx.values.po_qty);
    const rate = parseNumericInput(ctx.values.rate);
    if (!poNo && !itemCode) { ctx.outcome.skipped += 1; return; }
    if (!poNo || !itemCode || qty === null || Number(qty) <= 0) {
      ctx.outcome.rejected += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: !poNo ? 'PO No' : !itemCode ? 'Item Code' : 'PO Qty',
        businessKey: `${poNo || 'No PO'} / ${itemCode || 'No Item'}`, severity: 'WARNING', code: 'REQUIRED_FIELD_MISSING',
        message: `PO row ${ctx.rowNumber}: missing required field (${!poNo ? 'PO No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
      });
      return;
    }

    const line = await txQueryOne<{ po_qty: string; rate: string; status: string }>(
      ctx.tx,
      `SELECT l.po_qty, l.rate, h.status
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
        WHERE h.po_no = $1 AND upper(l.item_code) = upper($2)`,
      [poNo, itemCode],
    );

    if (!line) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Po no',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `PO ${poNo} line for ${itemCode} exists in the sheet but not in the ERP. Purchase orders are not created by sync — raise it through the Purchase Order screen if it is genuine.`,
        incoming: { poNo, itemCode, poQty: qty, rate },
      });
      return;
    }
    const qtyDiffers = qty !== null && Number(line.po_qty) !== Number(qty);
    const rateDiffers = rate !== null && Number(line.rate) !== Number(rate);
    if (qtyDiffers || rateDiffers) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: qtyDiffers ? 'Po qty' : 'Rate/pc',
        businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'VALUE_MISMATCH',
        message: `PO ${poNo} line ${itemCode} differs from the sheet (document is ${line.status}). The ERP value has been kept — purchase orders are commercial commitments and are never overwritten by a spreadsheet.`,
        existing: { poQty: line.po_qty, rate: line.rate, status: line.status },
        incoming: { poQty: qty, rate },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  // GRN
  const grnNo = (ctx.values.grn_no ?? '').trim();
  const poNo = (ctx.values.po_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const qty = parseNumericInput(ctx.values.grn_qty);

  // The store's GRNs were imported from this very tab under their own numbers
  // (ZG/SS/0001 ...), and almost none carries a PO link: their POs are not in the
  // ERP, and many rows say '-' for the PO. Matching only through PO lines reported
  // 6,486 of the tab's 6,953 rows as 'missing in the ERP' on every run (2026-10-16),
  // receipts the ERP does hold. So a row with a GRN number is compared with the ERP
  // GRN of that number, the item matched as on the indent and PO tabs; only a row
  // without a GRN number falls back to PO + item below.
  if (grnNo && itemCode) {
    const key = `${grnNo.toUpperCase()}|${itemCode.toUpperCase()}`;
    if (ctx.seenKeys.has(`grn|${key}`)) { ctx.outcome.skipped += 1; return; }
    ctx.seenKeys.add(`grn|${key}`);
    const sheetDesc = (ctx.values.item_description ?? '').trim();
    const known = await findItem(ctx.tx, itemCode, sheetDesc || itemCode);
    const held = await txQueryOne<{ lines: number; posted_qty: string; statuses: string | null }>(
      ctx.tx,
      `SELECT COUNT(*)::int AS lines,
              COALESCE(SUM(gl.grn_qty) FILTER (WHERE g.status = 'POSTED'), 0) AS posted_qty,
              string_agg(DISTINCT g.status, ', ') AS statuses
         FROM grn_lines gl
         JOIN grn_headers g ON g.id = gl.grn_id
        WHERE upper(g.grn_no) = upper($1)
          AND (gl.item_id = $2 OR upper(gl.item_code) = upper($3) OR lower(gl.item_description) = lower($3)
               OR ($4 <> '' AND lower(gl.item_description) = lower($4)))`,
      [grnNo, known?.id ?? null, itemCode, sheetDesc],
    );
    const sheetQty = ctx.sheetTotals.get(key) ?? Number(qty ?? 0);
    if (!held || Number(held.lines) === 0) {
      ctx.outcome.conflicts += 1;
      // The ERP may hold this number for another receipt altogether (grnNumberReused).
      const reused = await grnNumberReused(ctx, grnNo);
      if (reused) {
        const erpItems = reused.items.length === 0 ? 'no lines'
          : reused.items.slice(0, 5).join(', ') + (reused.items.length > 5 ? ` and ${reused.items.length - 5} more` : '');
        ctx.errors.push({
          sheet: ctx.sheet, row: ctx.rowNumber, column: 'GRN No',
          businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'GRN_NUMBER_REUSED',
          message: `GRN ${grnNo} in the store sheet is a different receipt from the ERP's ${reused.grnNo} (different items: `
            + `this row lists ${itemCode}, the ERP's GRN holds ${erpItems}). One of them needs its own number.`,
          existing: { grnNo: reused.grnNo, status: reused.status, items: reused.items },
          // The same shape as a MISSING_IN_ERP line's: the receipt is still one the ERP does not hold.
          incoming: { grnNo, poNo, itemCode, grnQty: sheetQty },
        });
        return;
      }
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'GRN No',
        businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
        message: `GRN ${grnNo} line ${itemCode} (${sheetQty}) is in the sheet but not in the ERP. Goods receipts are not created by sync — post it through the GRN screen if it is genuine.`,
        incoming: { grnNo, poNo, itemCode, grnQty: sheetQty },
      });
      return;
    }
    if (Math.abs(Number(held.posted_qty) - sheetQty) > 0.0001) {
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Recieved Qty',
        businessKey: `${grnNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `GRN ${grnNo} line ${itemCode}: the sheet records ${sheetQty} received but the ERP holds ${Number(held.posted_qty)} (GRN status ${held.statuses ?? 'unknown'}). The ERP value has been kept.`,
        existing: { receivedQty: held.posted_qty, status: held.statuses },
        incoming: { grnQty: sheetQty },
      });
      return;
    }
    ctx.outcome.skipped += 1;
    return;
  }

  if (!poNo || !itemCode) { ctx.outcome.skipped += 1; return; }

  // Joined through each LINE's own po_line_id, not the GRN header's po_id —
  // a GRN spanning several purchase orders (GRN reconstruction) leaves the
  // header po_id NULL/ambiguous, so matching per-line is what stays correct
  // for a specific PO + item combination.
  const received = await txQueryOne<{ received_qty: string }>(
    ctx.tx,
    `SELECT COALESCE(SUM(gl.grn_qty), 0) AS received_qty
       FROM grn_lines gl
       JOIN grn_headers g ON g.id = gl.grn_id AND g.status = 'POSTED'
       JOIN purchase_order_lines pol ON pol.id = gl.po_line_id
       JOIN purchase_order_headers h ON h.id = pol.po_id
      WHERE h.po_no = $1 AND upper(gl.item_code) = upper($2)`,
    [poNo, itemCode],
  );

  const erpQty = Number(received?.received_qty ?? 0);
  if (qty !== null && erpQty === 0 && Number(qty) > 0) {
    ctx.outcome.conflicts += 1;
    ctx.errors.push({
      sheet: ctx.sheet, row: ctx.rowNumber, column: 'Grn qty',
      businessKey: `${poNo} / ${itemCode}`, severity: 'CONFLICT', code: 'MISSING_IN_ERP',
      message: `The sheet records a receipt of ${qty} for PO ${poNo} / ${itemCode} but the ERP has none. Goods receipts are not created by sync — post it through the GRN screen if it is genuine.`,
      incoming: { poNo, itemCode, grnQty: qty },
    });
    return;
  }
  ctx.outcome.skipped += 1;
}

async function syncRequisitionRow(ctx: RowContext): Promise<void> {
  const reqNo = (ctx.values.requisition_no ?? '').trim();
  const itemCode = (ctx.values.item_code ?? '').trim();
  const rawReqQty = parseNumericInput(ctx.values.requisition_qty);
  const rawIssuedQty = parseNumericInput(ctx.values.issued_qty);
  const qty = (rawReqQty !== null && Number(rawReqQty) > 0) ? rawReqQty : (rawIssuedQty !== null && Number(rawIssuedQty) > 0) ? rawIssuedQty : null;

  if (!reqNo && !itemCode) {
    ctx.outcome.skipped += 1;
    return;
  }
  if (!reqNo || !itemCode || qty === null || Number(qty) <= 0) {
    ctx.outcome.rejected += 1;
    ctx.errors.push({
      sheet: ctx.sheet,
      row: ctx.rowNumber,
      column: !reqNo ? 'Requisition No' : !itemCode ? 'Item Code' : 'Requisition Qty',
      businessKey: `${reqNo || 'No Requisition'} / ${itemCode || 'No Item'}`,
      severity: 'WARNING',
      code: 'REQUIRED_FIELD_MISSING',
      message: `Requisition row ${ctx.rowNumber}: missing required field (${!reqNo ? 'Requisition No' : !itemCode ? 'Item Code' : 'Quantity'}).`,
    });
    return;
  }

  const erpReq = await erpIssuedNumber(ctx, 'REQUISITION', reqNo);
  if (erpReq) {
    refuseErpNumber(ctx, 'Requisition', reqNo, erpReq.no, 'Requisition No', `${reqNo} / ${itemCode}`);
    return;
  }

  // 1. Resolve Item & UOM
  const sheetDesc = (ctx.values.item_name ?? ctx.values.item_description ?? '').trim();
  const uomRaw = (ctx.values.uom ?? '').trim() || 'NOS';
  const uomId = looksLikeUnit(uomRaw) ? await ensureLookup(ctx.tx, ctx.lookups, 'UOM', uomRaw) : null;
  const item = await resolveOrCreateItem(ctx.tx, itemCode, sheetDesc || itemCode, uomId);

  // 2. Already in ERP? De-duplication check
  const existingLines = await txQuery<{ id: number; requested_qty: string; status: string }>(
    ctx.tx,
    `SELECT l.id, l.requested_qty, h.status
       FROM requisition_lines l
       JOIN requisition_headers h ON h.id = l.requisition_id
      WHERE h.requisition_no = $1
        AND (l.item_id = $2 OR upper(l.item_code) = upper($3) OR lower(l.item_description) = lower($3)
             OR ($4 <> '' AND lower(l.item_description) = lower($4)))`,
    [reqNo, item.id, itemCode, sheetDesc],
  );

  const match = matchSheetLine(
    ctx,
    `${reqNo}|${itemCode.toUpperCase()}`,
    Number(qty).toFixed(4),
    existingLines.map((l) => Number(l.requested_qty).toFixed(4)),
  );
  if (match !== 'NEW') {
    if (match === 'CHANGED') {
      const held = existingLines.map((l) => l.requested_qty).join(', ');
      ctx.outcome.conflicts += 1;
      ctx.errors.push({
        sheet: ctx.sheet, row: ctx.rowNumber, column: 'Requisition Qty',
        businessKey: `${reqNo} / ${itemCode}`, severity: 'CONFLICT', code: 'QTY_MISMATCH',
        message: `Requisition ${reqNo} line ${itemCode}: the sheet says ${qty} but the ERP holds ${held} (document is ${existingLines[0]!.status}). The ERP value has been kept.`,
        existing: { requestedQty: held, status: existingLines[0]!.status },
        incoming: { requisitionQty: qty },
      });
    } else {
      ctx.outcome.skipped += 1;
    }
    return;
  }

  // 3. Resolve or Create Header
  let header = await txQueryOne<{ id: number; status: string; created_by: number | null }>(
    ctx.tx,
    'SELECT id, status, created_by FROM requisition_headers WHERE requisition_no = $1',
    [reqNo],
  );

  if (header?.created_by != null) {
    refuseErpNumber(ctx, 'Requisition', reqNo, reqNo, 'Requisition No', `${reqNo} / ${itemCode}`);
    return;
  }

  let headerId: number;
  const rawDate = ctx.values.requisition_date || '';
  const reqDate = parseDateRobust(rawDate) || parseSheetDate(rawDate);

  if (!header) {
    const deptName = (ctx.values.department ?? '').trim();
    const departmentId = deptName ? (ctx.lookups.get(`DEPARTMENT:${deptName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'DEPARTMENT', deptName)) : null;

    const ccName = (ctx.values.cost_centre ?? '').trim();
    const costCentreId = ccName ? (ctx.lookups.get(`COST_CENTRE:${ccName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'COST_CENTRE', ccName)) : null;

    const machineName = (ctx.values.machine_no ?? '').trim();
    const machineId = machineName ? (ctx.lookups.get(`MACHINE:${machineName.toLowerCase()}`) ?? await ensureLookup(ctx.tx, ctx.lookups, 'MACHINE', machineName)) : null;

    // Requester User
    const rawUser = (ctx.values.user_name ?? '').trim();
    let requesterUser = rawUser
      ? await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
          ctx.tx,
          'SELECT id, employee_id, employee_name FROM users WHERE lower(employee_name) = lower($1) AND deleted_at IS NULL LIMIT 1',
          [rawUser],
        )
      : null;
    if (!requesterUser && rawUser) {
      requesterUser = await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
        ctx.tx,
        'SELECT id, employee_id, employee_name FROM users WHERE lower(employee_name) LIKE lower($1) AND deleted_at IS NULL ORDER BY id ASC LIMIT 1',
        [`%${rawUser}%`],
      );
    }
    if (!requesterUser) {
      requesterUser = await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
        ctx.tx,
        'SELECT id, employee_id, employee_name FROM users WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 1',
      );
    }
    const requesterUserId = requesterUser?.id ?? 1;
    const empCode = requesterUser?.employee_id ?? '';
    const empName = rawUser || requesterUser?.employee_name || 'Internal Requester';

    const hodStatusRaw = (ctx.values.hod_approval_status ?? '').trim();
    const isApproved = /approv/i.test(hodStatusRaw);
    const isRejected = /reject|not/i.test(hodStatusRaw);
    const status = isApproved ? 'APPROVED' : isRejected ? 'REJECTED' : 'PENDING_APPROVAL';
    const decidedAt = isApproved ? `${reqDate}T12:00:00.000Z` : null;

    const hodName = (ctx.values.hod_name ?? '').trim();
    const remarks = (ctx.values.remarks ?? '').trim();

    const insH = await txQueryOne<{ id: number }>(
      ctx.tx,
      `INSERT INTO requisition_headers
         (requisition_no, requisition_date, requester_user_id, employee_code, employee_name,
          department_id, department_name, cost_centre_id, machine_id, hod_name, remarks,
          status, submitted_at, hod_decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        reqNo, reqDate, requesterUserId, empCode, empName,
        departmentId, deptName, costCentreId, machineId, hodName, remarks,
        status, `${reqDate}T09:00:00.000Z`, decidedAt,
      ],
    );
    headerId = Number(insH!.id);
  } else {
    headerId = Number(header.id);
  }

  // 4. Insert Line
  const maxLine = await txQueryOne<{ next: string }>(
    ctx.tx,
    'SELECT COALESCE(MAX(line_no), 0) + 1 AS next FROM requisition_lines WHERE requisition_id = $1',
    [headerId],
  );
  const lineNo = Number(maxLine?.next ?? 1);
  const approvedQty = Number(qty);
  const mainGroup = (ctx.values.main_group ?? '').trim();
  const remarks = (ctx.values.remarks ?? '').trim();

  const insL = await txQueryOne<{ id: number }>(
    ctx.tx,
    `INSERT INTO requisition_lines
       (requisition_id, line_no, item_id, item_code, item_description, main_group_name, uom_id,
        requested_qty, approved_qty, remarks)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING id`,
    [
      headerId, lineNo, item.id, item.itemCode, item.itemDescription, mainGroup, uomId,
      qty, approvedQty, remarks,
    ],
  );
  const lineId = Number(insL!.id);
  ctx.outcome.inserted += 1;

  // 5. Historical Issue Slip (if present)
  const issueSlipNo = (ctx.values.issue_slip_no ?? '').trim();
  const lineIssuedQty = parseNumericInput(ctx.values.issued_qty);
  if (issueSlipNo && issueSlipNo !== '#N/A' && lineIssuedQty !== null && Number(lineIssuedQty) > 0) {
    let issue = await txQueryOne<{ id: number }>(
      ctx.tx,
      'SELECT id FROM requisition_issues WHERE issue_slip_no = $1',
      [issueSlipNo],
    );
    let issueId: number;
    const issueDate = parseDateRobust(ctx.values.issue_date) || parseSheetDate(ctx.values.issue_date || ctx.values.requisition_date);
    if (!issue) {
      const insIssue = await txQueryOne<{ id: number }>(
        ctx.tx,
        `INSERT INTO requisition_issues (requisition_id, issue_slip_no, issue_date, status, remarks)
         VALUES ($1, $2, $3, 'POSTED', $4)
         RETURNING id`,
        [headerId, issueSlipNo, issueDate, `Historical Issue Slip: ${issueSlipNo}`],
      );
      issueId = Number(insIssue!.id);
    } else {
      issueId = Number(issue.id);
    }

    await txQueryOne(
      ctx.tx,
      `INSERT INTO requisition_issue_lines
         (requisition_issue_id, requisition_line_id, item_id, requested_qty_snapshot, previously_issued_qty, issue_qty, approved_qty_snapshot, uom_id, remarks)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8)
       RETURNING id`,
      [issueId, lineId, item.id, qty, lineIssuedQty, approvedQty, uomId, remarks],
    );
  }
}

async function reconcileRequisitionsPostSync(opts: { tx: Queryable; outcome?: SheetOutcome }): Promise<void> {
  await opts.tx.query(`
    UPDATE requisition_headers h
       SET status = CASE
             WHEN b.total_issued_qty >= b.total_requested_qty AND b.total_requested_qty > 0 THEN 'FULLY_ISSUED'
             WHEN b.total_issued_qty > 0 THEN 'PARTIALLY_ISSUED'
             ELSE h.status
           END,
           updated_at = now()
      FROM v_requisition_header_balance b
     WHERE b.requisition_id = h.id
       AND b.total_issued_qty > 0
       AND h.status IN ('APPROVED', 'PENDING_APPROVAL')
  `);
}

/* ── Orchestration ──────────────────────────────────────────────────────────── */

let running = false;

export function isSyncRunning(): boolean {
  return running;
}

export async function runSync(options: SyncOptions): Promise<SyncResult> {
  // Neither refusal is a failed call to Google (502): a run in progress is the state of
  // this server (409), and so are missing credentials (503 SYNC_NOT_CONFIGURED, S6-D1).
  if (running) {
    throw ConflictError('A synchronisation is already in progress. Please wait for it to finish.');
  }

  const enabled = await isSyncEnabled();
  if (!enabled && !options.allowWhenDisabled && !options.reader) {
    throw ConflictError('Google Sheets Live Sync is currently switched OFF. Enable Live Sync before initiating synchronization.');
  }

  const cfg = syncConfig();
  if (!cfg.configured && !options.reader) {
    throw NotConfiguredError(cfg.reason ?? 'Google Sheets is not configured.');
  }

  // The flag is released in `finally`. It used to be cleared only on the last
  // line of a successful run, so one unexpected failure anywhere below left it
  // set for good and every later sync was refused as "already in progress"
  // until the server was restarted.
  running = true;
  try {
    return await runSyncLocked(options, cfg);
  } finally {
    running = false;
  }
}

async function runSyncLocked(options: SyncOptions, cfg: SyncConfig): Promise<SyncResult> {
  const started = Date.now();
  const actor = options.actor ?? SYSTEM_ACTOR;
  const effectiveGrnMode = options.grnMode ?? (await getGrnMode());

  const jobRow = await queryOne<{ id: number }>(
    `INSERT INTO google_sync_jobs (status, trigger_source, sheet_id, actor_user_id)
     VALUES ('RUNNING', $1, $2, $3) RETURNING id`,
    [options.trigger, cfg.sheetId, actor.userId ?? null],
  );
  const jobId = Number(jobRow?.id ?? 0);

  const mappings = (await query<Mapping>(
    'SELECT * FROM google_sheet_mappings WHERE is_enabled = TRUE ORDER BY sync_order, sheet_name',
  )).filter((m) => !options.sheets || options.sheets.includes(m.sheet_name));

  const outcomes: SheetOutcome[] = [];
  const allErrors: ErrorRecord[] = [];
  let failed = 0;

  for (const mapping of mappings) {
    const outcome: SheetOutcome = {
      sheet: mapping.sheet_name, entity: mapping.target_entity,
      rowsRead: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0,
    };

    try {
      const grid = await (options.reader ?? readSheet)(mapping.sheet_name);
      if (grid.length < 2) {
        outcome.message = 'Sheet is empty or has only a header row.';
        outcomes.push(outcome);
        continue;
      }

      const headerRow = grid[0]!;
      const columns = Array.isArray(mapping.column_map) ? mapping.column_map : [];
      const colIndex = resolveColumns(headerRow, columns);

      const missing = columns.filter((c) => c.required && !colIndex.has(c.field));
      // A tab whose headers match NOTHING we expect would otherwise be read as
      // "every row blank" and reported as a clean run that synced zero rows.
      const noneFound = columns.length > 0 && colIndex.size === 0;
      if (missing.length > 0 || noneFound) {
        outcome.message = noneFound
          ? 'None of the expected column headings were found.'
          : `Missing required column(s): ${missing.map((m) => m.headers[0]).join(', ')}.`;
        outcome.rejected = grid.length - 1;
        const record: ErrorRecord = {
          sheet: mapping.sheet_name, row: 1, column: null, businessKey: null,
          severity: 'ERROR', code: 'MISSING_COLUMN',
          message: `${outcome.message} Found: ${headerRow.filter(Boolean).join(', ')}.`,
        };
        allErrors.push(record);
        // This used to be counted but never written down, so the issue log
        // showed nothing for a tab that had just had every row refused.
        await withTransaction(async (tx) =>
          recordErrors(tx, jobId, await onlyNewIssues(tx, mapping.sheet_name, [record])),
        ).catch(() => undefined);
        logger.error(`Sync skipped sheet "${mapping.sheet_name}"`, { error: record.message });
        outcomes.push(outcome);
        failed += 1;
        continue;
      }

      const dataRows = grid.slice(1);
      outcome.rowsRead = dataRows.length;

      if (options.dryRun) {
        outcome.skipped = dataRows.length;
        outcome.message = DRY_RUN_MESSAGE;
        outcomes.push(outcome);
        continue;
      }

      // One transaction per sheet, so a failure on sheet 5 cannot corrupt what sheets 1–4
      // established; inside it each row has its own savepoint (below).
      await withTransaction(async (tx) => {
        const lookups = await loadLookupIndex(tx);
        const sheetErrors: ErrorRecord[] = [];
        /** Sheet row numbers whose processing failed and was rolled back. */
        const failedRows = new Set<number>();
        const seenKeys = new Set<string>();
        const typeIds = new Map<string, Set<number>>();
        const tally: RowContext['tally'] = new Map();
        // Every document's rows up front, so a row for a new item can be checked against
        // the rows its document's old lines still have (replacedLines).
        const docRows: RowContext['docRows'] = new Map();
        const replaced: RowContext['replaced'] = new Map();
        const sheetTotals: RowContext['sheetTotals'] = new Map();
        const reusedGrns: RowContext['reusedGrns'] = new Map();
        const cell = (row: string[], field: string) => {
          const idx = colIndex.get(field);
          return idx === undefined ? '' : (row[idx] ?? '').trim();
        };
        const docField = mapping.target_entity === 'purchase_indents' ? 'indent_no'
          : mapping.target_entity === 'purchase_orders' ? 'po_no'
          : mapping.target_entity === 'grns' ? 'grn_no'
          : mapping.target_entity === 'requisitions' ? 'requisition_no' : null;
        if (docField) {
          for (const row of dataRows) {
            // A GRN number is matched whatever its case (reconcileTransactionalSheet).
            const doc = docField === 'grn_no' ? cell(row, docField).toUpperCase() : cell(row, docField);
            if (!doc) continue;
            const list = docRows.get(doc) ?? [];
            list.push({ code: cell(row, 'item_code'), desc: cell(row, 'item_description') });
            docRows.set(doc, list);
          }
        }
        // A GRN or a requisition may list one item on several rows (RN-0034: SA005 48 and
        // 12); the ERP total is compared with their sum, never one row with one line.
        const totalOf = mapping.target_entity === 'grns' ? { doc: 'grn_no', qty: 'grn_qty' }
          : mapping.target_entity === 'requisitions' ? { doc: 'requisition_no', qty: 'requisition_qty' } : null;
        if (totalOf) {
          for (const row of dataRows) {
            const doc = cell(row, totalOf.doc);
            const code = cell(row, 'item_code');
            const qty = parseNumericInput(cell(row, totalOf.qty));
            if (!doc || !code || qty === null) continue;
            const key = `${doc.toUpperCase()}|${code.toUpperCase()}`;
            sheetTotals.set(key, (sheetTotals.get(key) ?? 0) + Number(qty));
          }
        }

        let lastReqContext: {
          reqNo: string;
          reqDate: string;
          userName: string;
          deptName: string;
          costCentre: string;
          machineNo: string;
          hodName: string;
          hodStatus: string;
        } | null = null;

        for (const [i, row] of dataRows.entries()) {
          const values: Record<string, string> = {};
          for (const col of columns) {
            const idx = colIndex.get(col.field);
            values[col.field] = idx === undefined ? '' : (row[idx] ?? '').trim();
          }
          // A completely blank row is padding, not data.
          if (Object.values(values).every((v) => v === '')) { outcome.skipped += 1; continue; }

          if (mapping.target_entity === 'requisitions') {
            // A trailing row with only sr_no counter but no doc number, item code or quantities
            if (!values.requisition_no && !values.item_code && !values.requisition_qty && !values.issued_qty) {
              outcome.skipped += 1;
              continue;
            }

            // If requisition_no contains a date (e.g. user typed date in req_no col)
            const isDateInReqNo = values.requisition_no && Boolean(parseDateRobust(values.requisition_no));
            if (isDateInReqNo) {
              if (!values.requisition_date) values.requisition_date = values.requisition_no;
              values.requisition_no = '';
            }

            // Forward fill multi-line requisition items where requisition_no was not repeated
            if (!values.requisition_no && values.item_code && lastReqContext) {
              values.requisition_no = lastReqContext.reqNo;
              if (!values.requisition_date) values.requisition_date = lastReqContext.reqDate;
              if (!values.user_name) values.user_name = lastReqContext.userName;
              if (!values.department) values.department = lastReqContext.deptName;
              if (!values.cost_centre) values.cost_centre = lastReqContext.costCentre;
              if (!values.machine_no) values.machine_no = lastReqContext.machineNo;
              if (!values.hod_name) values.hod_name = lastReqContext.hodName;
              if (!values.hod_approval_status) values.hod_approval_status = lastReqContext.hodStatus;
            } else if (values.requisition_no) {
              lastReqContext = {
                reqNo: values.requisition_no,
                reqDate: values.requisition_date,
                userName: values.user_name,
                deptName: values.department,
                costCentre: values.cost_centre,
                machineNo: values.machine_no,
                hodName: values.hod_name,
                hodStatus: values.hod_approval_status,
              };
            }
          }

          const ctx: RowContext = {
            tx, jobId, sheet: mapping.sheet_name, rowNumber: i + 2,
            values, lookups, errors: sheetErrors, outcome, seenKeys, typeIds, tally, docRows, replaced, sheetTotals,
            reusedGrns, undo: [],
          };

          // Each row runs under a savepoint. A database error in one row used to abort the
          // whole sheet transaction: every later row then failed as "rejected", the tab
          // rolled back, and the counts reported for it described work that was undone.
          // Now only the failing row is undone — its writes, its counts, its issues and what
          // it added to the run's lookup index and tallies — and it is recorded as ROW_FAILED.
          // Its key stays in seenKeys and its type ids in typeIds: the row is still in the
          // sheet, so the reconcile steps below must not switch off or remove what it names.
          const countsBefore = {
            inserted: outcome.inserted, updated: outcome.updated, skipped: outcome.skipped,
            rejected: outcome.rejected, conflicts: outcome.conflicts,
          };
          const issuesBefore = sheetErrors.length;
          const lookupsBefore = lookups.size;
          await tx.query('SAVEPOINT sync_row');
          try {
            const target = mapping.target_entity;
            if (target === 'document_types') {
              await syncDocumentTypeRow(ctx);
            } else if (target === 'lookups:MACHINE') {
              await syncMachineSheet(ctx);
            } else if (target.startsWith('lookups:')) {
              await syncLookupSheet(ctx, target.split(':')[1]!);
            } else if (target === 'suppliers') {
              await syncSupplierRow(ctx);
            } else if (target === 'items') {
              await syncItemRow(ctx);
            } else if (target === 'users') {
              await syncUserRow(ctx);
            } else if (target === 'purchase_indents') {
              await syncPurchaseIndentRow(ctx);
            } else if (target === 'purchase_orders') {
              await syncPurchaseOrderRow(ctx);
            } else if (target === 'grns') {
              if (effectiveGrnMode === 'RECONCILE') {
                await reconcileTransactionalSheet(ctx, target);
              } else {
                await syncGrnRow(ctx);
              }
            } else if (target === 'requisitions') {
              await syncRequisitionRow(ctx);
            } else {
              outcome.skipped += 1;
            }
            await tx.query('RELEASE SAVEPOINT sync_row');
          } catch (rowErr) {
            // A refused rollback leaves the transaction unusable: it fails the sheet (below).
            await tx.query('ROLLBACK TO SAVEPOINT sync_row');
            await tx.query('RELEASE SAVEPOINT sync_row');
            Object.assign(outcome, countsBefore);
            sheetErrors.length = issuesBefore;
            for (const undo of ctx.undo.reverse()) undo();
            // A row that created a lookup value also added it to the index (ensureLookup,
            // syncMachineSheet), so an index of unchanged size holds nothing rolled back.
            if (lookups.size !== lookupsBefore) await reloadLookupIndex(tx, lookups);
            failedRows.add(i + 2);
            outcome.rejected += 1;
            sheetErrors.push({
              sheet: mapping.sheet_name, row: i + 2, column: null, businessKey: null,
              severity: 'ERROR', code: 'ROW_FAILED',
              message: rowErr instanceof Error ? rowErr.message : String(rowErr),
            });
          }
        }

        if (mapping.target_entity === 'document_types') {
          await reconcileDocumentTypes({ tx, typeIds, outcome });
        }
        if (mapping.target_entity === 'items') {
          await reconcileItemsMaster({ tx, seenKeys, outcome });
        }
        if (mapping.target_entity === 'purchase_orders' || mapping.target_entity === 'grns') {
          await reconcilePurchaseOrdersPostSync({ tx, outcome });
        }
        if (mapping.target_entity === 'requisitions') {
          await reconcileRequisitionsPostSync({ tx, outcome });
        }

        await recordErrors(tx, jobId, await onlyNewIssues(tx, mapping.sheet_name, sheetErrors));
        outcome.issuesResolved = await resolveVanishedIssues(tx, mapping.sheet_name, sheetErrors, jobId, failedRows);
        allErrors.push(...sheetErrors);
      });
    } catch (sheetErr) {
      failed += 1;
      const message = sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
      outcome.message = message;
      // The sheet's transaction was rolled back, so nothing its rows counted was saved. Its
      // counts used to stand in the job's totals anyway; now, as for a tab refused for a
      // missing column, every row read is reported as not applied.
      Object.assign(outcome, {
        inserted: 0, updated: 0, skipped: 0, conflicts: 0, rejected: outcome.rowsRead, issuesResolved: undefined,
      });
      const record: ErrorRecord = {
        sheet: mapping.sheet_name, row: null, column: null, businessKey: null,
        severity: 'ERROR', code: 'SHEET_FAILED', message,
      };
      allErrors.push(record);
      await withTransaction(async (tx) =>
        recordErrors(tx, jobId, await onlyNewIssues(tx, mapping.sheet_name, [record])),
      ).catch(() => undefined);
      logger.error(`Sync failed for sheet "${mapping.sheet_name}"`, { error: message });
    }

    outcomes.push(outcome);
  }

  const totals = outcomes.reduce(
    (acc, o) => ({
      read: acc.read + o.rowsRead,
      inserted: acc.inserted + o.inserted,
      updated: acc.updated + o.updated,
      skipped: acc.skipped + o.skipped,
      rejected: acc.rejected + o.rejected,
      conflicts: acc.conflicts + o.conflicts,
    }),
    { read: 0, inserted: 0, updated: 0, skipped: 0, rejected: 0, conflicts: 0 },
  );

  const durationMs = Date.now() - started;
  const status: SyncResult['status'] =
    failed === mappings.length && mappings.length > 0 ? 'FAILED'
      : failed > 0 || totals.rejected > 0 || totals.conflicts > 0 ? 'PARTIAL'
        : 'SUCCESS';

  const message =
    status === 'SUCCESS'
      ? `Synchronised ${mappings.length} sheet(s): ${totals.inserted} created, ${totals.updated} updated.`
      : status === 'PARTIAL'
        ? `Completed with issues: ${totals.inserted} created, ${totals.updated} updated, ${totals.rejected} rejected, ${totals.conflicts} conflict(s) recorded for review.`
        : 'Synchronisation failed. See the sync error log for details.';

  await query(
    `UPDATE google_sync_jobs
        SET status = $2, finished_at = now(), duration_ms = $3, sheets_processed = $4,
            rows_read = $5, rows_inserted = $6, rows_updated = $7, rows_skipped = $8,
            rows_rejected = $9, conflicts = $10, message = $11, detail = $12::jsonb
      WHERE id = $1`,
    [jobId, status, durationMs, outcomes.length, totals.read, totals.inserted,
     totals.updated, totals.skipped, totals.rejected, totals.conflicts, message,
     JSON.stringify(outcomes)],
  );

  // The audit trail records a sync when a PERSON ran it, when it changed master
  // data, or when it failed. An unattended run that changed nothing is already
  // fully described by its google_sync_jobs row (kept above, shown on the Sync
  // screen); writing an audit line for each of those added 96 rows a day and had
  // become the largest single category in the audit log. Nothing about WHAT is
  // synchronised changes here.
  const unattendedNoChange =
    options.trigger === 'SCHEDULED' && status !== 'FAILED' && totals.inserted === 0 && totals.updated === 0;
  if (!unattendedNoChange) {
    await audit({
      actor, action: 'SYNC', entity: 'google_sync', entityId: jobId,
      entityLabel: `Sync job #${jobId}`, source: 'GOOGLE_SYNC',
      result: status === 'SUCCESS' ? 'SUCCESS' : status === 'PARTIAL' ? 'PARTIAL' : 'FAILURE',
      after: totals, message,
    });
  }

  logger.info(`Google sync ${status} in ${durationMs}ms — ${message}`);

  // PGlite never analyses a table on its own, so rows a run brings in stay unknown to the
  // planner until something does: the PO register this sync imported on 2026-10-16 was
  // never analysed, and a date-filtered KPI then ran for about 200 s with every other
  // request waiting (C01). Only the tables the run changed beyond autovacuum's rule.
  if (!options.dryRun && (totals.inserted > 0 || totals.updated > 0)) {
    await analyseStaleTables(`after sync job #${jobId}`);
  }

  return { jobId, status, durationMs, sheets: outcomes, totals, message };
}
