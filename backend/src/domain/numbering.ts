/**
 * Document numbering service (ADR-002, SRS §10, §41 of the build brief).
 *
 * Numbers are issued SERVER-SIDE ONLY, inside the caller's transaction, from a
 * counter row locked with FOR UPDATE. Two concurrent requests therefore serialise
 * on that row instead of racing, and a UNIQUE constraint on each document number
 * is the final backstop.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { ConflictError } from '../core/errors.js';
import { currentFinancialYear, financialYearOf, isFinancialYearLabel } from './financial-year.js';

export type DocType = 'INDENT' | 'PO' | 'GRN' | 'REQUISITION' | 'ISSUE_SLIP' | 'DIRECT_ISSUE' | 'STOCK_ADJUSTMENT' | 'INVENTORY_TXN' | 'NRGP' | 'LOSS_DESTRUCTION';

interface SequenceRow {
  prefix: string;
  padding: number;
  next_value: number;
}

const DEFAULTS: Record<DocType, { prefix: string; padding: number }> = {
  INDENT: { prefix: 'IND', padding: 4 },
  PO: { prefix: 'PO', padding: 4 },
  GRN: { prefix: 'GRN', padding: 4 },
  REQUISITION: { prefix: 'REQ', padding: 4 },
  ISSUE_SLIP: { prefix: 'ISS', padding: 4 },
  DIRECT_ISSUE: { prefix: 'DIR', padding: 4 },
  STOCK_ADJUSTMENT: { prefix: 'ADJ', padding: 4 },
  INVENTORY_TXN: { prefix: 'ITXN', padding: 4 },
  NRGP: { prefix: 'NRGP', padding: 4 },
  LOSS_DESTRUCTION: { prefix: 'LOSS', padding: 4 },
};

/** `YYYYMMDD` in local time — the period the counter resets on. */
export function periodKeyFor(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/**
 * The numbering series of the owner's table (directive 2-Dec-2026, "Final Critical Fixes"):
 * Capital Material CG, Stores & Spares SS, Trading Material TM, Chemical Material CM,
 * Packing Material PM, Raw Material RM, Other Material OM, Semi Finished Material SM,
 * Tools & Dies TD. Indent ZI/<T>/NNNN, PO Z/<T>/NNNNN, GRN ZG/<T>/NNNN (each register keeps
 * its own width, see DEFAULT_PADDING). A PO inherits its indents' series and a GRN its POs'.
 */
export type CategoryToken = 'CG' | 'CM' | 'OM' | 'PM' | 'RM' | 'SM' | 'SS' | 'TM' | 'TD';

/** Every series, in the owner's table order. */
export const CATEGORY_TOKENS: readonly CategoryToken[] = ['CG', 'SS', 'TM', 'CM', 'PM', 'RM', 'OM', 'SM', 'TD'];

const isCategoryToken = (s: string): s is CategoryToken => (CATEGORY_TOKENS as readonly string[]).includes(s);

export const CATEGORY_PREFIXES: Record<'INDENT' | 'PO' | 'GRN', Record<CategoryToken, string>> = {
  INDENT: {
    CG: 'ZI/CG/',
    CM: 'ZI/CM/',
    OM: 'ZI/OM/',
    PM: 'ZI/PM/',
    RM: 'ZI/RM/',
    SM: 'ZI/SM/',
    SS: 'ZI/SS/',
    TM: 'ZI/TM/',
    TD: 'ZI/TD/',
  },
  PO: {
    CG: 'Z/CG/',
    CM: 'Z/CM/',
    OM: 'Z/OM/',
    PM: 'Z/PM/',
    RM: 'Z/RM/',
    SM: 'Z/SM/',
    SS: 'Z/SS/',
    TM: 'Z/TM/',
    TD: 'Z/TD/',
  },
  GRN: {
    CG: 'ZG/CG/',
    CM: 'ZG/CM/',
    OM: 'ZG/OM/',
    PM: 'ZG/PM/',
    RM: 'ZG/RM/',
    SM: 'ZG/SM/',
    SS: 'ZG/SS/',
    TM: 'ZG/TM/',
    TD: 'ZG/TD/',
  },
};

/**
 * Type name -> series, whole words only (after every non-letter/digit became a space), the most
 * specific first: "Semi Finished" before anything else, "Tools & Dies" before "Spares", and DIES
 * never matches DIESEL. Lead decisions of 2-Dec-2026 for the column-L names outside the owner's
 * table follow history (their items were indented under these series): General / General Item /
 * Electrical Material / Maintenance Spares -> SS, Packaging Item -> PM, Capital Goods -> CG;
 * Tools & Dies is the new TD series. A name of none of these (the legacy Consumable /
 * Non Consumable / New Requirement, "Standard", ...) has no series: it is never guessed.
 */
const SERIES_WORDS: ReadonlyArray<readonly [RegExp, CategoryToken]> = [
  [/\bSEMI ?FINISHED\b/, 'SM'],
  [/\b(?:TOOLS?|DIES?)\b/, 'TD'],
  [/\bTRAD(?:ING|E|ED)\b/, 'TM'],
  [/\bCAPITAL\b/, 'CG'],
  [/\bCHEM(?:ICALS?)?\b/, 'CM'],
  [/\bPACK(?:ING|AGING)\b/, 'PM'],
  [/\bRAW\b/, 'RM'],
  [/\b(?:STORES?|SPARES?|MAINT(?:ENANCE)?|GENERAL|ELECTRICALS?)\b/, 'SS'],
  [/\bOTHERS?\b/, 'OM'],
];

/** A `/<T>/` segment of a document number (`ZI/RM/0156`, `Z/RM/00318`, `ZG/RM/0417`). */
const SERIES_SEGMENT = /\/(CG|CM|OM|PM|RM|SM|SS|TM|TD)\//;

/**
 * The series of a document NUMBER: `ZI/RM/0156`, `Z/RM/00318`, `ZG/RM/0417` -> RM. Null for a
 * number of no series (the legacy auto indents ZI/AI/..., a plain number). Historical documents
 * carry legacy type values (Consumable / New Requirement ...), so their number is the only
 * reliable record of their series.
 */
export function seriesOfDocumentNo(docNo: string | null | undefined): CategoryToken | null {
  const m = /^\s*Z[IG]?\/([A-Za-z]{2})\//.exec(docNo ?? '');
  if (!m) return null;
  const token = m[1]!.toUpperCase();
  return isCategoryToken(token) ? token : null;
}

/**
 * Resolves the series (2-letter token) of an Indent Type / GRN Type / PO Type / Item Type name or
 * code, a bare code (`RM`) or a document number (`ZI/RM/0156`); null when the text names none
 * (e.g. the legacy "Consumable" / "Non Consumable" / "New Requirement").
 */
export function tryCategoryTokenFromText(text: string | null | undefined): CategoryToken | null {
  if (!text) return null;
  const s = text.trim().toUpperCase();
  if (!s) return null;
  const segment = SERIES_SEGMENT.exec(s);
  if (segment) return segment[1] as CategoryToken;
  const words = s.replace(/[^A-Z0-9]+/g, ' ').trim();
  if (isCategoryToken(words)) return words;
  for (const [pattern, token] of SERIES_WORDS) if (pattern.test(words)) return token;
  return null;
}

export function categoryTokenFromText(text: string | null | undefined): CategoryToken {
  return tryCategoryTokenFromText(text) ?? 'SS';
}

const DOC_TABLES: Record<'INDENT' | 'PO' | 'GRN', { table: string; column: string }> = {
  INDENT: { table: 'purchase_indent_headers', column: 'indent_no' },
  PO: { table: 'purchase_order_headers', column: 'po_no' },
  GRN: { table: 'grn_headers', column: 'grn_no' },
};

export async function tryResolveCategoryToken(
  tx: Queryable,
  typeId: number | null | undefined,
): Promise<CategoryToken | null> {
  if (!typeId) return null;
  const row = await txQueryOne<{ name: string; code: string }>(
    tx,
    'SELECT name, code FROM lookups WHERE id = $1',
    [typeId],
  );
  if (!row) return null;
  return tryCategoryTokenFromText(row.name) ?? tryCategoryTokenFromText(row.code);
}

export async function resolveCategoryToken(
  tx: Queryable,
  typeId: number | null | undefined,
): Promise<CategoryToken> {
  return (await tryResolveCategoryToken(tx, typeId)) ?? 'SS';
}

/**
 * The one series the items' Item Master column L Indent Types (`items.indent_type_id`) agree on,
 * or null. An item whose column-L type names no series does not vote. Item Type (column U,
 * `items.item_type_id`) is never read: it is not the Indent Type (directive 2-Dec-2026).
 */
export async function resolveCategoryTokenFromItems(
  tx: Queryable,
  itemIds: readonly (number | null | undefined)[],
): Promise<CategoryToken | null> {
  const ids = [...new Set(itemIds.filter((id): id is number => typeof id === 'number' && id > 0))];
  if (ids.length === 0) return null;
  const rows = await txQuery<{ il_name: string | null; il_code: string | null }>(
    tx,
    `SELECT il.name AS il_name, il.code AS il_code
       FROM items i
       LEFT JOIN lookups il ON il.id = i.indent_type_id
      WHERE i.id = ANY($1::bigint[])`,
    [ids],
  );
  const tokens = new Set<CategoryToken>();
  for (const r of rows) {
    const t = tryCategoryTokenFromText(r.il_name) ?? tryCategoryTokenFromText(r.il_code);
    if (t) tokens.add(t);
  }
  return tokens.size === 1 ? [...tokens][0]! : null;
}

/**
 * The series of a new document, the first source that names one (directive 2-Dec-2026):
 *   1. the source documents' NUMBERS (`sourceDocNos`: a PO's indents, a GRN's POs), when they
 *      agree — the number prefix is authoritative;
 *   2. the source documents' types (`sourceTypeIds`), when they agree;
 *   3. the document's own chosen type (`typeId`: an indent's Indent Type, a Direct PO's Indent Type,
 *      a Direct GRN's GRN Type);
 *   4. the items' Item Master column L type, when they agree;
 *   5. SS.
 * A PO or GRN route first refuses sources of several series (sourceSeries / groupBySeries).
 */
export async function resolveCategoryTokenForDocument(
  tx: Queryable,
  opts: {
    typeId?: number | null;
    sourceTypeIds?: readonly (number | null | undefined)[];
    itemIds?: readonly (number | null | undefined)[];
    sourceDocNos?: readonly (string | null | undefined)[];
  },
): Promise<CategoryToken> {
  if (opts.sourceDocNos && opts.sourceDocNos.length > 0) {
    const tokens = new Set<CategoryToken>();
    for (const docNo of opts.sourceDocNos) {
      const t = seriesOfDocumentNo(docNo);
      if (t) tokens.add(t);
    }
    if (tokens.size === 1) return [...tokens][0]!;
  }

  if (opts.sourceTypeIds && opts.sourceTypeIds.length > 0) {
    const tokens = new Set<CategoryToken>();
    for (const id of opts.sourceTypeIds) {
      const t = await tryResolveCategoryToken(tx, id);
      if (t) tokens.add(t);
    }
    if (tokens.size === 1) return [...tokens][0]!;
  }

  const direct = await tryResolveCategoryToken(tx, opts.typeId);
  if (direct) return direct;

  if (opts.itemIds && opts.itemIds.length > 0) {
    const fromItems = await resolveCategoryTokenFromItems(tx, opts.itemIds);
    if (fromItems) return fromItems;
  }

  return 'SS';
}

/**
 * One source of a PO (an indent line) or of a GRN (a purchase order), with its series: the source
 * document's NUMBER series, else its type's, else (an indent line) its item's column-L type's.
 */
export interface SeriesSource {
  /** The source document's number (an indent's for a PO, a PO's for a GRN). */
  docNo: string;
  series: CategoryToken | null;
  via: 'NUMBER' | 'TYPE' | 'ITEM' | null;
  /** The source's Indent Type (lookups.id), inherited by the new document; null when it has none. */
  typeId: number | null;
  typeName: string | null;
  /** The series that type names itself (null for a legacy type such as Consumable). */
  typeSeries: CategoryToken | null;
}

/** The sources of one series, with their documents and type names, in the order met. */
export interface SeriesGroup { series: CategoryToken; docNos: string[]; typeNames: string[] }

/** Groups sources by series (sources of no series join any group and are not listed). */
export function groupBySeries(sources: readonly SeriesSource[]): SeriesGroup[] {
  const groups = new Map<CategoryToken, SeriesGroup>();
  for (const s of sources) {
    if (!s.series) continue;
    const g = groups.get(s.series) ?? groups.set(s.series, { series: s.series, docNos: [], typeNames: [] }).get(s.series)!;
    if (!g.docNos.includes(s.docNo)) g.docNos.push(s.docNo);
    if (s.typeName && !g.typeNames.includes(s.typeName)) g.typeNames.push(s.typeName);
  }
  return [...groups.values()];
}

/** "RM (Raw Material Purchase Indent: ZI/RM/0156, ZI/RM/0160)" for a refusal message. */
export function describeSeriesGroup(g: SeriesGroup): string {
  return `${g.series} (${g.typeNames.length > 0 ? `${g.typeNames.join(' / ')}: ` : ''}${g.docNos.join(', ')})`;
}

const tokenOfLookup = (name: string | null | undefined, code: string | null | undefined): CategoryToken | null =>
  tryCategoryTokenFromText(name) ?? tryCategoryTokenFromText(code);

/** The series of each indent line a PO draws from (one entry per indent line). */
export async function indentLineSeries(tx: Queryable, indentLineIds: readonly number[]): Promise<SeriesSource[]> {
  const ids = [...new Set(indentLineIds.map(Number).filter((id) => Number.isFinite(id) && id > 0))];
  if (ids.length === 0) return [];
  const rows = await txQuery<{
    indent_no: string; type_id: number | null; type_name: string | null; type_code: string | null;
    item_l_name: string | null; item_l_code: string | null;
  }>(
    tx,
    `SELECT ih.indent_no, ih.indent_type_id AS type_id, btrim(t.name) AS type_name, t.code AS type_code,
            il.name AS item_l_name, il.code AS item_l_code
       FROM purchase_indent_lines pil
       JOIN purchase_indent_headers ih ON ih.id = pil.indent_id
       LEFT JOIN lookups t ON t.id = ih.indent_type_id
       LEFT JOIN items i ON i.id = pil.item_id
       LEFT JOIN lookups il ON il.id = i.indent_type_id
      WHERE pil.id = ANY($1::bigint[])
      ORDER BY ih.indent_no, pil.line_no`,
    [ids],
  );
  return rows.map((r) => {
    const byNumber = seriesOfDocumentNo(r.indent_no);
    const typeSeries = tokenOfLookup(r.type_name, r.type_code);
    const byItem = tokenOfLookup(r.item_l_name, r.item_l_code);
    const series = byNumber ?? typeSeries ?? byItem;
    return {
      docNo: r.indent_no, series,
      via: byNumber ? 'NUMBER' : typeSeries ? 'TYPE' : byItem ? 'ITEM' : null,
      typeId: r.type_id == null ? null : Number(r.type_id), typeName: r.type_name, typeSeries,
    };
  });
}

/** The series of each purchase order a GRN receives against: its number's, else its Indent Type's, else its legacy PO type's. */
export async function purchaseOrderSeries(tx: Queryable, poIds: Iterable<number>): Promise<SeriesSource[]> {
  const ids = [...new Set([...poIds].map(Number).filter((id) => Number.isFinite(id) && id > 0))];
  if (ids.length === 0) return [];
  const rows = await txQuery<{
    po_no: string; type_id: number | null; type_name: string | null; type_code: string | null;
    po_type_name: string | null; po_type_code: string | null;
  }>(
    tx,
    `SELECT p.po_no, p.indent_type_id AS type_id, btrim(it.name) AS type_name, it.code AS type_code,
            btrim(pt.name) AS po_type_name, pt.code AS po_type_code
       FROM purchase_order_headers p
       LEFT JOIN lookups it ON it.id = p.indent_type_id
       LEFT JOIN lookups pt ON pt.id = p.po_type_id
      WHERE p.id = ANY($1::bigint[])
      ORDER BY p.po_no`,
    [ids],
  );
  return rows.map((r) => {
    const byNumber = seriesOfDocumentNo(r.po_no);
    const typeSeries = tokenOfLookup(r.type_name, r.type_code);
    const legacySeries = tokenOfLookup(r.po_type_name, r.po_type_code);
    const series = byNumber ?? typeSeries ?? legacySeries;
    return {
      docNo: r.po_no, series,
      via: byNumber ? 'NUMBER' : (typeSeries ?? legacySeries) ? 'TYPE' : null,
      typeId: r.type_id == null ? null : Number(r.type_id), typeName: r.type_name ?? r.po_type_name, typeSeries,
    };
  });
}

/**
 * The Indent Type a PO (from its indents) or a GRN (from its POs) inherits: the one its typed sources
 * share; when sources of one series carry several types (legacy Consumable / Non Consumable, or two
 * column-L types of one series such as General Item and Maintenance Spares), the earliest source's
 * type that names the series, else the earliest source's type. Null when no source has a type.
 */
export function inheritedTypeId(sources: readonly SeriesSource[], series: CategoryToken | null): number | null {
  const typed = sources.filter((s) => s.typeId != null && (series === null || s.series === null || s.series === series))
    .sort((a, b) => a.docNo.localeCompare(b.docNo));
  if (typed.length === 0) return null;
  if (new Set(typed.map((s) => s.typeId)).size === 1) return typed[0]!.typeId;
  return (typed.find((s) => series !== null && s.typeSeries === series) ?? typed[0]!).typeId;
}

/** Regex-escapes a literal series prefix. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The number column compared the way the business-sheet sync compares numbers
 * (engine.ts normalizeDocNo): trimmed, upper case, and the digits after the series prefix
 * counted NUMERICALLY, so ZI/AI/1070 and ZI/AI/01070 are the same number. `$1` = the
 * upper-cased prefix's anchored regex. NULL for a row outside the series. The CASE guards
 * the cast: PostgreSQL does not promise to evaluate a WHERE filter before a cast.
 */
function seriesValueSql(column: string, prefixLength: number): string {
  const norm = `upper(btrim(${column}))`;
  return `CASE WHEN ${norm} ~ $1 THEN CAST(substring(${norm} from ${prefixLength + 1}) AS NUMERIC) END`;
}

function seriesRegex(prefix: string): string {
  return `^${escapeRegex(prefix.trim().toUpperCase())}[0-9]+$`;
}

/**
 * The document_sequences.period_key of a permanent series' counter in one financial year
 * (migration 120): `ZI/RM/|2026-27`. The registers restart every 1 April, so each FY has its own.
 */
export function permanentPeriodKey(prefix: string, fy: string): string {
  return `${prefix}|${fy}`;
}

/** The FY a permanent counter's period_key names (`ZI/RM/|2026-27` -> 2026-27); null for any other key. */
export function financialYearOfPeriodKey(periodKey: string): string | null {
  const i = periodKey.lastIndexOf('|');
  if (i < 0) return null;
  const fy = periodKey.slice(i + 1);
  return isFinancialYearLabel(fy) ? fy : null;
}

function assertFy(fy: string): string {
  if (!isFinancialYearLabel(fy)) throw new Error(`numbering: invalid financial year '${fy}'`);
  return fy;
}

/** The highest number the series holds in the financial year `fy` (numerically); 0 if none. */
async function getMaxExistingSequence(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
  fy: string,
): Promise<number> {
  const meta = DOC_TABLES[docType];
  const row = await txQueryOne<{ max_num: string | number | null }>(
    tx,
    `SELECT MAX(${seriesValueSql(meta.column, prefix.trim().length)}) AS max_num FROM ${meta.table}
      WHERE financial_year = $2`,
    [seriesRegex(prefix), fy],
  );
  return Number(row?.max_num ?? 0);
}

/**
 * True when the series already holds `value` in the financial year `fy`, whatever its zero
 * padding or letter case. A number that exists only in another FY is free: the registers
 * restart every 1 April (ZI/RM/0242 of FY 2025-26 does not take FY 2026-27's ZI/RM/0242).
 */
async function permanentNumberTaken(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
  value: number,
  fy: string,
): Promise<boolean> {
  const meta = DOC_TABLES[docType];
  const row = await txQueryOne<{ one: number }>(
    tx,
    `SELECT 1 AS one FROM ${meta.table}
      WHERE financial_year = $3 AND ${seriesValueSql(meta.column, prefix.trim().length)} = $2 LIMIT 1`,
    [seriesRegex(prefix), value, fy],
  );
  if (row) return true;
  // p11 (migration 143): a number a Google Sheet already uses in that FY is taken too, even while
  // the sync holds that sheet document back (Z/SS/01271 was issued twice on 1-Dec-2026).
  const sheet = await txQueryOne<{ one: number }>(
    tx,
    `SELECT 1 AS one FROM sheet_document_numbers s
      WHERE s.doc_type = $4 AND s.financial_year = $3 AND ${seriesValueSql('s.doc_no', prefix.trim().length)} = $2 LIMIT 1`,
    [seriesRegex(prefix), value, fy, docType],
  );
  return Boolean(sheet);
}

/**
 * Digits a series is written with: the register's own width (owner's cutover rule of
 * 2026-10-22: the ERP continues each series "with the register's padding"), read over every
 * financial year, so a new FY's first number keeps the width (ZI/RM/0001, Z/RM/00001). On the
 * 2026-10-24 production data every indent and GRN series uses 4 digits (ZI/AI/ 5) and
 * every PO series 5 (Z/SS/01042), so the default per type applies only to a new series.
 * Numbers already issued keep their own width; the next one is counted numerically.
 */
const DEFAULT_PADDING: Record<'INDENT' | 'PO' | 'GRN', number> = { INDENT: 4, PO: 5, GRN: 4 };

export async function seriesPadding(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
): Promise<number> {
  const meta = DOC_TABLES[docType];
  const row = await txQueryOne<{ width: number }>(
    tx,
    `SELECT length(substring(${meta.column} from ${prefix.length + 1})) AS width
       FROM ${meta.table}
      WHERE ${meta.column} LIKE $1 || '%'
        AND ${meta.column} ~ $2
      GROUP BY 1
      ORDER BY COUNT(*) DESC, 1 DESC
      LIMIT 1`,
    [prefix, `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9]+$`],
  );
  return Number(row?.width ?? 0) || DEFAULT_PADDING[docType];
}

/** How many numbers one reservation may step over before it gives up (see the error below). */
export const NUMBER_SEARCH_LIMIT = 200;

/**
 * The first value from `start` that `taken` says is free. After the first collision it may
 * jump ahead once (`jumpPast` = the highest value known to exist). Throws a 409 naming the
 * series and the values tried when `limit` values in a row are taken: it never hands back a
 * number that exists (the caller's INSERT would then fail on the UNIQUE constraint, or worse,
 * a padding variant would slip past it).
 */
export async function findFreeNumber(opts: {
  docType: string;
  series: string;
  start: number;
  format: (value: number) => string;
  taken: (value: number) => Promise<boolean>;
  jumpPast?: () => Promise<number>;
  limit?: number;
}): Promise<number> {
  const limit = opts.limit ?? NUMBER_SEARCH_LIMIT;
  let value = Math.max(1, opts.start);
  let first = value;
  let jumped = !opts.jumpPast;
  for (let tries = 0; tries < limit; tries += 1) {
    if (!(await opts.taken(value))) return value;
    if (!jumped) {
      jumped = true;
      const next = Math.max(value + 1, (await opts.jumpPast!()) + 1);
      if (next > value + 1) first = next;
      value = next;
    } else {
      value += 1;
    }
  }
  throw ConflictError(
    `Could not find a free ${opts.docType} number in the series ${opts.series}: ${opts.format(first)} to ` +
      `${opts.format(value - 1)} all exist already. No number was issued and nothing was saved. ` +
      'Ask an administrator to check the document_sequences counter for this series.',
    { docType: opts.docType, series: opts.series, firstTried: opts.format(first), lastTried: opts.format(value - 1), tries: limit },
  );
}

/**
 * Reserves and returns the next permanent type-based document number of the financial year
 * `fy` (the FY of the document's date; default: today's FY). Each FY has its own counter
 * (period_key `<prefix>|<FY>`, migration 120), seeded at first use from the highest number of
 * that FY + 1: the registers restart every 1 April.
 *
 * Under the counter row's lock: the next value is above both the counter and the highest
 * number of the series in that FY (counted numerically, padding and letter case ignored, as the
 * business-sheet sync compares numbers), and a value the series already holds in that FY in any
 * padding is stepped over; a number held only by another FY is not. If NUMBER_SEARCH_LIMIT
 * values in a row are taken it throws (409) instead of returning a number that exists. The
 * register's width (over every FY) is kept for the new number.
 */
export async function nextPermanentDocumentNumber(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
  fy: string = currentFinancialYear(),
): Promise<string> {
  assertFy(fy);
  const padding = await seriesPadding(tx, docType, prefix);
  const periodKey = permanentPeriodKey(prefix, fy);

  // Seed sequence row if not present (its value is set below, in this transaction).
  await tx.query(
    `INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value)
     VALUES ($1, $2, $3, $4, 1)
     ON CONFLICT (doc_type, period_key) DO NOTHING`,
    [docType, periodKey, prefix, padding],
  );

  // Lock row for update
  const row = await txQueryOne<SequenceRow>(
    tx,
    `SELECT prefix, padding, next_value
       FROM document_sequences
      WHERE doc_type = $1 AND period_key = $2
      FOR UPDATE`,
    [docType, periodKey],
  );

  // The highest existing number of this FY, read while holding the lock.
  const initialNext = Math.max(1, (await getMaxExistingSequence(tx, docType, prefix, fy)) + 1);
  const currentNext = Number(row?.next_value ?? initialNext);
  const first = Math.max(currentNext, initialNext);
  const format = (v: number) => `${prefix}${String(v).padStart(padding, '0')}`;

  // Final duplicate backstop inside the sequence lock: never issue a doc number
  // that already exists on the target table, regardless of padding history.
  const value = await findFreeNumber({
    docType, series: prefix, start: first, format,
    taken: (v) => permanentNumberTaken(tx, docType, prefix, v, fy),
  });

  await tx.query(
    `UPDATE document_sequences
        SET next_value = $3, padding = $4, updated_at = now()
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, periodKey, value + 1, padding],
  );

  return format(value);
}

/**
 * Peeks at the next permanent document number of the financial year `fy` without reserving it
 * (the same number nextPermanentDocumentNumber would give now: a higher number imported since counts).
 */
export async function peekPermanentDocumentNumber(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
  fy: string = currentFinancialYear(),
): Promise<string> {
  assertFy(fy);
  const padding = await seriesPadding(tx, docType, prefix);
  const row = await txQueryOne<SequenceRow>(
    tx,
    `SELECT prefix, padding, next_value FROM document_sequences
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, permanentPeriodKey(prefix, fy)],
  );
  const maxExisting = await getMaxExistingSequence(tx, docType, prefix, fy);
  const nextVal = Math.max(1, maxExisting + 1, Number(row?.next_value ?? 0));
  return `${prefix}${String(nextVal).padStart(padding, '0')}`;
}

/**
 * The table and column that own each daily series' numbers (`<PREFIX>-YYYYMMDD-NNNN`). The
 * counter row in document_sequences is NOT the only record of what was issued: a deleted or
 * reset counter (migration 071 deleted requisitions with their counters, and REQ-20261130-0001
 * was then issued twice) must not make the ERP repeat a number that a document still holds.
 */
const DAILY_TABLES: Record<Exclude<DocType, 'INDENT' | 'PO' | 'GRN'>, { table: string; column: string }> = {
  REQUISITION: { table: 'requisition_headers', column: 'requisition_no' },
  ISSUE_SLIP: { table: 'requisition_issues', column: 'issue_slip_no' },
  DIRECT_ISSUE: { table: 'direct_issue_headers', column: 'issue_no' },
  STOCK_ADJUSTMENT: { table: 'stock_adjustments', column: 'adjustment_no' },
  INVENTORY_TXN: { table: 'inventory_transactions', column: 'txn_no' },
  NRGP: { table: 'nrgp_headers', column: 'nrgp_no' },
  LOSS_DESTRUCTION: { table: 'loss_destruction_headers', column: 'loss_no' },
};

/**
 * True when the daily series `series` (e.g. "REQ-20261130-") already holds `value`. Checked
 * against the column's UNIQUE index with every zero padding a number can realistically carry
 * (REQ-20261130-1 .. REQ-20261130-000001), so it stays cheap on the normal path.
 */
async function dailyNumberTaken(
  tx: Queryable,
  docType: Exclude<DocType, 'INDENT' | 'PO' | 'GRN'>,
  series: string,
  value: number,
  padding: number,
): Promise<boolean> {
  const meta = DAILY_TABLES[docType];
  const digits = String(value);
  const variants: string[] = [];
  for (let w = digits.length; w <= Math.max(padding, digits.length) + 2; w += 1) {
    variants.push(`${series}${digits.padStart(w, '0')}`);
  }
  const row = await txQueryOne<{ one: number }>(
    tx,
    `SELECT 1 AS one FROM ${meta.table} WHERE ${meta.column} = ANY($1::text[]) LIMIT 1`,
    [variants],
  );
  return Boolean(row);
}

/** The highest number the daily series holds (numerically, padding and case ignored); 0 if none. */
async function dailyMaxExisting(
  tx: Queryable,
  docType: Exclude<DocType, 'INDENT' | 'PO' | 'GRN'>,
  series: string,
): Promise<number> {
  const meta = DAILY_TABLES[docType];
  const row = await txQueryOne<{ max_num: string | number | null }>(
    tx,
    `SELECT MAX(${seriesValueSql(meta.column, series.trim().length)}) AS max_num FROM ${meta.table}`,
    [seriesRegex(series)],
  );
  return Number(row?.max_num ?? 0);
}

/**
 * The first value from `start` that the daily series does not hold. On the first collision it
 * jumps past the series' highest existing number (a reset counter below many existing numbers
 * costs one scan, not one query per number) and keeps checking from there; throws (409) if
 * NUMBER_SEARCH_LIMIT values in a row are taken.
 */
function firstFreeDailyValue(
  tx: Queryable,
  docType: Exclude<DocType, 'INDENT' | 'PO' | 'GRN'>,
  series: string,
  start: number,
  padding: number,
): Promise<number> {
  return findFreeNumber({
    docType, series, start,
    format: (v) => `${series}${String(v).padStart(padding, '0')}`,
    taken: (v) => dailyNumberTaken(tx, docType, series, v, padding),
    jumpPast: () => dailyMaxExisting(tx, docType, series),
  });
}

/**
 * Reserves and returns the next document number for `docType`.
 * MUST be called inside a transaction — the reservation is only durable if the
 * document it names commits alongside it.
 *
 * `date` is the DOCUMENT's date (indent / PO / GRN date), read in local time: an Indent, PO or
 * GRN is numbered in the register of the financial year of that date (2027-03-31 -> FY 2026-27,
 * 2027-04-01 -> FY 2027-28), never of the moment it is entered.
 */
export async function nextDocumentNumber(
  tx: Queryable,
  docType: DocType,
  date: Date = new Date(),
  options?: { prefix?: string; typeId?: number | null },
): Promise<string> {
  if (docType === 'INDENT' || docType === 'PO' || docType === 'GRN') {
    let prefix = options?.prefix;
    if (!prefix) {
      const token = options?.typeId ? await resolveCategoryToken(tx, options.typeId) : 'SS';
      prefix = CATEGORY_PREFIXES[docType][token];
    }
    return nextPermanentDocumentNumber(tx, docType, prefix, financialYearOf(date));
  }

  const periodKey = periodKeyFor(date);
  const fallback = DEFAULTS[docType];

  await tx.query(
    `INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value)
     VALUES ($1, $2, $3, $4, 1)
     ON CONFLICT (doc_type, period_key) DO NOTHING`,
    [docType, periodKey, fallback.prefix, fallback.padding],
  );

  const row = await txQueryOne<SequenceRow>(
    tx,
    `SELECT prefix, padding, next_value
       FROM document_sequences
      WHERE doc_type = $1 AND period_key = $2
      FOR UPDATE`,
    [docType, periodKey],
  );

  const prefix = row?.prefix ?? fallback.prefix;
  const padding = Number(row?.padding ?? fallback.padding);
  const start = Number(row?.next_value ?? 1);

  // Under the counter row's lock: step over any number a document of this series already
  // holds (a counter deleted or reset below existing numbers must never repeat one).
  const series = `${prefix}-${periodKey}-`;
  const format = (v: number) => `${series}${String(v).padStart(padding, '0')}`;
  const value = await firstFreeDailyValue(tx, docType, series, start, padding);

  await tx.query(
    `UPDATE document_sequences
        SET next_value = $3, updated_at = now()
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, periodKey, value + 1],
  );

  return format(value);
}

/**
 * Peeks at the number that would be issued next, without reserving it.
 * For UI preview only — never persist a peeked value.
 */
export async function peekDocumentNumber(
  tx: Queryable,
  docType: DocType,
  date: Date = new Date(),
  options?: { prefix?: string; typeId?: number | null },
): Promise<string> {
  if (docType === 'INDENT' || docType === 'PO' || docType === 'GRN') {
    let prefix = options?.prefix;
    if (!prefix) {
      const token = options?.typeId ? await resolveCategoryToken(tx, options.typeId) : 'SS';
      prefix = CATEGORY_PREFIXES[docType][token];
    }
    return peekPermanentDocumentNumber(tx, docType, prefix, financialYearOf(date));
  }

  const periodKey = periodKeyFor(date);
  const fallback = DEFAULTS[docType];
  const row = await txQueryOne<SequenceRow>(
    tx,
    `SELECT prefix, padding, next_value FROM document_sequences
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, periodKey],
  );
  const prefix = row?.prefix ?? fallback.prefix;
  const padding = Number(row?.padding ?? fallback.padding);
  const series = `${prefix}-${periodKey}-`;
  const value = await firstFreeDailyValue(tx, docType, series, Number(row?.next_value ?? 1), padding);
  return `${series}${String(value).padStart(padding, '0')}`;
}

/** `HH:MM:SS` stamp for the document's `*_time` column. */
export function timeStamp(date: Date = new Date()): string {
  return date.toTimeString().slice(0, 8);
}

/** `YYYY-MM-DD` stamp for the document's `*_date` column. */
export function dateStamp(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Normalises a DATE column's driver value to 'YYYY-MM-DD'. PGlite hands DATE
 * columns back as JS `Date` objects, not ISO strings — `String(dateObj)`
 * invokes `Date.prototype.toString()` ("Sun Aug 30 2026...") rather than an
 * ISO date, which silently corrupts anything that naively `.slice(0, 10)`s
 * it (a later `::date` cast rejects it outright; a display label just shows
 * the wrong text). Handles a plain ISO string input too, so callers never
 * need to know which shape they received.
 */
export function toDateOnly(v: unknown): string {
  if (v instanceof Date) return dateStamp(v);
  const s = String(v);
  const m = /^\d{4}-\d{2}-\d{2}/.exec(s);
  return m ? m[0] : dateStamp(new Date(s));
}

/**
 * The lookup of a target category (INDENT_TYPE, PO_TYPE or GRN_TYPE) whose name (else code) names
 * the series `token` (one of CATEGORY_TOKENS): an active one first, lowest id first; null when none.
 */
export async function findLookupIdByToken(
  tx: Queryable,
  token: CategoryToken | null,
  targetCategory: 'INDENT_TYPE' | 'PO_TYPE' | 'GRN_TYPE',
): Promise<number | null> {
  if (!token) return null;
  const activeRows = await txQuery<{ id: number; name: string; code: string }>(
    tx,
    'SELECT id, name, code FROM lookups WHERE category = $1 AND is_active = TRUE ORDER BY id ASC',
    [targetCategory],
  );
  for (const r of activeRows) {
    if ((tryCategoryTokenFromText(r.name) ?? tryCategoryTokenFromText(r.code)) === token) {
      return r.id;
    }
  }
  const allRows = await txQuery<{ id: number; name: string; code: string }>(
    tx,
    'SELECT id, name, code FROM lookups WHERE category = $1 ORDER BY id ASC',
    [targetCategory],
  );
  for (const r of allRows) {
    if ((tryCategoryTokenFromText(r.name) ?? tryCategoryTokenFromText(r.code)) === token) {
      return r.id;
    }
  }
  return null;
}

export async function resolveMatchingLookupId(
  tx: Queryable,
  sourceTypeId: number | null | undefined,
  targetCategory: 'INDENT_TYPE' | 'PO_TYPE' | 'GRN_TYPE',
): Promise<number | null> {
  if (!sourceTypeId) return null;
  const token = await tryResolveCategoryToken(tx, sourceTypeId);
  if (!token) return null;
  return (await findLookupIdByToken(tx, token, targetCategory)) ?? sourceTypeId;
}

