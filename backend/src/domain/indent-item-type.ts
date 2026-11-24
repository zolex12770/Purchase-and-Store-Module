/**
 * Indent Type -> item rule (owner brief batch2, 2026-11-24).
 *
 * An item belongs to the Indent Type its Item Master record names (items.indent_type_id).
 *   - An item classified under a DIFFERENT type is refused on an indent line, always
 *     (422 ITEM_TYPE_MISMATCH).
 *   - An unclassified item (indent_type_id NULL) is an exception, never a guess. Under the
 *     default rule MAPPED_ONLY_WARN it is accepted with a warning ("No indent type - needs
 *     classification"); under STRICT it is refused (422 ITEM_TYPE_UNMAPPED).
 * Lines already on an indent keep their item while the indent keeps its type (grandfathered:
 * the 2,148 sheet indents carry legacy types no item can be classified under). Changing the
 * type checks every line again.
 */
import { txQueryOne, type Queryable } from '../db/index.js';

export type ItemTypeRule = 'MAPPED_ONLY_WARN' | 'STRICT';
export const ITEM_TYPE_RULES: readonly ItemTypeRule[] = ['MAPPED_ONLY_WARN', 'STRICT'];
export const ITEM_TYPE_RULE_SETTING = 'indent.item_type_rule';
export const DEFAULT_ITEM_TYPE_RULE: ItemTypeRule = 'MAPPED_ONLY_WARN';

export type TypeMatch = 'MATCH' | 'OTHER_TYPE' | 'UNMAPPED';

/** The rule in force (setting indent.item_type_rule); the default when unset or unreadable. */
export async function itemTypeRule(q: Queryable): Promise<ItemTypeRule> {
  const row = await txQueryOne<{ value: unknown }>(q, 'SELECT value FROM app_settings WHERE key = $1', [ITEM_TYPE_RULE_SETTING]);
  const v = row?.value;
  return v === 'STRICT' || v === 'MAPPED_ONLY_WARN' ? v : DEFAULT_ITEM_TYPE_RULE;
}

export function typeMatchOf(itemTypeId: number | null | undefined, indentTypeId: number | null | undefined): TypeMatch {
  if (itemTypeId == null) return 'UNMAPPED';
  if (indentTypeId == null) return 'MATCH';
  return Number(itemTypeId) === Number(indentTypeId) ? 'MATCH' : 'OTHER_TYPE';
}

export interface TypedItem {
  id: number;
  item_code: string;
  indent_type_id: number | null;
  indent_type_name: string | null;
  inventory_category?: string | null;
  main_group_name?: string | null;
  item_description?: string;
}

export function isItemCompatibleWithIndentType(
  item: TypedItem,
  indentType: { id: number; name: string; code?: string } | null,
): TypeMatch {
  if (!indentType) return 'MATCH';
  if (item.indent_type_id != null) {
    return Number(item.indent_type_id) === Number(indentType.id) ? 'MATCH' : 'OTHER_TYPE';
  }

  // Category / Group inference when indent_type_id is null on the item
  const code = (indentType.code || '').toUpperCase();
  const name = (indentType.name || '').toUpperCase();
  const cat = (item.inventory_category || '').toUpperCase();
  const desc = (item.item_description || '').toLowerCase();
  const mg = (item.main_group_name || '').toLowerCase();

  const isPackingItem = ['label', 'box', 'bag', 'wooden pallet', 'cap', 'ld plain bag', 'corrugated box', 'tape', 'stretch film', 'volte box', 'jar'].some((p) => mg.includes(p)) ||
    desc.includes('packing') || desc.includes('corrugated') || desc.includes('box') || desc.includes('bag') || desc.includes('pallet') || desc.includes('label') || desc.includes('tape');

  const isChemicalItem = mg.includes('chemical') || mg.includes('oil') || desc.includes('chemical') || desc.includes('acid') || desc.includes('thinner') || desc.includes('oil') || desc.includes('lubricant') || desc.includes('grease');

  if (code.includes('RAW_MATERIAL') || code.includes('NON_CONSUMABLE') || name.includes('RAW MATERIAL') || name.includes('NON CONSUMABLE')) {
    if (cat === 'RM') return 'MATCH';
    if (cat === 'TRADING' || cat === 'WIP' || cat === 'FG') return 'OTHER_TYPE';
    return 'OTHER_TYPE';
  }

  if (code.includes('TRADING') || name.includes('TRADING')) {
    if (cat === 'TRADING') return 'MATCH';
    if (cat === 'RM' || cat === 'WIP') return 'OTHER_TYPE';
    return 'OTHER_TYPE';
  }

  if (code.includes('PACKING') || name.includes('PACKING')) {
    if (cat === 'RM' || cat === 'TRADING') return 'OTHER_TYPE';
    if (cat === 'GENERAL' && isPackingItem) return 'MATCH';
    return 'OTHER_TYPE';
  }

  if (code.includes('CHEMICAL') || name.includes('CHEMICAL')) {
    if (cat === 'RM' || cat === 'TRADING') return 'OTHER_TYPE';
    if (cat === 'GENERAL' && isChemicalItem) return 'MATCH';
    return 'OTHER_TYPE';
  }

  if (code.includes('SEMI_FINISHED') || code.includes('WIP') || name.includes('SEMI FINISHED')) {
    if (cat === 'WIP') return 'MATCH';
    if (cat === 'RM' || cat === 'TRADING') return 'OTHER_TYPE';
    return 'OTHER_TYPE';
  }

  if (code.includes('CONSUMABLE') || code.includes('NEW_REQUIREMENT') || code.includes('SPARES') || code.includes('OTHER') || name.includes('CONSUMABLE') || name.includes('NEW REQUIREMENT') || name.includes('STORES') || name.includes('OTHER')) {
    if (cat === 'RM' || cat === 'TRADING') return 'OTHER_TYPE';
    if (cat === 'GENERAL') return 'MATCH';
    return 'OTHER_TYPE';
  }

  return 'UNMAPPED';
}

export interface LineTypeIssue {
  /** Index of the line in the request body (fieldErrors key lines.<index>.itemId). */
  index: number;
  itemId: number;
  itemCode: string;
  reason: 'ITEM_TYPE_MISMATCH' | 'ITEM_TYPE_UNMAPPED';
  itemTypeName: string | null;
  message: string;
}

export interface TypeCheckResult {
  errors: LineTypeIssue[];
  warnings: LineTypeIssue[];
}

/**
 * Checks the lines of an indent of type `indentType` against the Item Master. `grandfathered`
 * holds item ids that are exempt (already on the indent, whose type did not change). With no
 * indent type (a legacy indent edited without one) there is nothing to compare against.
 */
export function checkIndentItemTypes(
  lines: readonly { itemId: number }[],
  items: ReadonlyMap<number, TypedItem>,
  indentType: { id: number; name: string; code?: string } | null,
  rule: ItemTypeRule,
  grandfathered: ReadonlySet<number> = new Set(),
): TypeCheckResult {
  const out: TypeCheckResult = { errors: [], warnings: [] };
  if (!indentType) return out;
  lines.forEach((line, index) => {
    if (grandfathered.has(line.itemId)) return;
    const item = items.get(line.itemId);
    if (!item) return;
    const match = isItemCompatibleWithIndentType(item, indentType);
    if (match === 'OTHER_TYPE') {
      out.errors.push({
        index, itemId: item.id, itemCode: item.item_code, reason: 'ITEM_TYPE_MISMATCH',
        itemTypeName: item.indent_type_name,
        message: `${item.item_code} is a ${item.indent_type_name ?? 'different category'} item, not ${indentType.name}. ` +
          'Choose an item of this indent\'s type, or change the indent type.',
      });
    } else if (match === 'UNMAPPED') {
      const issue: LineTypeIssue = {
        index, itemId: item.id, itemCode: item.item_code, reason: 'ITEM_TYPE_UNMAPPED', itemTypeName: null,
        message: rule === 'STRICT'
          ? `${item.item_code} has no Indent Type in the Item Master, and only items classified as ${indentType.name} may be indented. ` +
            'Ask the Item Master owner to classify it first.'
          : `${item.item_code} has no Indent Type in the Item Master (needs classification). It was accepted under ${indentType.name}.`,
      };
      (rule === 'STRICT' ? out.errors : out.warnings).push(issue);
    }
  });
  return out;
}
