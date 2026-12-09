/**
 * The business sheet's 'Terms' tab -> the Terms & Conditions master (owner directive 2026-12-03).
 *
 * The tab is Code | Description | (blank columns) | Terms Type (column F), one term per row. It is
 * read by the Google sync engine like every other master tab (mapping 'Terms' -> terms_conditions,
 * db/seed.ts); the engine calls syncTermsRow for each row and reconcileTermsMaster once after the
 * last one. Every row is loaded exactly as written:
 *
 *  - upserted by Code (the master's code is unique in any case): a new code is created; a known
 *    one takes the sheet's description and type (its version moves on, as a master edit does) and
 *    is switched on again if it was off;
 *  - a Terms Type is matched by name (case and spacing do not matter); a name the master does not
 *    have yet becomes a new type, printed after the existing ones;
 *  - a term the tab no longer lists is deactivated, never deleted: purchase orders and suppliers
 *    that carry it keep it, and it is no longer offered on new orders. Terms created in the ERP
 *    itself (created_by set), which never came from the tab, are left as they are. A read that
 *    would switch off more than half of the active terms at once is held back (a partly loaded
 *    tab must not empty the master) and reported for an administrator.
 *
 * Purchase orders keep their own copy of their terms (purchase_order_terms), so nothing here
 * changes an existing order. Every change is audited (source GOOGLE_SYNC).
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { auditIn, type AuditActor } from '../../core/audit.js';

/** An issue for the sync's issue log (the engine's ErrorRecord). */
export interface TermsSyncIssue {
  sheet: string; row: number | null; column: string | null; businessKey: string | null;
  severity: 'ERROR' | 'WARNING' | 'CONFLICT'; code: string; message: string;
}

interface Outcome { inserted: number; updated: number; skipped: number; rejected: number; conflicts: number; message?: string }

/** What a row of the tab is handed by the engine (a subset of its RowContext). */
export interface TermsRowContext {
  tx: Queryable;
  sheet: string;
  rowNumber: number;
  values: Record<string, string>;
  errors: TermsSyncIssue[];
  outcome: Outcome;
  /** Keys already handled in this run: the codes the tab lists (TERM:<CODE>). */
  seenKeys: Set<string>;
}

/** The longest code and text the master takes (chk_terms_code, chk_terms_description). */
const MAX_CODE = 30;
const MAX_TEXT = 2000;

export const termKey = (code: string): string => `TERM:${code.trim().toUpperCase()}`;
const normName = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

interface TermRow {
  id: number; code: string; terms_type_id: number; description: string; sort_order: number;
  is_active: boolean; is_default: boolean; version: number;
}
interface TypeRow { id: number; code: string; name: string; is_active: boolean }

const reject = (ctx: TermsRowContext, column: string | null, key: string | null, code: string, message: string): void => {
  ctx.outcome.rejected += 1;
  ctx.errors.push({ sheet: ctx.sheet, row: ctx.rowNumber, column, businessKey: key, severity: 'ERROR', code, message });
};

/** A type code from its name: capitals, digits and _ (chk_terms_type_code), unique. */
async function newTypeCode(tx: Queryable, name: string): Promise<string> {
  const base = (name.toUpperCase().replace(/&/g, ' AND ').replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'TYPE').slice(0, 34);
  const stem = base.length >= 2 ? base : `${base}_T`;
  for (let n = 1; n < 1000; n += 1) {
    const code = n === 1 ? stem : `${stem}_${n}`;
    const taken = await txQueryOne(tx, 'SELECT 1 FROM terms_types WHERE upper(code) = $1', [code]);
    if (!taken) return code;
  }
  throw new Error(`No free terms type code for "${name}".`);
}

/** The type named `name` (case and spacing aside), switched on; created after the others when new. */
async function typeFor(ctx: TermsRowContext, name: string): Promise<TypeRow> {
  const types = await txQuery<TypeRow>(ctx.tx, 'SELECT id, code, name, is_active FROM terms_types');
  const found = types.find((t) => normName(t.name) === normName(name));
  if (found) {
    if (!found.is_active) {
      await ctx.tx.query('UPDATE terms_types SET is_active = TRUE, updated_at = now() WHERE id = $1', [found.id]);
      await auditIn(ctx.tx, {
        action: 'UPDATE', entity: 'terms_type', entityId: found.id, entityLabel: found.name, source: 'GOOGLE_SYNC',
        before: { isActive: false }, after: { isActive: true },
        message: `Terms type ${found.name} switched on again: the Terms tab lists terms under it (row ${ctx.rowNumber}).`,
      });
    }
    return { ...found, id: Number(found.id), is_active: true };
  }
  const label = name.trim().replace(/\s+/g, ' ').slice(0, 120);
  const code = await newTypeCode(ctx.tx, label);
  const created = await txQueryOne<TypeRow>(
    ctx.tx,
    `INSERT INTO terms_types (code, name, sort_order, allow_multiple, is_required, is_active, is_system)
     VALUES ($1, $2, (SELECT COALESCE(MAX(sort_order), 0) + 10 FROM terms_types), TRUE, FALSE, TRUE, FALSE)
     RETURNING id, code, name, is_active`,
    [code, label],
  );
  await auditIn(ctx.tx, {
    action: 'CREATE', entity: 'terms_type', entityId: created!.id, entityLabel: label, source: 'GOOGLE_SYNC',
    after: { code, name: label },
    message: `Terms type ${label} created from the Terms tab (row ${ctx.rowNumber}); it prints after the existing types.`,
  });
  return { ...created!, id: Number(created!.id) };
}

const termAudit = (t: Pick<TermRow, 'code' | 'description' | 'is_active' | 'is_default' | 'version' | 'sort_order'>, type: string) => ({
  code: t.code, type, description: t.description, isActive: t.is_active, isDefault: t.is_default, version: Number(t.version),
  sortOrder: Number(t.sort_order),
});

/** One row of the Terms tab: the term upserted by its code. */
export async function syncTermsRow(ctx: TermsRowContext): Promise<void> {
  const code = (ctx.values.code ?? '').trim();
  const description = (ctx.values.description ?? '').trim();
  const typeName = (ctx.values.terms_type ?? '').trim();
  if (!code) {
    reject(ctx, 'Code', null, 'TERMS_CODE_MISSING', `Row ${ctx.rowNumber} has a term but no Code; it was not loaded.`);
    return;
  }
  if (code.length > MAX_CODE || /\s/.test(code)) {
    reject(ctx, 'Code', code, 'TERMS_CODE_INVALID', `Code "${code}" is not loaded: a term code is 1 to ${MAX_CODE} characters without spaces.`);
    return;
  }
  const key = termKey(code);
  if (ctx.seenKeys.has(key)) {
    reject(ctx, 'Code', code, 'TERMS_CODE_DUPLICATE', `Code ${code} is listed again on row ${ctx.rowNumber}; only its first row was loaded.`);
    return;
  }
  // Listed: whatever happens below, the reconcile must not switch this code off.
  ctx.seenKeys.add(key);
  if (!description) {
    reject(ctx, 'Description', code, 'TERMS_TEXT_MISSING', `Term ${code} has no Description; it was not loaded.`);
    return;
  }
  if (description.length > MAX_TEXT) {
    reject(ctx, 'Description', code, 'TERMS_TEXT_TOO_LONG', `Term ${code} is ${description.length} characters long; a term is at most ${MAX_TEXT}.`);
    return;
  }
  if (!typeName) {
    reject(ctx, 'Terms Type', code, 'TERMS_TYPE_MISSING', `Term ${code} has no Terms Type; it was not loaded.`);
    return;
  }

  const type = await typeFor(ctx, typeName);
  // The tab's own order is the order within each type (rows are 2, 3, ...).
  const sortOrder = Math.max(0, ctx.rowNumber - 1) * 10;
  const existing = await txQueryOne<TermRow>(
    ctx.tx,
    `SELECT id, code, terms_type_id, description, sort_order, is_active, is_default, version
       FROM terms_conditions WHERE upper(code) = upper($1)`,
    [code],
  );

  if (!existing) {
    const t = await txQueryOne<TermRow>(
      ctx.tx,
      `INSERT INTO terms_conditions (code, terms_type_id, description, is_default, sort_order, is_active)
       VALUES ($1, $2, $3, FALSE, $4, TRUE)
       RETURNING id, code, terms_type_id, description, sort_order, is_active, is_default, version`,
      [code, type.id, description, sortOrder],
    );
    await auditIn(ctx.tx, {
      action: 'CREATE', entity: 'terms_condition', entityId: t!.id, entityLabel: `${code}: ${type.name}`, source: 'GOOGLE_SYNC',
      after: termAudit(t!, type.name), message: `Term ${code} loaded from the Terms tab (row ${ctx.rowNumber}).`,
    });
    ctx.outcome.inserted += 1;
    return;
  }

  const textOrType = existing.description !== description || Number(existing.terms_type_id) !== type.id;
  const reactivate = !existing.is_active;
  if (!textOrType && !reactivate) {
    // Unchanged. The order within the type follows the tab silently (not a change of the term).
    if (Number(existing.sort_order) !== sortOrder) {
      await ctx.tx.query('UPDATE terms_conditions SET sort_order = $2 WHERE id = $1', [existing.id, sortOrder]);
    }
    ctx.outcome.skipped += 1;
    return;
  }
  const updated = await txQueryOne<TermRow>(
    ctx.tx,
    `UPDATE terms_conditions
        SET description = $2, terms_type_id = $3, sort_order = $4, is_active = TRUE,
            version = version + CASE WHEN $5::boolean THEN 1 ELSE 0 END, updated_at = now(), updated_by = NULL
      WHERE id = $1
      RETURNING id, code, terms_type_id, description, sort_order, is_active, is_default, version`,
    [existing.id, description, type.id, sortOrder, textOrType],
  );
  const typeBefore = Number(existing.terms_type_id) === type.id
    ? type.name
    : (await txQueryOne<{ name: string }>(ctx.tx, 'SELECT name FROM terms_types WHERE id = $1', [existing.terms_type_id]))?.name ?? '';
  const what = [
    existing.description !== description ? 'its text' : '',
    Number(existing.terms_type_id) !== type.id ? `its type (${typeBefore} -> ${type.name})` : '',
    reactivate ? 'switched on again' : '',
  ].filter(Boolean).join(', ');
  await auditIn(ctx.tx, {
    action: 'UPDATE', entity: 'terms_condition', entityId: existing.id, entityLabel: `${existing.code}: ${type.name}`, source: 'GOOGLE_SYNC',
    before: termAudit(existing, typeBefore), after: termAudit(updated!, type.name),
    message: `Term ${existing.code} updated from the Terms tab (row ${ctx.rowNumber}): ${what}. Purchase orders keep their own copy.`,
  });
  ctx.outcome.updated += 1;
}

/**
 * After the tab's last row: the terms it no longer lists are deactivated (never deleted). Only
 * terms that came from the tab (or the seeded list) are considered; a term created in the ERP is
 * left alone. Held back, and reported, when it would switch off more than half of the active
 * terms at once, or when the tab listed no code at all.
 */
export async function reconcileTermsMaster(ctx: {
  tx: Queryable; seenKeys: Set<string>; outcome: Outcome; errors: TermsSyncIssue[]; sheet: string; jobId: number; actor?: AuditActor;
}): Promise<{ deactivated: number; held: boolean }> {
  const listed = [...ctx.seenKeys].filter((k) => k.startsWith('TERM:')).length;
  if (listed === 0) return { deactivated: 0, held: false };
  const active = await txQuery<TermRow & { type_name: string }>(
    ctx.tx,
    `SELECT c.id, c.code, c.terms_type_id, c.description, c.sort_order, c.is_active, c.is_default, c.version, t.name AS type_name
       FROM terms_conditions c JOIN terms_types t ON t.id = c.terms_type_id
      WHERE c.is_active AND c.created_by IS NULL`,
  );
  const gone = active.filter((t) => !ctx.seenKeys.has(termKey(t.code)));
  if (gone.length === 0) return { deactivated: 0, held: false };
  if (gone.length * 2 > active.length) {
    const message = `The Terms tab no longer lists ${gone.length} of the ${active.length} active terms (${gone.slice(0, 12).map((t) => t.code).join(', ')}`
      + `${gone.length > 12 ? ', ...' : ''}). So large a change is held back: none was switched off. Check the tab; if it is right, deactivate them in the Terms & Conditions master.`;
    ctx.errors.push({ sheet: ctx.sheet, row: null, column: 'Code', businessKey: 'TERMS_MASTER', severity: 'WARNING', code: 'TERMS_DEACTIVATION_HELD', message });
    ctx.outcome.message = [ctx.outcome.message, message].filter(Boolean).join(' ');
    return { deactivated: 0, held: true };
  }
  await ctx.tx.query(
    'UPDATE terms_conditions SET is_active = FALSE, is_default = FALSE, updated_at = now(), updated_by = NULL WHERE id = ANY($1::bigint[])',
    [gone.map((t) => t.id)],
  );
  for (const t of gone) {
    await auditIn(ctx.tx, {
      actor: ctx.actor, action: 'UPDATE', entity: 'terms_condition', entityId: t.id, entityLabel: `${t.code}: ${t.type_name}`, source: 'GOOGLE_SYNC',
      before: termAudit(t, t.type_name), after: termAudit({ ...t, is_active: false, is_default: false }, t.type_name),
      message: `Term ${t.code} deactivated by sync run #${ctx.jobId}: the Terms tab no longer lists it. It is kept (never deleted); purchase orders and suppliers that carry it keep it.`,
    });
  }
  ctx.outcome.updated += gone.length;
  const note = `${gone.length} term(s) no longer in the tab were deactivated: ${gone.map((t) => t.code).join(', ')}.`;
  ctx.outcome.message = [ctx.outcome.message, note].filter(Boolean).join(' ');
  return { deactivated: gone.length, held: false };
}
