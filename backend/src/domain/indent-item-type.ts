/**
 * Indent Type -> item rule (owner brief batch2, 2026-11-24; owner directive 2026-12-01 evening:
 * the types are those of Item Master column L, domain/item-master-indent-types.ts).
 *
 * An item belongs to the Indent Type its Item Master record names (items.indent_type_id, read
 * from column L by the sync).
 *   - An item classified under a DIFFERENT type is refused on an indent line, always
 *     (422 ITEM_TYPE_MISMATCH).
 *   - An unclassified item (indent_type_id NULL: a blank or #N/A column-L cell) is an exception,
 *     never a guess. Under the default rule MAPPED_ONLY_WARN it is accepted with a warning
 *     ("No indent type - needs classification"), returned with the saved indent; under STRICT it
 *     is refused (422 ITEM_TYPE_UNMAPPED).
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

/**
 * Whether an item may go on an indent of `indentType`. Only the Item Master record decides:
 * an item classified under the type MATCHes, one classified under another type is
 * OTHER_TYPE, and an unclassified item is UNMAPPED — never a guess. (e74ad3c inferred a type
 * for unclassified items from their inventory category and description keywords — the rule
 * migration 052 also wrote into the items, filing "Bearing 32214 Taper Roller" under PACKING
 * for the "tape" in "Taper" and "Coil Spring" under CHEMICAL for its "oil"; p3-items removed it.)
 * The extra fields of TypedItem are accepted for the callers' sake and not read.
 */
export function isItemCompatibleWithIndentType(
  item: TypedItem,
  indentType: { id: number; name: string; code?: string } | null,
): TypeMatch {
  if (!indentType) return 'MATCH';
  return typeMatchOf(item.indent_type_id, indentType.id);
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
        message: `${item.item_code} is a ${item.indent_type_name ?? 'different category'} item in Item Master column L, ` +
          `not ${indentType.name}. Choose an item of this indent's type, or change the indent type.`,
      });
    } else if (match === 'UNMAPPED') {
      const issue: LineTypeIssue = {
        index, itemId: item.id, itemCode: item.item_code, reason: 'ITEM_TYPE_UNMAPPED', itemTypeName: null,
        message: rule === 'STRICT'
          ? `${item.item_code} has no Indent Type in Item Master column L, and only items classified as ${indentType.name} may be indented. ` +
            'Ask the Item Master owner to classify it first.'
          : `${item.item_code} has no Indent Type in Item Master column L (needs classification). It was accepted under ${indentType.name}.`,
      };
      (rule === 'STRICT' ? out.errors : out.warnings).push(issue);
    }
  });
  return out;
}
