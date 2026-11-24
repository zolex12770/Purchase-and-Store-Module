/**
 * Supplier resolution for sheet rows, and the supplier mapping exception register (Release 1, WP0).
 *
 * Replaces the sync's old `resolveOrCreateSupplier`, which turned a blank cell into 'General
 * Supplier' and any name it could not match case-insensitively into a new, ordinary-looking active
 * supplier with a random SUP_ code: 74 such records held 533 documents on 2026-11-24, all shown as
 * genuine Supplier Master records.
 *
 * The rules (r1-spec 3.1 item 4, r1-contract.md section 3):
 *   - A match is an EXACT match of the normalised name (trim, collapse inner whitespace, uppercase)
 *     against a VERIFIED, active, non-deleted supplier. Nothing else is ever a match.
 *   - A name that matches a MERGED record follows merged_into_supplier_id: a correction left that
 *     record behind as the authorised alias of the master record it was merged into.
 *   - A blank cell takes `fallbackSupplierId` (the supplier of the single PO the row names) when the
 *     caller gives one; otherwise it is the problem BLANK.
 *   - A name with no match is the problem NO_MASTER_MATCH. With `allowHolder`, the document is put
 *     on an UNVERIFIED holder record (one per normalised name, code UNV-####), reused when it
 *     exists, so the document's NOT NULL supplier holds while it waits for an authorised correction.
 *   - The loose name key (M/S, PVT/PRIVATE, LTD/LIMITED, punctuation ...) only lists CANDIDATES for
 *     the person correcting it. It never decides the match.
 *
 * Every function takes the caller's transaction and writes nothing outside it.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { auditIn, SYSTEM_ACTOR } from '../../core/audit.js';

/* ── Name keys ──────────────────────────────────────────────────────────────────────────────── */

/**
 * The normalised supplier name: trimmed, inner whitespace (no-break spaces included) collapsed to
 * one space, uppercase. Two names with the same key are the same name. The SQL twin is
 * `supplier_name_key(text)` (migration 047), used for the lookups below.
 */
export function normalizeSupplierName(raw: string): string {
  return String(raw ?? '').replace(/[\s ]+/g, ' ').trim().toUpperCase();
}

/**
 * The loose key, for candidates only: the normalised name without a leading M/S, without the
 * company-form words, without a trailing "(n)" and without anything that is not a letter or digit.
 * "M/S. GLOBAL STAR PVT. LTD." and "Global Star Private Limited" share the key GLOBALSTAR. The SQL
 * twin is `supplier_loose_key(text)` (migration 047).
 */
export function looseSupplierKey(raw: string): string {
  return normalizeSupplierName(raw)
    .replace(/^M\/S\.?\s*/, '')
    .replace(/\b(PRIVATE|PVT|LIMITED|LTD|CO|COMPANY|AND|THE|INDIA|LLP|CORPORATION|CORP)\b/g, '')
    .replace(/\([0-9]+\)$/, '')
    .replace(/[^A-Z0-9]/g, '');
}

/* ── Resolution ─────────────────────────────────────────────────────────────────────────────── */

export interface SheetSupplierCandidate {
  supplierId: number;
  code: string;
  name: string;
  /** Plain-language reason it is offered, e.g. 'same name apart from company-form words or punctuation'. */
  why: string;
}

export interface SheetSupplierResult {
  /** The supplier the document is to be on; null when nothing may be used (problem BLANK, or NO_MASTER_MATCH without a holder). */
  supplierId: number | null;
  /** VERIFIED for a master record, UNVERIFIED for a holder (or a PO supplier that is not verified); null when supplierId is null. */
  verification: 'VERIFIED' | 'UNVERIFIED' | null;
  matchedBy: 'EXACT' | 'MERGED_ALIAS' | 'PO_SUPPLIER' | 'UNVERIFIED_HOLDER' | null;
  /** True only when this call created the holder record. */
  created: boolean;
  /** The cell as given, untouched (store it as supplier_source_value). */
  sourceValue: string;
  /** What is wrong with the cell: BLANK (and no fallback), NO_MASTER_MATCH (also when a holder was used). */
  problem: null | 'BLANK' | 'NO_MASTER_MATCH';
  /** Verified, active suppliers whose name is close (loose key, or same name held more than once). Never applied. */
  candidates: SheetSupplierCandidate[];
}

export interface ResolveSheetSupplierOptions {
  /** For a blank cell: the supplier of the single PO the row names. */
  fallbackSupplierId?: number | null;
  /** May an UNVERIFIED holder be used or created for a name with no match? */
  allowHolder: boolean;
  /** The sync run, recorded on a holder this call creates (suppliers.source_job_id). */
  jobId?: number | null;
  /** Added to the holder's audit message, e.g. 'Purchase Order tab row 812, PO Z/RM/00274'. */
  actorNote?: string;
}

interface SupplierRow {
  id: number;
  supplier_code: string;
  supplier_name: string;
  verification_status: 'VERIFIED' | 'UNVERIFIED' | 'MERGED';
  origin: string;
  is_active: boolean;
  merged_into_supplier_id: number | null;
}

const SUPPLIER_COLUMNS = `id, supplier_code, supplier_name, verification_status, origin, is_active, merged_into_supplier_id`;

/** The suffix a holder's name gets when another record already holds the plain name: ' [UNV-0007]'. */
const HOLDER_SUFFIX_PATTERN = String.raw` \[UNV-[0-9]+\]$`;

/** How many MERGED links are followed before giving up (a correction never builds chains; this only bounds a bad row). */
const MAX_ALIAS_HOPS = 5;

const verificationOf = (s: Pick<SupplierRow, 'verification_status'>): 'VERIFIED' | 'UNVERIFIED' =>
  (s.verification_status === 'VERIFIED' ? 'VERIFIED' : 'UNVERIFIED');

/** Follows a MERGED record to the VERIFIED, active record it was merged into; null when the chain does not end at one. */
async function followAlias(tx: Queryable, start: SupplierRow): Promise<SupplierRow | null> {
  let current: SupplierRow | null = start;
  for (let hop = 0; current && hop <= MAX_ALIAS_HOPS; hop += 1) {
    if (current.verification_status === 'VERIFIED') return current.is_active ? current : null;
    if (current.verification_status !== 'MERGED' || current.merged_into_supplier_id == null) return null;
    current = await txQueryOne<SupplierRow>(
      tx, `SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = $1 AND deleted_at IS NULL`, [current.merged_into_supplier_id],
    );
  }
  return null;
}

/** Verified, active suppliers sharing the loose key, plus `extra` (same normalised name held twice). */
async function findCandidates(tx: Queryable, raw: string, extra: SupplierRow[] = []): Promise<SheetSupplierCandidate[]> {
  const out = new Map<number, SheetSupplierCandidate>();
  for (const s of extra) {
    out.set(Number(s.id), {
      supplierId: Number(s.id), code: s.supplier_code, name: s.supplier_name,
      why: 'same name apart from spacing or capitals; the Supplier Master holds this name more than once',
    });
  }
  const key = looseSupplierKey(raw);
  if (key) {
    const rows = await txQuery<SupplierRow>(
      tx,
      `SELECT ${SUPPLIER_COLUMNS} FROM suppliers
        WHERE deleted_at IS NULL AND is_active = TRUE AND verification_status = 'VERIFIED'
          AND supplier_loose_key(supplier_name) = $1
        ORDER BY id LIMIT 10`,
      [key],
    );
    for (const s of rows) {
      if (!out.has(Number(s.id))) {
        out.set(Number(s.id), {
          supplierId: Number(s.id), code: s.supplier_code, name: s.supplier_name,
          why: 'same name apart from M/S, company-form words (Pvt, Ltd, ...) or punctuation',
        });
      }
    }
  }
  return [...out.values()];
}

/** The next free holder code: UNV-0001, UNV-0002, ... (deleted records count, so a code is never reused). */
async function nextHolderCode(tx: Queryable): Promise<string> {
  const row = await txQueryOne<{ n: number }>(
    tx,
    `SELECT COALESCE(MAX(substring(supplier_code FROM 5)::int), 0)::int + 1 AS n
       FROM suppliers WHERE supplier_code ~ '^UNV-[0-9]+$'`,
  );
  return `UNV-${String(Number(row?.n ?? 1)).padStart(4, '0')}`;
}

/**
 * Resolves the supplier cell of a sheet row (r1-contract.md section 3). Pure lookup, except that
 * with `allowHolder` it may create one UNVERIFIED holder record (and its audit row) in `tx`.
 */
export async function resolveSheetSupplier(
  tx: Queryable,
  raw: string,
  opts: ResolveSheetSupplierOptions,
): Promise<SheetSupplierResult> {
  const sourceValue = raw == null ? '' : String(raw);
  const key = normalizeSupplierName(sourceValue);
  const none = (problem: SheetSupplierResult['problem'], candidates: SheetSupplierCandidate[] = []): SheetSupplierResult => ({
    supplierId: null, verification: null, matchedBy: null, created: false, sourceValue, problem, candidates,
  });

  // Blank cell: the supplier of the PO the row names, or nothing.
  if (!key) {
    if (opts.fallbackSupplierId != null) {
      const po = await txQueryOne<SupplierRow>(
        tx, `SELECT ${SUPPLIER_COLUMNS} FROM suppliers WHERE id = $1 AND deleted_at IS NULL`, [opts.fallbackSupplierId],
      );
      if (po) {
        return {
          supplierId: Number(po.id), verification: verificationOf(po), matchedBy: 'PO_SUPPLIER',
          created: false, sourceValue, problem: null, candidates: [],
        };
      }
    }
    return none('BLANK');
  }

  // Same normalised name, any state: the verified records are the match, a merged one is an alias,
  // an unverified sync holder is reused.
  const same = await txQuery<SupplierRow>(
    tx,
    `SELECT ${SUPPLIER_COLUMNS} FROM suppliers
      WHERE deleted_at IS NULL AND supplier_name_key(supplier_name) = $1
      ORDER BY id`,
    [key],
  );

  const verified = same.filter((s) => s.verification_status === 'VERIFIED' && s.is_active);
  if (verified.length === 1) {
    return {
      supplierId: Number(verified[0]!.id), verification: 'VERIFIED', matchedBy: 'EXACT',
      created: false, sourceValue, problem: null, candidates: [],
    };
  }
  let ambiguous: SupplierRow[] = [];
  if (verified.length > 1) {
    // The master holds the name more than once (spacing or capitals differ). Only the one spelt
    // exactly as the cell (ignoring case) is a match; otherwise none is, and all are candidates.
    const spelt = verified.filter((s) => s.supplier_name.trim().toLowerCase() === sourceValue.trim().toLowerCase());
    if (spelt.length === 1) {
      return {
        supplierId: Number(spelt[0]!.id), verification: 'VERIFIED', matchedBy: 'EXACT',
        created: false, sourceValue, problem: null, candidates: [],
      };
    }
    ambiguous = verified;
  } else {
    for (const merged of same.filter((s) => s.verification_status === 'MERGED')) {
      const target = await followAlias(tx, merged);
      if (target) {
        return {
          supplierId: Number(target.id), verification: 'VERIFIED', matchedBy: 'MERGED_ALIAS',
          created: false, sourceValue, problem: null, candidates: [],
        };
      }
    }
  }

  const candidates = await findCandidates(tx, sourceValue, ambiguous);
  if (!opts.allowHolder) return none('NO_MASTER_MATCH', candidates);

  // Reuse the holder of this name: an active one first, then the oldest. A holder named apart
  // with its code (see below) is the holder of the name without that suffix.
  const holders = await txQuery<SupplierRow>(
    tx,
    `SELECT ${SUPPLIER_COLUMNS} FROM suppliers
      WHERE deleted_at IS NULL AND origin = 'SYNC_UNMATCHED' AND verification_status = 'UNVERIFIED'
        AND supplier_name_key(regexp_replace(supplier_name, $2, '')) = $1
      ORDER BY is_active DESC, id`,
    [key, HOLDER_SUFFIX_PATTERN],
  );
  if (holders.length > 0) {
    return {
      supplierId: Number(holders[0]!.id), verification: 'UNVERIFIED', matchedBy: 'UNVERIFIED_HOLDER',
      created: false, sourceValue, problem: 'NO_MASTER_MATCH', candidates,
    };
  }

  // Create the holder. Its name is the cell with its spacing tidied; when another record already
  // holds that name (an inactive master record, a placeholder), the code is added so the
  // unique-name rule holds and the two can never be confused.
  const code = await nextHolderCode(tx);
  const display = sourceValue.replace(/[\s ]+/g, ' ').trim();
  const taken = await txQueryOne<{ id: number }>(
    tx, 'SELECT id FROM suppliers WHERE lower(supplier_name) = lower($1) AND deleted_at IS NULL LIMIT 1', [display],
  );
  const name = taken ? `${display} [${code}]` : display;
  const notes = `Created by the Google sync for the unmatched sheet name "${sourceValue}"`;
  const ins = await txQueryOne<{ id: number }>(
    tx,
    `INSERT INTO suppliers (supplier_code, supplier_name, is_active, notes, origin, verification_status, source_job_id)
     VALUES ($1, $2, TRUE, $3, 'SYNC_UNMATCHED', 'UNVERIFIED', $4)
     RETURNING id`,
    [code, name, notes, opts.jobId ?? null],
  );
  const id = Number(ins!.id);
  await auditIn(tx, {
    actor: SYSTEM_ACTOR, action: 'SUPPLIER_HOLDER_CREATE', entity: 'supplier', entityId: id,
    entityLabel: `${code} ${name}`, source: 'GOOGLE_SYNC',
    after: {
      supplierCode: code, supplierName: name, origin: 'SYNC_UNMATCHED', verificationStatus: 'UNVERIFIED',
      sourceValue, jobId: opts.jobId ?? null, candidates: candidates.map((c) => c.supplierId),
    },
    message: `${notes}. The name is not a Supplier Master record: the documents that use it are marked "Supplier unverified" ` +
      `until a user with the right to correct supplier mapping exceptions corrects or confirms them.` +
      (opts.actorNote ? ` ${opts.actorNote}` : ''),
  });
  return {
    supplierId: id, verification: 'UNVERIFIED', matchedBy: 'UNVERIFIED_HOLDER',
    created: true, sourceValue, problem: 'NO_MASTER_MATCH', candidates,
  };
}

/* ── The exception register ─────────────────────────────────────────────────────────────────── */

export const EXCEPTION_REASONS = [
  'BLANK_SOURCE', 'NO_MASTER_MATCH', 'PLACEHOLDER_SUPPLIER', 'SOURCE_CHANGED', 'DOCUMENT_DISAGREES',
] as const;
export type ExceptionReason = (typeof EXCEPTION_REASONS)[number];

export const EXCEPTION_ASSESSMENTS = [
  'PROPOSED_STRONG', 'PROPOSED_SINGLE_SOURCE', 'CONFLICTING_EVIDENCE', 'SUPPLIER_MAPPING_UNVERIFIED',
] as const;
export type ExceptionAssessment = (typeof EXCEPTION_ASSESSMENTS)[number];

export const EXCEPTION_STATUSES = ['OPEN', 'CORRECTED', 'CONFIRMED_NEW', 'DISMISSED'] as const;
export type ExceptionStatus = (typeof EXCEPTION_STATUSES)[number];

export interface RecordSupplierExceptionInput {
  documentType: 'PO' | 'GRN';
  poId?: number;
  grnId?: number;
  documentNo: string;
  /** The supplier the document is on now (its code and name are copied from the record). */
  originalSupplierId: number;
  /** The supplier cell as read ('' = blank). */
  sourceValue: string;
  /** Where it was read, e.g. { sheet: 'GRN', rows: [812, 813], jobId: 4901 }. */
  sourceRef?: Record<string, unknown>;
  reason: ExceptionReason | string;
  assessment: ExceptionAssessment | string;
  evidence: Array<Record<string, unknown>>;
  proposedSupplierId?: number | null;
  detectedBy: 'SCAN' | 'SYNC' | 'MIGRATION';
}

/**
 * Opens the document's register row, or refreshes the one OPEN row it already has (reason,
 * assessment, evidence, proposal, source value and reference, last_seen_at). A resolved row
 * (CORRECTED, CONFIRMED_NEW, DISMISSED) is never reopened or edited: a new finding on that document
 * opens a new row, so the history stays. Refuses an input that names no document or an unknown code.
 */
export async function recordSupplierException(
  tx: Queryable,
  input: RecordSupplierExceptionInput,
): Promise<{ id: number; created: boolean }> {
  if (!(EXCEPTION_REASONS as readonly string[]).includes(input.reason)) {
    throw new Error(`Unknown supplier exception reason "${input.reason}" (expected one of ${EXCEPTION_REASONS.join(', ')}).`);
  }
  if (!(EXCEPTION_ASSESSMENTS as readonly string[]).includes(input.assessment)) {
    throw new Error(`Unknown supplier exception assessment "${input.assessment}" (expected one of ${EXCEPTION_ASSESSMENTS.join(', ')}).`);
  }
  if (!['SCAN', 'SYNC', 'MIGRATION'].includes(input.detectedBy)) {
    throw new Error(`Unknown supplier exception source "${input.detectedBy}" (expected SCAN, SYNC or MIGRATION).`);
  }
  if (!Array.isArray(input.evidence)) throw new Error('Supplier exception evidence must be a list.');
  const isPo = input.documentType === 'PO';
  if (input.documentType !== 'PO' && input.documentType !== 'GRN') {
    throw new Error(`Unknown document type "${String(input.documentType)}" (expected PO or GRN).`);
  }
  const docId = isPo ? input.poId : input.grnId;
  if (docId == null || (isPo ? input.grnId != null : input.poId != null)) {
    throw new Error(`A ${input.documentType} exception names exactly one ${isPo ? 'PO (poId)' : 'GRN (grnId)'}.`);
  }
  const supplier = await txQueryOne<{ supplier_code: string; supplier_name: string }>(
    tx, 'SELECT supplier_code, supplier_name FROM suppliers WHERE id = $1', [input.originalSupplierId],
  );
  if (!supplier) throw new Error(`Supplier ${input.originalSupplierId} does not exist.`);

  const docColumn = isPo ? 'po_id' : 'grn_id';
  const evidence = JSON.stringify(input.evidence);
  const sourceRef = JSON.stringify(input.sourceRef ?? {});
  const open = await txQueryOne<{ id: number }>(
    tx,
    `SELECT id FROM supplier_mapping_exceptions WHERE ${docColumn} = $1 AND status = 'OPEN' FOR UPDATE`,
    [docId],
  );
  if (open) {
    await tx.query(
      `UPDATE supplier_mapping_exceptions
          SET document_no = $2, original_supplier_id = $3, original_supplier_code = $4, original_supplier_name = $5,
              source_value = $6, source_ref = $7::jsonb, reason = $8, assessment = $9, evidence = $10::jsonb,
              proposed_supplier_id = $11, last_seen_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'OPEN'`,
      [open.id, input.documentNo, input.originalSupplierId, supplier.supplier_code, supplier.supplier_name,
        input.sourceValue, sourceRef, input.reason, input.assessment, evidence, input.proposedSupplierId ?? null],
    );
    return { id: Number(open.id), created: false };
  }
  const row = await txQueryOne<{ id: number }>(
    tx,
    `INSERT INTO supplier_mapping_exceptions
       (document_type, ${docColumn}, document_no, original_supplier_id, original_supplier_code, original_supplier_name,
        source_value, source_ref, reason, assessment, evidence, proposed_supplier_id, detected_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12, $13)
     RETURNING id`,
    [input.documentType, docId, input.documentNo, input.originalSupplierId, supplier.supplier_code, supplier.supplier_name,
      input.sourceValue, sourceRef, input.reason, input.assessment, evidence, input.proposedSupplierId ?? null, input.detectedBy],
  );
  return { id: Number(row!.id), created: true };
}
