/**
 * Document numbering service (ADR-002, SRS §10, §41 of the build brief).
 *
 * Numbers are issued SERVER-SIDE ONLY, inside the caller's transaction, from a
 * counter row locked with FOR UPDATE. Two concurrent requests therefore serialise
 * on that row instead of racing, and a UNIQUE constraint on each document number
 * is the final backstop.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';

export type DocType = 'INDENT' | 'PO' | 'GRN' | 'REQUISITION' | 'ISSUE_SLIP' | 'DIRECT_ISSUE' | 'STOCK_ADJUSTMENT' | 'INVENTORY_TXN';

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
};

/** `YYYYMMDD` in local time — the period the counter resets on. */
export function periodKeyFor(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

export type CategoryToken = 'CG' | 'CM' | 'OM' | 'PM' | 'RM' | 'SM' | 'SS' | 'TM';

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
  },
};

export function categoryTokenFromText(text: string | null | undefined): CategoryToken {
  if (!text) return 'SS';
  const s = text.toUpperCase();
  if (s.includes('CAPITAL') || s.includes('/CG/')) return 'CG';
  if (s.includes('CHEM') || s.includes('/CM/')) return 'CM';
  if (s.includes('PACK') || s.includes('/PM/')) return 'PM';
  if (s.includes('RAW') || s.includes('/RM/')) return 'RM';
  if (s.includes('SEMI') || s.includes('/SM/')) return 'SM';
  if (s.includes('STORE') || s.includes('SPARE') || s.includes('/SS/')) return 'SS';
  if (s.includes('TRAD') || s.includes('/TM/')) return 'TM';
  if (s.includes('OTHER') || s.includes('/OM/')) return 'OM';
  return 'SS';
}

const DOC_TABLES: Record<'INDENT' | 'PO' | 'GRN', { table: string; column: string }> = {
  INDENT: { table: 'purchase_indent_headers', column: 'indent_no' },
  PO: { table: 'purchase_order_headers', column: 'po_no' },
  GRN: { table: 'grn_headers', column: 'grn_no' },
};

export async function resolveCategoryToken(
  tx: Queryable,
  typeId: number | null | undefined,
): Promise<CategoryToken> {
  if (!typeId) return 'SS';
  const row = await txQueryOne<{ name: string; code: string }>(
    tx,
    'SELECT name, code FROM lookups WHERE id = $1',
    [typeId],
  );
  if (!row) return 'SS';
  return categoryTokenFromText(`${row.code} ${row.name}`);
}

async function getMaxExistingSequence(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
): Promise<number> {
  const meta = DOC_TABLES[docType];
  const row = await txQueryOne<{ max_num: number | null }>(
    tx,
    `SELECT MAX(CAST(substring(${meta.column} from ${prefix.length + 1}) AS INTEGER)) AS max_num
       FROM ${meta.table}
      WHERE ${meta.column} LIKE $1 || '%'
        AND ${meta.column} ~ $2`,
    [prefix, `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[0-9]+$`],
  );
  return Number(row?.max_num ?? 0);
}

/**
 * Digits a series is written with: the register's own width (owner's cutover rule of
 * 2026-10-22: the ERP continues each series "with the register's padding"). On the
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

/**
 * Reserves and returns the next permanent type-based document number.
 * Continuously advances from the highest existing sequence in the database.
 */
export async function nextPermanentDocumentNumber(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
): Promise<string> {
  const padding = await seriesPadding(tx, docType, prefix);
  const maxExisting = await getMaxExistingSequence(tx, docType, prefix);
  const initialNext = Math.max(1, maxExisting + 1);

  // Seed sequence row if not present
  await tx.query(
    `INSERT INTO document_sequences (doc_type, period_key, prefix, padding, next_value)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (doc_type, period_key) DO NOTHING`,
    [docType, prefix, prefix, padding, initialNext],
  );

  // Lock row for update
  const row = await txQueryOne<SequenceRow>(
    tx,
    `SELECT prefix, padding, next_value
       FROM document_sequences
      WHERE doc_type = $1 AND period_key = $2
      FOR UPDATE`,
    [docType, prefix],
  );

  const currentNext = Number(row?.next_value ?? initialNext);
  const value = Math.max(currentNext, initialNext);

  await tx.query(
    `UPDATE document_sequences
        SET next_value = $3, padding = $4, updated_at = now()
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, prefix, value + 1, padding],
  );

  return `${prefix}${String(value).padStart(padding, '0')}`;
}

/**
 * Peeks at the next permanent document number without reserving it (the same number
 * nextPermanentDocumentNumber would give now: a higher number imported since counts).
 */
export async function peekPermanentDocumentNumber(
  tx: Queryable,
  docType: 'INDENT' | 'PO' | 'GRN',
  prefix: string,
): Promise<string> {
  const padding = await seriesPadding(tx, docType, prefix);
  const row = await txQueryOne<SequenceRow>(
    tx,
    `SELECT prefix, padding, next_value FROM document_sequences
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, prefix],
  );
  const maxExisting = await getMaxExistingSequence(tx, docType, prefix);
  const nextVal = Math.max(1, maxExisting + 1, Number(row?.next_value ?? 0));
  return `${prefix}${String(nextVal).padStart(padding, '0')}`;
}

/**
 * Reserves and returns the next document number for `docType`.
 * MUST be called inside a transaction — the reservation is only durable if the
 * document it names commits alongside it.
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
    return nextPermanentDocumentNumber(tx, docType, prefix);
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
  const value = Number(row?.next_value ?? 1);

  await tx.query(
    `UPDATE document_sequences
        SET next_value = $3, updated_at = now()
      WHERE doc_type = $1 AND period_key = $2`,
    [docType, periodKey, value + 1],
  );

  return `${prefix}-${periodKey}-${String(value).padStart(padding, '0')}`;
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
    return peekPermanentDocumentNumber(tx, docType, prefix);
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
  const value = Number(row?.next_value ?? 1);
  return `${prefix}-${periodKey}-${String(value).padStart(padding, '0')}`;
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
 * Resolves the matching lookup ID in a target category (e.g. PO_TYPE or GRN_TYPE)
 * given a source lookup ID from another category (e.g. INDENT_TYPE or PO_TYPE),
 * by matching on the 8 material category tokens (CG, CM, OM, PM, RM, SM, SS, TM).
 */
export async function resolveMatchingLookupId(
  tx: Queryable,
  sourceTypeId: number | null | undefined,
  targetCategory: 'INDENT_TYPE' | 'PO_TYPE' | 'GRN_TYPE',
): Promise<number | null> {
  if (!sourceTypeId) return null;
  const token = await resolveCategoryToken(tx, sourceTypeId);
  const activeRows = await txQuery<{ id: number; name: string; code: string }>(
    tx,
    'SELECT id, name, code FROM lookups WHERE category = $1 AND is_active = TRUE ORDER BY id ASC',
    [targetCategory],
  );
  for (const r of activeRows) {
    if (categoryTokenFromText(`${r.code} ${r.name}`) === token) {
      return r.id;
    }
  }
  const allRows = await txQuery<{ id: number; name: string; code: string }>(
    tx,
    'SELECT id, name, code FROM lookups WHERE category = $1 ORDER BY id ASC',
    [targetCategory],
  );
  for (const r of allRows) {
    if (categoryTokenFromText(`${r.code} ${r.name}`) === token) {
      return r.id;
    }
  }
  return sourceTypeId;
}

