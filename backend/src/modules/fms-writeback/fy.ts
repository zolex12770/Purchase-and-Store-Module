/**
 * Financial year guard of the Purchase FMS / Store GRN writer (migration 130, p8/writers W1): which
 * spreadsheet a document is written to, if any. Pure: the worker and the dry run call it with the
 * document as projected now and its ledger rows.
 *
 *   - a document's FY is its header's financial_year (migration 120 fills it from the document date,
 *     and refuses a date edit across 1 April), else the FY of its date;
 *   - FY = fms_writeback.config.financialYear -> the current files; FY listed in previousFiles -> that
 *     year's files (an older year's documents keep updating their own files after a rollover);
 *   - any other FY -> never written: SKIPPED, reason OTHER_FY; the rows the ERP wrote for it earlier
 *     are left as they are (nothing is cleared or marked);
 *   - a document's FY never changes, so neither does its file. The ledger records the spreadsheet each
 *     row was written to (fms_writeback_rows.spreadsheet_id); when a document with rows the ERP wrote
 *     now maps to another file (fms_writeback.config edited), it FAILS and nothing is written — writing
 *     it would duplicate its rows in the other file and leave the old ones stale;
 *   - a deleted document (no header, no FY): its rows are cleared in the file the ledger names, while
 *     that file is still one of the configured years' files.
 */
import { fyFiles, fyOfFile, fileOfFy, type FmsConfig, type SheetKind } from './config.js';
import type { Projection } from './projection.js';

export interface LedgerFile { state: string; spreadsheet_id?: string | null }

export interface OtherFyResult { reason: 'OTHER_FY'; documentFy: string | null; sheetFy: string; message: string }

export type Target =
  | { kind: 'WRITE'; spreadsheetId: string; financialYear: string | null }
  | { kind: 'SKIP'; result: OtherFyResult }
  | { kind: 'FAIL'; message: string };

const yearsText = (cfg: FmsConfig) => fyFiles(cfg).map((f) => f.financialYear).join(', ');

/** The spreadsheet `p` is written to (`kind`: the spreadsheet its tab lives in), or why it is not. */
export function targetOf(cfg: FmsConfig, kind: SheetKind, p: Projection, ledger: LedgerFile[]): Target {
  const label = p.docNo || `${p.docType} ${p.docId}`;
  const written = [...new Set(ledger.filter((l) => l.state !== 'CLEARED' && l.spreadsheet_id)
    .map((l) => String(l.spreadsheet_id).trim()))];
  const skip = (documentFy: string | null, message: string): Target =>
    ({ kind: 'SKIP', result: { reason: 'OTHER_FY', documentFy, sheetFy: cfg.financialYear, message } });

  if (p.state === 'GONE') {
    // no header any more: the ledger says where its rows are
    if (written.length === 0) {
      const f = fileOfFy(cfg, kind, cfg.financialYear)!;
      return { kind: 'WRITE', spreadsheetId: f.spreadsheetId, financialYear: null };
    }
    if (written.length > 1) {
      return { kind: 'FAIL', message: `${label} was deleted; the ERP wrote its rows into several spreadsheets (${written.join(', ')}): nothing cleared. Check the rows by hand.` };
    }
    const f = fyOfFile(cfg, kind, written[0]!);
    if (!f) {
      return skip(null, `${label} was deleted; the rows the ERP wrote for it are in spreadsheet ${written[0]}, which no financial year of `
        + `fms_writeback.config uses (${yearsText(cfg)}): left as they are.`);
    }
    return { kind: 'WRITE', spreadsheetId: f.spreadsheetId, financialYear: f.financialYear };
  }

  const fy = p.financialYear;
  const f = fileOfFy(cfg, kind, fy);
  if (!f) {
    return skip(fy, fy
      ? `${label} is a document of FY ${fy}; Purchase FMS / Store GRN are written for FY ${yearsText(cfg)} only: not written `
        + `(rows the ERP wrote for it earlier are left as they are). To write it, add FY ${fy}'s files to previousFiles in fms_writeback.config.`
      : `${label} has no financial year (no document date): not written.`);
  }
  const elsewhere = written.filter((id) => id !== f.spreadsheetId);
  if (elsewhere.length > 0) {
    return {
      kind: 'FAIL',
      message: `${label} (FY ${fy}) now maps to spreadsheet ${f.spreadsheetId} (FY ${f.financialYear} in fms_writeback.config), but the rows `
        + `the ERP wrote for it are in ${elsewhere.join(', ')}. A document's financial year never changes, so its file must not either: `
        + 'nothing was written. Correct fms_writeback.config (financialYear / previousFiles), then use "Retry failed".',
    };
  }
  return { kind: 'WRITE', spreadsheetId: f.spreadsheetId, financialYear: f.financialYear };
}
