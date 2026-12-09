/**
 * Job Work reference codes (package p3-jw, migration 066).
 *
 * One permanent code per outward line, unique across Job Work (jw_ref_codes.code_key), never
 * re-used: a cancelled line keeps its code with status CANCELLED, and minted codes come from a
 * sequence that only moves forward. The code is the line's own existing identifier when that is
 * valid and unique across Job Work, so the sheets and the ERP use the same ID:
 *   conversion -> its challan number (one line per challan; the sheet's inward rows quote it),
 *   FMS / RGP  -> the line's unique code (DC-275-536, RGO-277-519; the inward tabs quote it).
 * Otherwise a code is minted: JWREF-<6-digit serial><Luhn check digit> (JWREF-0000018), so a
 * mistyped minted code is caught instead of loading another outward.
 *
 * Existing rows get their codes only through the dry-run-first, audited backfill
 * (planRefCodeBackfill / applyRefCodeBackfill); an existing valid code is never altered.
 */
import { createHash } from 'node:crypto';
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { BusinessRuleError, ConflictError, NotFoundError, ValidationError } from '../../core/errors.js';
import { auditIn, type AuditActor } from '../../core/audit.js';

export type JwRefModule = 'conversion' | 'fms' | 'rgp';
export const REF_MODULES: JwRefModule[] = ['conversion', 'fms', 'rgp'];

export const OUTWARD_TABLE: Record<JwRefModule, string> = {
  conversion: 'jw_conversion_outward',
  fms: 'jw_fms_outward',
  rgp: 'jw_gate_pass_outward',
};
/** The line's own identifier, reused as its reference code when valid. */
export const LINE_ID_COLUMN: Record<JwRefModule, string> = { conversion: 'challan_no', fms: 'unique_code', rgp: 'unique_code' };
export const MODULE_LABEL: Record<JwRefModule, string> = {
  conversion: 'Conversion & Moulding challan',
  fms: 'Outsourced process (FMS) line',
  rgp: 'Returnable gate pass line',
};

/** A reusable identifier: letters, digits and / _ . - ; no blank, no formula, no leading dash. */
export const REUSABLE_CODE = /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,59}$/;
const MINTED = /^JWREF-(\d{6})(\d)$/;
export const REF_CODE_CONFIRM = 'ASSIGN JOB WORK REFERENCE CODES';

export const codeKey = (code: string): string => code.trim().toUpperCase();

/** Luhn check digit of a digit string. */
export function luhnDigit(digits: string): number {
  let sum = 0;
  let dbl = true;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return (10 - (sum % 10)) % 10;
}

export function formatMinted(serial: number): string {
  if (!Number.isInteger(serial) || serial < 1 || serial > 999_999) throw BusinessRuleError('The reference code series is exhausted (JWREF-999999).');
  const s = String(serial).padStart(6, '0');
  return `JWREF-${s}${luhnDigit(s)}`;
}

/** true / false for a JWREF code (check digit), null for any other code. */
export function mintedCheck(code: string): boolean | null {
  const m = MINTED.exec(codeKey(code));
  if (!m) return codeKey(code).startsWith('JWREF') ? false : null;
  return luhnDigit(m[1]!) === Number(m[2]);
}

/** Next minted code that is free (a restored database can hold codes past the sequence). */
export async function mintCode(tx: Queryable): Promise<string> {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const r = await txQueryOne<{ n: string }>(tx, "SELECT nextval('jw_ref_code_seq')::text AS n");
    const code = formatMinted(Number(r!.n));
    const taken = await txQueryOne(tx, 'SELECT 1 AS x FROM jw_ref_codes WHERE code_key = $1', [codeKey(code)]);
    if (!taken && !(await identifierTaken(tx, code, null))) return code;
  }
  throw BusinessRuleError('No free reference code could be minted.');
}

/** Whether a code equals an identifier of any OTHER outward line (registered or not). */
async function identifierTaken(tx: Queryable, code: string, self: { module: JwRefModule; recordId: number } | null): Promise<boolean> {
  const k = codeKey(code);
  const reg = await txQueryOne<{ module: string; record_id: string }>(tx, 'SELECT module, record_id::text FROM jw_ref_codes WHERE code_key = $1', [k]);
  if (reg && !(self && reg.module === self.module && Number(reg.record_id) === self.recordId)) return true;
  const hits = await txQuery<{ module: string; id: string }>(
    tx,
    `SELECT 'conversion' AS module, id::text FROM jw_conversion_outward WHERE upper(challan_no) = $1 OR upper(ref_code) = $1
     UNION ALL SELECT 'fms', id::text FROM jw_fms_outward WHERE upper(unique_code) = $1 OR upper(ref_code) = $1
     UNION ALL SELECT 'rgp', id::text FROM jw_gate_pass_outward WHERE upper(unique_code) = $1 OR upper(ref_code) = $1`,
    [k],
  );
  return hits.some((h) => !(self && h.module === self.module && Number(h.id) === self.recordId));
}

/** Registers `code` for a line and writes it on the line. Refuses if either already has one. */
export async function registerCode(
  tx: Queryable, input: { code: string; module: JwRefModule; recordId: number; origin: 'CHALLAN_NO' | 'LINE_CODE' | 'MINTED'; userId: number | null },
): Promise<void> {
  await tx.query(
    `INSERT INTO jw_ref_codes (code, code_key, module, record_id, origin, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
    [input.code.trim(), codeKey(input.code), input.module, input.recordId, input.origin, input.userId],
  );
  await tx.query(`UPDATE ${OUTWARD_TABLE[input.module]} SET ref_code = $2 WHERE id = $1 AND ref_code IS NULL`, [input.recordId, input.code.trim()]);
}

/**
 * The code of a line, assigning it when the line has none: its own identifier when valid and
 * unique across Job Work, else a minted one. Used when the ERP creates a line, posts a receipt
 * against it or prints it. Returns the existing code untouched when the line has one.
 */
export async function ensureRefCode(tx: Queryable, module: JwRefModule, recordId: number, userId: number | null): Promise<string> {
  const reg = await txQueryOne<{ code: string }>(tx, 'SELECT code FROM jw_ref_codes WHERE module = $1 AND record_id = $2', [module, recordId]);
  if (reg) {
    await tx.query(`UPDATE ${OUTWARD_TABLE[module]} SET ref_code = $2 WHERE id = $1 AND ref_code IS NULL`, [recordId, reg.code]);
    return reg.code;
  }
  const row = await txQueryOne<{ line_id: string | null; ref_code: string | null }>(
    tx, `SELECT ${LINE_ID_COLUMN[module]} AS line_id, ref_code FROM ${OUTWARD_TABLE[module]} WHERE id = $1 FOR UPDATE`, [recordId],
  );
  if (!row) throw NotFoundError(MODULE_LABEL[module]);
  const candidate = (row.ref_code || row.line_id || '').trim();
  if (candidate && REUSABLE_CODE.test(candidate) && mintedCheck(candidate) !== false && !(await identifierTaken(tx, candidate, { module, recordId }))) {
    const origin = row.ref_code && row.ref_code.trim() !== (row.line_id || '').trim()
      ? 'MINTED' : module === 'conversion' ? 'CHALLAN_NO' : 'LINE_CODE';
    await registerCode(tx, { code: candidate, module, recordId, origin, userId });
    return candidate;
  }
  const minted = await mintCode(tx);
  await registerCode(tx, { code: minted, module, recordId, origin: 'MINTED', userId });
  return minted;
}

/* ── Resolving a code typed or scanned on an inward form ─────────────────────────────────── */

export interface ResolvedCode {
  code: string;
  module: JwRefModule;
  recordId: number;
  registered: boolean;
  status: 'ACTIVE' | 'CANCELLED';
  origin: string | null;
}

export async function resolveRefCode(tx: Queryable, raw: string): Promise<ResolvedCode> {
  const code = String(raw ?? '').trim();
  if (!code) throw ValidationError('Enter or scan a Job Work reference code.', [{ field: 'ref_code', message: 'Required.' }]);
  if (code.length > 60 || !REUSABLE_CODE.test(code)) {
    throw ValidationError(`"${code.slice(0, 60)}" is not a valid Job Work reference code.`, [{ field: 'ref_code', message: 'Invalid code.' }]);
  }
  if (mintedCheck(code) === false) {
    throw ValidationError(`${code} fails its check digit: it was mistyped or mis-scanned. Scan the code again.`, [{ field: 'ref_code', message: 'Check digit does not match.' }]);
  }
  const k = codeKey(code);
  const reg = await txQueryOne<{ code: string; module: JwRefModule; record_id: string; status: 'ACTIVE' | 'CANCELLED'; origin: string; cancel_reason: string | null }>(
    tx, 'SELECT code, module, record_id::text, status, origin, cancel_reason FROM jw_ref_codes WHERE code_key = $1', [k],
  );
  if (reg) {
    if (reg.status === 'CANCELLED') {
      throw BusinessRuleError(`${reg.code} belongs to a cancelled ${MODULE_LABEL[reg.module]}${reg.cancel_reason ? ` (${reg.cancel_reason})` : ''}; nothing can be received against it, and the code is never re-used.`,
        { code: 'CANCELLED', refCode: reg.code, module: reg.module, recordId: Number(reg.record_id) });
    }
    return { code: reg.code, module: reg.module, recordId: Number(reg.record_id), registered: true, status: reg.status, origin: reg.origin };
  }
  // Not registered yet (a sheet line the backfill has not reached): matched on the line's own identifier.
  const hits = await txQuery<{ module: JwRefModule; id: string; code: string }>(
    tx,
    `SELECT 'conversion' AS module, id::text, challan_no AS code FROM jw_conversion_outward WHERE upper(challan_no) = $1 OR upper(ref_code) = $1
     UNION ALL SELECT 'fms', id::text, unique_code FROM jw_fms_outward WHERE upper(unique_code) = $1 OR upper(ref_code) = $1
     UNION ALL SELECT 'rgp', id::text, unique_code FROM jw_gate_pass_outward WHERE upper(unique_code) = $1 OR upper(ref_code) = $1`,
    [k],
  );
  if (hits.length === 0) {
    throw NotFoundError(`Job Work outward with reference code ${code}`);
  }
  if (hits.length > 1) {
    throw ConflictError(
      `${code} is a duplicate: it matches ${hits.length} outward lines (${hits.map((h) => `${MODULE_LABEL[h.module]} #${h.id}`).join(', ')}). ` +
      'It cannot be used until an administrator assigns unique codes (reference-code backfill).',
      { code: 'DUPLICATE', matches: hits.map((h) => ({ module: h.module, recordId: Number(h.id) })) },
    );
  }
  return { code: hits[0]!.code, module: hits[0]!.module, recordId: Number(hits[0]!.id), registered: false, status: 'ACTIVE', origin: null };
}

/* ── Backfill (dry run first) ─────────────────────────────────────────────────────────────── */

export interface BackfillRow {
  module: JwRefModule;
  recordId: number;
  lineId: string | null;
  docNo: string | null;
  date: string | null;
  jobWorker: string | null;
  item: string | null;
  proposal: 'REUSE' | 'MINT';
  code: string | null;
  reason: string;
}

export interface BackfillPlan {
  rows: BackfillRow[];
  totals: { lines: number; reuse: number; mint: number; alreadyCoded: number; byModule: Record<string, { reuse: number; mint: number }> };
  selectionHash: string;
}

export async function planRefCodeBackfill(tx: Queryable): Promise<BackfillPlan> {
  const lines = await txQuery<{ module: JwRefModule; id: string; line_id: string | null; doc_no: string | null; d: string | null; who: string | null; item: string | null }>(
    tx,
    `SELECT 'conversion' AS module, id::text, challan_no AS line_id, challan_no AS doc_no, outward_date::text AS d, vendor_name AS who, item_name AS item
       FROM jw_conversion_outward o WHERE o.ref_code IS NULL AND NOT EXISTS (SELECT 1 FROM jw_ref_codes r WHERE r.module = 'conversion' AND r.record_id = o.id)
     UNION ALL
     SELECT 'fms', id::text, unique_code, dc_no, entry_date::text, vendor_name, item_name
       FROM jw_fms_outward o WHERE o.ref_code IS NULL AND NOT EXISTS (SELECT 1 FROM jw_ref_codes r WHERE r.module = 'fms' AND r.record_id = o.id)
     UNION ALL
     SELECT 'rgp', id::text, unique_code, gate_pass_no, item_entry_date::text, supplier_name, item_description
       FROM jw_gate_pass_outward o WHERE o.ref_code IS NULL AND NOT EXISTS (SELECT 1 FROM jw_ref_codes r WHERE r.module = 'rgp' AND r.record_id = o.id)`,
  );
  // Every identifier in use anywhere in Job Work, to find cross-module duplicates.
  const used = await txQuery<{ k: string; n: number }>(
    tx,
    `SELECT k, COUNT(*)::int AS n FROM (
        SELECT DISTINCT 'conversion:' || id AS who, upper(btrim(challan_no)) AS k FROM jw_conversion_outward
        UNION SELECT DISTINCT 'conversion:' || id, upper(btrim(ref_code)) FROM jw_conversion_outward WHERE ref_code IS NOT NULL
        UNION SELECT DISTINCT 'fms:' || id, upper(btrim(unique_code)) FROM jw_fms_outward
        UNION SELECT DISTINCT 'fms:' || id, upper(btrim(ref_code)) FROM jw_fms_outward WHERE ref_code IS NOT NULL
        UNION SELECT DISTINCT 'rgp:' || id, upper(btrim(unique_code)) FROM jw_gate_pass_outward
        UNION SELECT DISTINCT 'rgp:' || id, upper(btrim(ref_code)) FROM jw_gate_pass_outward WHERE ref_code IS NOT NULL
        UNION SELECT DISTINCT module || ':' || record_id, code_key FROM jw_ref_codes
     ) u GROUP BY k`,
  );
  const count = new Map(used.map((u) => [u.k, Number(u.n)]));
  const already = await txQueryOne<{ n: number }>(tx, 'SELECT COUNT(*)::int AS n FROM jw_ref_codes');
  const rows: BackfillRow[] = lines.map((l) => {
    const id = (l.line_id || '').trim();
    const base = {
      module: l.module, recordId: Number(l.id), lineId: l.line_id, docNo: l.doc_no, date: l.d, jobWorker: l.who, item: l.item,
    };
    if (!id) return { ...base, proposal: 'MINT', code: null, reason: 'The line has no identifier of its own.' };
    if (!REUSABLE_CODE.test(id)) return { ...base, proposal: 'MINT', code: null, reason: `"${id}" is not a valid code (characters).` };
    if (mintedCheck(id) === false) return { ...base, proposal: 'MINT', code: null, reason: `"${id}" looks like a minted code but fails its check digit.` };
    if ((count.get(codeKey(id)) ?? 0) > 1) return { ...base, proposal: 'MINT', code: null, reason: `"${id}" is used by more than one Job Work line: not unique across Job Work.` };
    return { ...base, proposal: 'REUSE', code: id, reason: l.module === 'conversion' ? 'Challan number (one line per challan), unique across Job Work.' : 'Line unique code, unique across Job Work.' };
  });
  rows.sort((a, b) => a.module.localeCompare(b.module) || a.recordId - b.recordId);
  const byModule: Record<string, { reuse: number; mint: number }> = {};
  for (const m of REF_MODULES) byModule[m] = { reuse: 0, mint: 0 };
  for (const r of rows) byModule[r.module]![r.proposal === 'REUSE' ? 'reuse' : 'mint']++;
  const selectionHash = createHash('sha256')
    .update(JSON.stringify(rows.map((r) => [r.module, r.recordId, r.proposal, r.code])))
    .digest('hex');
  return {
    rows,
    totals: {
      lines: rows.length, reuse: rows.filter((r) => r.proposal === 'REUSE').length, mint: rows.filter((r) => r.proposal === 'MINT').length,
      alreadyCoded: already?.n ?? 0, byModule,
    },
    selectionHash,
  };
}

export async function applyRefCodeBackfill(
  tx: Queryable, actor: AuditActor, expectedHash: string,
): Promise<{ assigned: number; reused: number; minted: number; codes: { module: string; recordId: number; code: string; origin: string }[] }> {
  const plan = await planRefCodeBackfill(tx);
  if (plan.selectionHash !== expectedHash) {
    throw ConflictError('The Job Work lines changed since the dry run (a sheet ingest or a new outward). Run the dry run again and confirm its figures.',
      { selectionHash: plan.selectionHash, lines: plan.totals.lines });
  }
  const codes: { module: string; recordId: number; code: string; origin: string }[] = [];
  for (const r of plan.rows) {
    let code: string;
    let origin: 'CHALLAN_NO' | 'LINE_CODE' | 'MINTED';
    if (r.proposal === 'REUSE' && r.code) {
      code = r.code;
      origin = r.module === 'conversion' ? 'CHALLAN_NO' : 'LINE_CODE';
    } else {
      code = await mintCode(tx);
      origin = 'MINTED';
    }
    await registerCode(tx, { code, module: r.module, recordId: r.recordId, origin, userId: actor.userId ?? null });
    await auditIn(tx, {
      actor, action: 'UPDATE', entity: OUTWARD_TABLE[r.module], entityId: r.recordId, entityLabel: code,
      before: { ref_code: null }, after: { ref_code: code, origin },
      message: `Job Work reference code ${code} assigned to ${MODULE_LABEL[r.module]} ${r.lineId ?? `#${r.recordId}`} (${origin === 'MINTED' ? `minted: ${r.reason}` : 'existing identifier reused'}).`,
    });
    codes.push({ module: r.module, recordId: r.recordId, code, origin });
  }
  // A line whose code is registered but not written on the row (a restore of a backup taken before
  // migration 066 keeps the live registry): the registered code is written back, never a new one.
  let resynced = 0;
  for (const m of REF_MODULES) {
    const r = await txQuery<{ id: string }>(
      tx,
      `UPDATE ${OUTWARD_TABLE[m]} o SET ref_code = r.code FROM jw_ref_codes r
        WHERE r.module = $1 AND r.record_id = o.id AND o.ref_code IS NULL RETURNING o.id::text AS id`,
      [m],
    );
    resynced += r.length;
  }
  const reused = codes.filter((c) => c.origin !== 'MINTED').length;
  await auditIn(tx, {
    actor, action: 'UPDATE', entity: 'jw_ref_codes', entityLabel: 'Job Work reference-code backfill', result: 'SUCCESS',
    after: { assigned: codes.length, reused, minted: codes.length - reused, resynced, selectionHash: expectedHash, byModule: plan.totals.byModule },
    message: `Reference-code backfill: ${codes.length} line(s) coded, ${reused} existing identifier(s) reused, ${codes.length - reused} minted` +
      `${resynced ? `, ${resynced} registered code(s) written back on their line` : ''}.`,
  });
  return { assigned: codes.length, reused, minted: codes.length - reused, codes };
}
