/**
 * Job Work: base units and item-specific conversion factors (package p3-jw, migration 066).
 *
 *   - Every item has a base unit: the one an authorised user set (item_base_units), else the
 *     item's own UOM, which is never changed here. A UOM code without a letter is no unit.
 *   - A factor reads "1 <base unit> = <factor> <unit>" for ONE item (e.g. 1 PCS = 2 KG).
 *     Factors are maintained by job_work.config with a reason; every change is kept in
 *     item_uom_conversion_history and audited.
 *   - A quantity changes unit only through such a factor. Spellings of one unit are the same
 *     unit (normUom, the twin of SQL jw_norm_uom); KG and NOS/PCS are never the same unit, and no
 *     factor is ever assumed or invented: a missing or invalid factor refuses the movement.
 */
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import { BusinessRuleError, NotFoundError, ValidationError } from '../../core/errors.js';
import { auditIn, type AuditActor } from '../../core/audit.js';

const KG = new Set(['KG', 'KGS', 'KILOGRAM', 'KILOGRAMS', 'KILO', 'KILOS']);
const COUNT = new Set(['NOS', 'NO', 'NUMBER', 'NUMBERS', 'PCS', 'PC', 'PIECE', 'PIECES', 'QTY', 'QUANTITY']);

/** Twin of SQL jw_norm_uom (migration 066): the canonical code of a unit, or null when it is no unit. */
export function normUom(u: unknown): string | null {
  if (u === null || u === undefined) return null;
  const raw = String(u).trim();
  if (!raw) return null;
  const s = raw.replace(/[.\s]+$/, '').toUpperCase();
  if (KG.has(s)) return 'KG';
  if (COUNT.has(s)) return 'NOS';
  if (!/[A-Z]/.test(raw.toUpperCase())) return null;
  return s;
}

/** How a unit is shown: the canonical code (KG, NOS, MTR ...). */
export const unitLabel = (u: string | null | undefined): string => normUom(u) ?? (u ? String(u) : '-');

export interface ItemFactor { id: number; uom: string; factor: number; baseUom: string; remarks: string | null; updatedAt: unknown }

export interface ItemUnits {
  itemId: number;
  itemCode: string;
  description: string;
  /** The item's own UOM code as the master holds it. */
  itemUom: string | null;
  baseUom: string | null;
  baseSource: 'OVERRIDE' | 'ITEM_UOM' | null;
  /** Active factors set against the current base unit. */
  factors: ItemFactor[];
  /** Active factors set against an earlier base unit: void until set again. */
  staleFactors: ItemFactor[];
}

export async function loadItemUnits(tx: Queryable, itemId: number): Promise<ItemUnits> {
  const it = await txQueryOne<{ id: number; item_code: string; item_description: string; uom: string | null; override: string | null }>(
    tx,
    `SELECT i.id, i.item_code, i.item_description, u.code AS uom, b.base_uom AS override
       FROM items i LEFT JOIN lookups u ON u.id = i.uom_id LEFT JOIN item_base_units b ON b.item_id = i.id
      WHERE i.id = $1`,
    [itemId],
  );
  if (!it) throw NotFoundError('Item');
  const override = normUom(it.override);
  const own = normUom(it.uom);
  const baseUom = override ?? own;
  const rows = await txQuery<{ id: number; uom: string; factor: string; base_uom: string; remarks: string | null; updated_at: unknown }>(
    tx,
    'SELECT id, uom, factor::text AS factor, base_uom, remarks, updated_at FROM item_uom_conversions WHERE item_id = $1 AND active ORDER BY uom',
    [itemId],
  );
  const all = rows.map((r) => ({ id: Number(r.id), uom: normUom(r.uom) ?? r.uom, factor: Number(r.factor), baseUom: normUom(r.base_uom) ?? r.base_uom, remarks: r.remarks, updatedAt: r.updated_at }));
  return {
    itemId: Number(it.id), itemCode: it.item_code, description: it.item_description, itemUom: it.uom,
    baseUom, baseSource: override ? 'OVERRIDE' : own ? 'ITEM_UOM' : null,
    factors: all.filter((f) => f.baseUom === baseUom && Number.isFinite(f.factor) && f.factor > 0),
    staleFactors: all.filter((f) => f.baseUom !== baseUom),
  };
}

export const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;

export interface Converted {
  qty: number;
  /** How many `from` units make one `to` unit (1 when the same unit). */
  fromPerTo: number;
  /** Human text of the factor used, e.g. "1 NOS = 2 KG (item JW-01)". */
  factorText: string;
}

/**
 * `qty` of unit `from` in unit `to`, for the item `units` (null when the movement is not linked to
 * an item). Throws a BusinessRuleError naming what is missing; never assumes a factor.
 */
export function convertQty(units: ItemUnits | null, qty: number, fromRaw: string, toRaw: string, what = 'quantity'): Converted {
  const from = normUom(fromRaw);
  const to = normUom(toRaw);
  if (!from) throw ValidationError(`"${fromRaw}" is not a unit of measure.`, [{ field: 'uom', message: 'Pick a unit.' }]);
  if (!to) throw BusinessRuleError(`The reconciliation unit "${toRaw}" is not a unit of measure; the ${what} cannot be reconciled.`);
  if (!Number.isFinite(qty)) throw ValidationError(`The ${what} is not a number.`);
  if (from === to) return { qty: round4(qty), fromPerTo: 1, factorText: 'same unit' };
  if (!units) {
    throw BusinessRuleError(
      `A ${what} in ${from} cannot be reconciled against ${to}: the line is not linked to an item of the Item Master, ` +
      'so no conversion factor can apply. Link the item, or enter the quantity in ' + to + '.',
      { code: 'NO_ITEM_FOR_CONVERSION', from, to },
    );
  }
  const base = units.baseUom;
  if (!base) {
    throw BusinessRuleError(
      `Item ${units.itemCode} has no base unit (its UOM is blank or not a unit). An authorised user must set it ` +
      '(Job Work > Units & Conversions) before a quantity can change unit.',
      { code: 'NO_BASE_UNIT', itemId: units.itemId, from, to },
    );
  }
  const factorOf = (u: string): number | null => units.factors.find((f) => f.uom === u)?.factor ?? null;
  const missing = (u: string) => BusinessRuleError(
    `No conversion factor between ${u} and ${base} for item ${units.itemCode} (${units.description}). ` +
    `An authorised user must define "1 ${base} = ? ${u}" (Job Work > Units & Conversions); quantities are never converted without it.`,
    { code: 'FACTOR_MISSING', itemId: units.itemId, itemCode: units.itemCode, from, to, baseUom: base, missingUnit: u },
  );
  // from -> base
  let inBase: number;
  let fromPerBase: number;
  if (from === base) { inBase = qty; fromPerBase = 1; } else {
    const k = factorOf(from);
    if (!k || !(k > 0)) throw missing(from);
    inBase = qty / k;
    fromPerBase = k;
  }
  // base -> to
  if (to === base) {
    return { qty: round4(inBase), fromPerTo: round6(fromPerBase), factorText: `1 ${base} = ${fromPerBase} ${from} (item ${units.itemCode})` };
  }
  const kt = factorOf(to);
  if (!kt || !(kt > 0)) throw missing(to);
  return {
    qty: round4(inBase * kt), fromPerTo: round6(fromPerBase / kt),
    factorText: from === base ? `1 ${base} = ${kt} ${to} (item ${units.itemCode})` : `1 ${base} = ${fromPerBase} ${from} = ${kt} ${to} (item ${units.itemCode})`,
  };
}

/** Every unit an item's quantity can be shown in: the base unit and each factor's unit. */
export function alternatives(units: ItemUnits | null, qtyInBase: number, base: string): { uom: string; qty: number }[] {
  const out = [{ uom: base, qty: round4(qtyInBase) }];
  if (!units || units.baseUom !== base) return out;
  for (const f of units.factors) out.push({ uom: f.uom, qty: round4(qtyInBase * f.factor) });
  return out;
}

/* ── Maintenance (job_work.admin) ─────────────────────────────────────────────────────────── */

const FACTOR_MAX = 1_000_000;

function validUnit(raw: string, field: string): string {
  const u = normUom(raw);
  if (!u || u.length > 30) throw ValidationError(`"${raw}" is not a unit of measure.`, [{ field, message: 'Use a unit code such as KG, NOS, MTR.' }]);
  return u;
}

export function validFactor(raw: unknown): number {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,7}(\.\d{1,6})?$/.test(s)) {
    throw ValidationError('The factor must be a positive number with at most 6 decimals.', [{ field: 'factor', message: 'e.g. 2 or 0.0045' }]);
  }
  const n = Number(s);
  if (!(n > 0) || n > FACTOR_MAX) throw ValidationError(`The factor must be greater than 0 and at most ${FACTOR_MAX}.`, [{ field: 'factor', message: 'Out of range.' }]);
  return n;
}

function needReason(reason: string | null | undefined): string {
  return (reason ?? '').trim();
}

export async function setFactor(
  tx: Queryable, actor: AuditActor,
  input: { itemId: number; uom: string; factor: unknown; reason: string; remarks?: string | null },
): Promise<{ id: number; action: 'CREATE' | 'UPDATE' | 'UNCHANGED' }> {
  const units = await loadItemUnits(tx, input.itemId);
  if (!units.baseUom) {
    throw BusinessRuleError(`Item ${units.itemCode} has no base unit: set its base unit first.`, { code: 'NO_BASE_UNIT' });
  }
  const uom = validUnit(input.uom, 'uom');
  if (uom === units.baseUom) throw ValidationError(`${uom} is the item's base unit; a factor converts to another unit.`, [{ field: 'uom', message: 'Pick another unit.' }]);
  const factor = validFactor(input.factor);
  const reason = needReason(input.reason);
  const existing = await txQueryOne<{ id: number; factor: string; base_uom: string }>(
    tx, 'SELECT id, factor::text AS factor, base_uom FROM item_uom_conversions WHERE item_id = $1 AND upper(uom) = $2 AND active FOR UPDATE',
    [units.itemId, uom],
  );
  let id: number;
  let action: 'CREATE' | 'UPDATE' | 'UNCHANGED';
  if (existing && Number(existing.factor) === factor && normUom(existing.base_uom) === units.baseUom) {
    return { id: Number(existing.id), action: 'UNCHANGED' };
  }
  if (existing) {
    await tx.query(
      `UPDATE item_uom_conversions SET factor = $2, base_uom = $3, remarks = COALESCE($4, remarks), updated_by = $5, updated_at = now() WHERE id = $1`,
      [existing.id, factor, units.baseUom, input.remarks ?? null, actor.userId ?? null],
    );
    id = Number(existing.id);
    action = 'UPDATE';
  } else {
    const row = await txQueryOne<{ id: number }>(
      tx,
      `INSERT INTO item_uom_conversions (item_id, uom, base_uom, factor, remarks, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
      [units.itemId, uom, units.baseUom, factor, input.remarks ?? null, actor.userId ?? null],
    );
    id = Number(row!.id);
    action = 'CREATE';
  }
  await tx.query(
    `INSERT INTO item_uom_conversion_history (conversion_id, item_id, item_code, action, uom, base_uom, old_factor, new_factor, reason, changed_by, changed_by_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [id, units.itemId, units.itemCode, action, uom, units.baseUom, existing ? Number(existing.factor) : null, factor, reason, actor.userId ?? null, actor.name ?? null],
  );
  await auditIn(tx, {
    actor, action: action === 'CREATE' ? 'CREATE' : 'UPDATE', entity: 'item_uom_conversions', entityId: id,
    entityLabel: `${units.itemCode} ${uom}`,
    before: existing ? { factor: Number(existing.factor), base_uom: existing.base_uom } : undefined,
    after: { item_id: units.itemId, uom, base_uom: units.baseUom, factor },
    message: `Conversion factor of ${units.itemCode}: 1 ${units.baseUom} = ${factor} ${uom}` +
      `${existing ? ` (was ${Number(existing.factor)})` : ''}. Reason: ${reason}`,
  });
  return { id, action };
}

export async function deactivateFactor(tx: Queryable, actor: AuditActor, id: number, reasonRaw: string): Promise<void> {
  const reason = needReason(reasonRaw);
  const f = await txQueryOne<{ id: number; item_id: number; uom: string; base_uom: string; factor: string; active: boolean; item_code: string }>(
    tx, `SELECT c.id, c.item_id, c.uom, c.base_uom, c.factor::text AS factor, c.active, i.item_code
           FROM item_uom_conversions c JOIN items i ON i.id = c.item_id WHERE c.id = $1 FOR UPDATE OF c`, [id],
  );
  if (!f) throw NotFoundError('Conversion factor');
  if (!f.active) throw BusinessRuleError('This factor is already inactive.');
  await tx.query('UPDATE item_uom_conversions SET active = FALSE, updated_by = $2, updated_at = now() WHERE id = $1', [id, actor.userId ?? null]);
  await tx.query(
    `INSERT INTO item_uom_conversion_history (conversion_id, item_id, item_code, action, uom, base_uom, old_factor, new_factor, reason, changed_by, changed_by_name)
     VALUES ($1, $2, $3, 'DEACTIVATE', $4, $5, $6, NULL, $7, $8, $9)`,
    [id, f.item_id, f.item_code, f.uom, f.base_uom, Number(f.factor), reason, actor.userId ?? null, actor.name ?? null],
  );
  await auditIn(tx, {
    actor, action: 'UPDATE', entity: 'item_uom_conversions', entityId: id, entityLabel: `${f.item_code} ${f.uom}`,
    before: { factor: Number(f.factor), active: true }, after: { active: false },
    message: `Conversion factor of ${f.item_code} (1 ${f.base_uom} = ${Number(f.factor)} ${f.uom}) deactivated. Reason: ${reason}`,
  });
}

export async function setBaseUnit(tx: Queryable, actor: AuditActor, itemId: number, baseRaw: string, reasonRaw: string): Promise<{ old: string | null; base: string }> {
  const reason = needReason(reasonRaw);
  const base = validUnit(baseRaw, 'base_uom');
  const units = await loadItemUnits(tx, itemId);
  if (units.baseUom === base) throw BusinessRuleError(`${base} is already the base unit of ${units.itemCode}.`);
  await tx.query(
    `INSERT INTO item_base_units (item_id, base_uom, reason, set_by, set_by_name, set_at) VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (item_id) DO UPDATE SET base_uom = EXCLUDED.base_uom, reason = EXCLUDED.reason, set_by = EXCLUDED.set_by,
       set_by_name = EXCLUDED.set_by_name, set_at = now()`,
    [itemId, base, reason, actor.userId ?? null, actor.name ?? null],
  );
  await tx.query(
    `INSERT INTO item_uom_conversion_history (item_id, item_code, action, old_base_uom, new_base_uom, reason, changed_by, changed_by_name)
     VALUES ($1, $2, 'BASE_UNIT', $3, $4, $5, $6, $7)`,
    [itemId, units.itemCode, units.baseUom, base, reason, actor.userId ?? null, actor.name ?? null],
  );
  await auditIn(tx, {
    actor, action: 'UPDATE', entity: 'item_base_units', entityId: itemId, entityLabel: units.itemCode,
    before: { base_uom: units.baseUom, source: units.baseSource }, after: { base_uom: base },
    message: `Base unit of ${units.itemCode} set to ${base} (was ${units.baseUom ?? 'none'}); the item master UOM is unchanged.` +
      `${units.factors.length ? ` ${units.factors.length} factor(s) set against ${units.baseUom} no longer apply until set again.` : ''} Reason: ${reason}`,
  });
  return { old: units.baseUom, base };
}
