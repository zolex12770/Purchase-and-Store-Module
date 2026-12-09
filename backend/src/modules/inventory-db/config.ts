/**
 * Where the Inventory Database spreadsheet is, and whether this server may write it.
 *
 * OFF unless GOOGLE_INV_DB_SPREADSHEET_ID and GOOGLE_INV_DB_SYNC_ENABLED=true are both set
 * (backend/.env), and a key file is on disk. The key is GOOGLE_INV_DB_KEY_FILE when named —
 * an isolated bench names only that one, so no other module of the process (each reads
 * GOOGLE_SERVICE_ACCOUNT_KEY_FILE, config/google.ts) can reach Google — else the shared
 * GOOGLE_SERVICE_ACCOUNT_KEY_FILE.
 *
 * A spreadsheet another sync reads or writes is never a valid target: the five inventory
 * workbooks, the business sheet, the replica, the user register, the Job Work sheets and
 * the workbooks those import from. Writing there would overwrite the store's own records.
 */
import fs from 'node:fs';
import { env } from '../../config/env.js';
import { INVENTORY_SHEETS } from '../inventory/sheet-model.js';

export interface InvDbConfig {
  configured: boolean;
  enabled: boolean;
  spreadsheetId: string;
  keyFile: string | null;
  keySource: 'GOOGLE_INV_DB_KEY_FILE' | 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE' | null;
  intervalMinutes: number;
  reason?: string;
}

/** Spreadsheets this exporter must never write (ids of every other Google source/target). */
export const FORBIDDEN_TARGETS: ReadonlyMap<string, string> = new Map<string, string>([
  ...Object.values(INVENTORY_SHEETS).map((c) => [c.spreadsheetId, `the ${c.category} inventory workbook`] as [string, string]),
  ['1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I', 'the business sheet (Purchase Indent, PO, GRN …)'],
  ['1v-r7cdHsnWBPJhe7RgaNYgnl5T7kPhvAIIf58-q770g', 'the Purchase Module Database replica'],
  ['123cHQDlwvSI4Gb5qlYtYy-8WMPNP8IUZbhzr-B-0vAQ', 'the user register'],
  ['1si27xq8K4A1nVUGE0irIwKI8Wg9r32PP7d9-zbOkGP8', 'a Job Work sheet'],
  ['1K8XIsMOGR1Ocnq_6rEIX1FxpQ8BTsADm0YI3GNthUM4', 'a Job Work sheet'],
  ['1ePshWPNAhZ3uvVEQUr2L49KOs-ru8huAMcqgvp7MkOs', 'a Job Work sheet'],
  ['1LVJFBFlFLoJl4s0TOvrr5hPX522ZImiAGOAGAP2OiHw', 'a Job Work sheet'],
  ['1MB20EyHJ9D7_EZsiFnXRnt-VYZSgqCzfkR7QfVU2YgY', 'the purchase master the RM workbook imports from'],
  ['1u57_H4dpyuTF5MVCRRBR293K0SxBNb2eMmODQQnf9ww', 'a workbook the FG workbook imports from'],
  ['1YNHa-OmyA-9FanoKvZEewBKdMbh1xY6NztrdnkidyTU', 'a workbook the FG/WIP workbooks import from'],
  ['1wRm-irs9ZJvDkShfWM0c2UmVRm0NIbsuTN0ck22zbaU', 'the replica bench test spreadsheet'],
]);

/** Why `id` may not be written, or null. `extra` = ids configured elsewhere at run time. */
export function forbiddenTarget(id: string, extra: string[] = []): string | null {
  const known = FORBIDDEN_TARGETS.get(id);
  if (known) return known;
  const others: [string, string][] = [
    [env.GOOGLE_SHEET_ID, 'the business sheet (GOOGLE_SHEET_ID)'],
    [env.GOOGLE_DB_SPREADSHEET_ID, 'the replica (GOOGLE_SHEETS_DATABASE_SPREADSHEET_ID)'],
    ...extra.map((e) => [e, 'a spreadsheet another sync is configured to use'] as [string, string]),
  ];
  for (const [other, what] of others) if (other && other.trim() === id) return what;
  return null;
}

const ID = /^[A-Za-z0-9_-]{20,100}$/;

export function invDbConfig(): InvDbConfig {
  const spreadsheetId = (env.GOOGLE_INV_DB_SPREADSHEET_ID ?? '').trim();
  const enabled = env.GOOGLE_INV_DB_SYNC_ENABLED === 'true';
  const ownKey = (env.GOOGLE_INV_DB_KEY_FILE ?? '').trim();
  const sharedKey = (env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE ?? '').trim();
  const keyFile = ownKey || sharedKey || null;
  const keySource = ownKey ? 'GOOGLE_INV_DB_KEY_FILE' : sharedKey ? 'GOOGLE_SERVICE_ACCOUNT_KEY_FILE' : null;
  const base = { enabled, spreadsheetId, keyFile, keySource, intervalMinutes: env.GOOGLE_INV_DB_INTERVAL_MINUTES } as const;
  if (!spreadsheetId) {
    return { ...base, configured: false, reason: 'GOOGLE_INV_DB_SPREADSHEET_ID is not set: the Inventory Database spreadsheet is not written.' };
  }
  if (!ID.test(spreadsheetId)) {
    return { ...base, configured: false, reason: 'GOOGLE_INV_DB_SPREADSHEET_ID is not a spreadsheet id (the part of the link between /d/ and /edit).' };
  }
  const forbidden = forbiddenTarget(spreadsheetId);
  if (forbidden) {
    return { ...base, configured: false, reason: `GOOGLE_INV_DB_SPREADSHEET_ID names ${forbidden}; the Inventory Database must be its own spreadsheet. Nothing is written.` };
  }
  if (!keyFile) {
    return { ...base, configured: false, reason: 'No Google key: set GOOGLE_INV_DB_KEY_FILE or GOOGLE_SERVICE_ACCOUNT_KEY_FILE.' };
  }
  if (!fs.existsSync(keyFile)) {
    return { ...base, configured: false, reason: `The Google key file named by ${keySource} does not exist on this server.` };
  }
  return { ...base, configured: true };
}
