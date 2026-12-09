/**
 * The spreadsheet each inventory workbook is read from (the inventory sync) and written to (the sheet
 * write-back, migration 080): the live workbook (INVENTORY_SHEETS), or the copy named for it in
 * INVENTORY_SHEET_IDS, a JSON object such as {"GENERAL":"<id>","RM":"<id>"}. That is how a bench or a
 * test points both at the owner's test copies (decision 2-Dec-2026: the writer's targets must be
 * overridable, production workbooks are only read there).
 */
import { INVENTORY_CATEGORIES, type InventoryCategory } from '../../domain/inventory.js';
import { INVENTORY_SHEETS } from './sheet-model.js';

const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

export interface SheetIdOverrides {
  ids: Partial<Record<InventoryCategory, string>>;
  /** Why INVENTORY_SHEET_IDS cannot be used (then nothing is read or written from it). */
  problem: string | null;
}

export function sheetIdOverrides(): SheetIdOverrides {
  const raw = (process.env.INVENTORY_SHEET_IDS ?? '').trim();
  if (!raw) return { ids: {}, problem: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ids: {}, problem: 'INVENTORY_SHEET_IDS is not valid JSON (expected {"GENERAL":"<spreadsheet id>", ...}).' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ids: {}, problem: 'INVENTORY_SHEET_IDS must be an object such as {"GENERAL":"<spreadsheet id>"}.' };
  }
  const ids: Partial<Record<InventoryCategory, string>> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const category = key.trim().toUpperCase() as InventoryCategory;
    if (!INVENTORY_CATEGORIES.includes(category)) return { ids: {}, problem: `INVENTORY_SHEET_IDS names an unknown workbook "${key}".` };
    if (typeof value !== 'string' || !SPREADSHEET_ID.test(value.trim())) {
      return { ids: {}, problem: `INVENTORY_SHEET_IDS.${key} is not a spreadsheet id (the part of the link between /d/ and /edit).` };
    }
    ids[category] = value.trim();
  }
  return { ids, problem: null };
}

/** Where the inventory sync reads `category` from; refuses an INVENTORY_SHEET_IDS it cannot use. */
export function inventorySpreadsheetId(category: InventoryCategory): string {
  const o = sheetIdOverrides();
  if (o.problem) throw new Error(o.problem);
  return o.ids[category] ?? INVENTORY_SHEETS[category].spreadsheetId;
}
