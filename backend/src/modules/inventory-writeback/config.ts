/**
 * Whether ERP stock movements may be written to the inventory workbooks now, and to which spreadsheets
 * (migration 080).
 *
 * Switches (app_settings, changed by a system administrator in Settings, audited there):
 *   - inventory_sheet_writeback.enabled      the production switch, OFF until the owner confirms;
 *   - inventory_sheet_writeback.categories   one switch per workbook, all OFF by default;
 *   - google_sync.enabled                    Live Sync, as every other Google writer;
 *   - inventory_sheet_writeback.store_grn_covers (migration 112) ERP GRN receipts of the General / RM workbooks
 *     reach their GRN mirror tabs through the Store GRN writer: they wait as COVERED_BY_STORE_GRN (not a
 *     decision) until the sync finds the GRN number there. Switched on with fms_writeback.enabled.
 *   - inventory_sheet_writeback.financial_year (migration 130, '2026-27') the FY the workbooks hold: a movement
 *     dated in another FY is never written (NEEDS_DECISION / OTHER_FY, routing.ts). A value that is not a FY
 *     (YYYY-YY) stops all writing until it is corrected (writeGate).
 * Targets (the allowlist): the five workbooks of inventory/sheet-model.ts, and only those.
 *   - INVENTORY_SHEET_IDS names copies (a bench, the test run): only the workbooks it names are written,
 *     and it may never name a live workbook, the business sheet, the replica or the Inventory Database;
 *   - otherwise the live workbooks, but ONLY in production (NODE_ENV=production): a development or
 *     test process without INVENTORY_SHEET_IDS writes nothing.
 */
import { env } from '../../config/env.js';
import { googleKeyFileProblem } from '../../config/google.js';
import { query } from '../../db/index.js';
import { INVENTORY_CATEGORIES, type InventoryCategory } from '../../domain/inventory.js';
import { isFinancialYearLabel } from '../../domain/financial-year.js';
import { INVENTORY_SHEETS } from '../inventory/sheet-model.js';
import { sheetIdOverrides } from '../inventory/sheet-targets.js';
import { forbiddenTarget } from '../inventory-db/config.js';
import { hasTestClient } from './client.js';

export const ENABLED_KEY = 'inventory_sheet_writeback.enabled';
export const CATEGORIES_KEY = 'inventory_sheet_writeback.categories';
/** Migration 112: ERP GRNs reach the General/RM GRN mirrors through the Store GRN writer (switched on with it). */
export const STORE_GRN_COVERS_KEY = 'inventory_sheet_writeback.store_grn_covers';
/** Migration 130: the FY the inventory workbooks hold; movements dated in another FY are never written. */
export const FINANCIAL_YEAR_KEY = 'inventory_sheet_writeback.financial_year';
export const DEFAULT_INVENTORY_FINANCIAL_YEAR = '2026-27';

export interface WritebackSwitches {
  enabled: boolean;
  liveSync: boolean;
  categories: Record<InventoryCategory, boolean>;
  /** ERP GRN receipts of the General/RM workbooks wait as COVERED_BY_STORE_GRN instead of NEEDS_DECISION. */
  storeGrnCovers: boolean;
  /** The FY the workbooks hold (YYYY-YY); null when the stored value is not a FY (financialYearProblem says why). */
  financialYear: string | null;
  financialYearProblem: string | null;
}

/** The stored FY setting as a FY label, or why it is not one (absent = the default, 2026-27). */
export function parseFinancialYearSetting(stored: unknown): { financialYear: string | null; problem: string | null } {
  if (stored === undefined || stored === null) return { financialYear: DEFAULT_INVENTORY_FINANCIAL_YEAR, problem: null };
  const v = typeof stored === 'string' ? stored.trim() : '';
  if (isFinancialYearLabel(v)) return { financialYear: v, problem: null };
  return {
    financialYear: null,
    problem: `${FINANCIAL_YEAR_KEY} is ${JSON.stringify(stored)}, not a financial year (YYYY-YY, e.g. 2026-27): nothing is written until it is corrected.`,
  };
}

const on = (v: unknown) => v === true || v === 'true';

export async function readSwitches(): Promise<WritebackSwitches> {
  const rows = await query<{ key: string; value: unknown }>(
    'SELECT key, value FROM app_settings WHERE key = ANY($1::text[])',
    [[ENABLED_KEY, CATEGORIES_KEY, STORE_GRN_COVERS_KEY, FINANCIAL_YEAR_KEY, 'google_sync.enabled']],
  );
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  const cats = (get(CATEGORIES_KEY) ?? {}) as Record<string, unknown>;
  const categories = Object.fromEntries(
    INVENTORY_CATEGORIES.map((c) => [c, typeof cats === 'object' && cats !== null && on(cats[c])]),
  ) as Record<InventoryCategory, boolean>;
  const fy = parseFinancialYearSetting(get(FINANCIAL_YEAR_KEY));
  return {
    enabled: on(get(ENABLED_KEY)), liveSync: on(get('google_sync.enabled')), categories, storeGrnCovers: on(get(STORE_GRN_COVERS_KEY)),
    financialYear: fy.financialYear, financialYearProblem: fy.problem,
  };
}

export interface WriteTargets {
  /** The spreadsheet written for each workbook that has one. */
  ids: Partial<Record<InventoryCategory, string>>;
  source: 'INVENTORY_SHEET_IDS' | 'PRODUCTION' | null;
  /** Why nothing can be written (no target, no Google key). */
  reason: string | null;
}

export function writeTargets(): WriteTargets {
  const o = sheetIdOverrides();
  if (o.problem) return { ids: {}, source: null, reason: o.problem };
  if (!hasTestClient()) {
    const keyProblem = googleKeyFileProblem();
    if (keyProblem) return { ids: {}, source: null, reason: keyProblem };
  }
  if (Object.keys(o.ids).length > 0) {
    const extra = [env.GOOGLE_INV_DB_SPREADSHEET_ID ?? ''].filter(Boolean);
    for (const [category, id] of Object.entries(o.ids)) {
      const forbidden = forbiddenTarget(id, extra);
      if (forbidden) {
        return {
          ids: {}, source: null,
          reason: `INVENTORY_SHEET_IDS.${category} names ${forbidden}; copies only. Nothing is written.`,
        };
      }
    }
    return { ids: o.ids, source: 'INVENTORY_SHEET_IDS', reason: null };
  }
  if (env.NODE_ENV === 'production') {
    return {
      ids: Object.fromEntries(INVENTORY_CATEGORIES.map((c) => [c, INVENTORY_SHEETS[c].spreadsheetId])) as Record<InventoryCategory, string>,
      source: 'PRODUCTION', reason: null,
    };
  }
  return {
    ids: {}, source: null,
    reason: 'This server is not production and INVENTORY_SHEET_IDS names no copies: nothing is written.',
  };
}

/** The workbook a spreadsheet id is the write target of (the allowlist check). */
export function categoryOfTarget(spreadsheetId: string, targets: WriteTargets = writeTargets()): InventoryCategory | null {
  const hit = Object.entries(targets.ids).find(([, id]) => id === spreadsheetId);
  return hit ? (hit[0] as InventoryCategory) : null;
}

/** Why nothing is written now (the switches, Live Sync, the targets), or null when writing may run. */
export async function writeGate(): Promise<string | null> {
  const s = await readSwitches();
  if (!s.enabled) return 'Inventory sheet write-back is OFF (inventory_sheet_writeback.enabled). Movements are recorded and listed; nothing is written until the owner switches it on.';
  if (!s.liveSync) return 'Live Sync is OFF (google_sync.enabled): nothing is written until it is switched on.';
  if (s.financialYearProblem) return s.financialYearProblem;
  const t = writeTargets();
  if (t.reason) return t.reason;
  if (!INVENTORY_CATEGORIES.some((c) => s.categories[c] && t.ids[c])) return 'No workbook is switched on for write-back (inventory_sheet_writeback.categories).';
  return null;
}
