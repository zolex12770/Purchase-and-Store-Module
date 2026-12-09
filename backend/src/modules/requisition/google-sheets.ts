/**
 * Requisition Google Sheets Synchronisation (SRS §8, §9).
 *
 * Populates and maintains parity for the authoritative "Requisition" tab
 * in Google Sheets (spreadsheet ID from config, GID 302381690).
 *
 * Headers in Google Sheet (18 columns A:R):
 *   1. Sr. no
 *   2. Requisition Date
 *   3. Requisition No
 *   4. Item code
 *   5. Item Name
 *   6. Requisition Qty
 *   7. UOM
 *   8. Main Group
 *   9. User Name
 *  10. Department
 *  11. Machine No
 *  12. Cost Centre
 *  13. HOD Name
 *  14. HOD Approval Status
 *  15. Issue Slip No
 *  16. Issue Date
 *  17. Issued Qty
 *  18. Remarks
 */
import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';
import { query } from '../../db/index.js';
import { env } from '../../config/env.js';
import { googleKeyFile } from '../../config/google.js';
import { logger } from '../../core/logger.js';
import { audit, SYSTEM_ACTOR, type AuditActor } from '../../core/audit.js';

export interface RequisitionExportResult {
  success: boolean;
  rowsWritten: number;
  durationMs: number;
  spreadsheetId: string;
  tab: string;
  error?: string;
}

/** Formats date into DD-Mon-YYYY or empty string */
function formatSheetDate(d: Date | string | null | undefined): string {
  if (!d) return '';
  const date = typeof d === 'string' ? new Date(d) : d;
  if (isNaN(date.getTime())) return String(d);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const day = String(date.getDate()).padStart(2, '0');
  const mon = months[date.getMonth()];
  const year = date.getFullYear();
  return `${day}-${mon}-${year}`;
}

/**
 * Exports all non-deleted requisition lines from the ERP database to the
 * Google Sheet "Requisition" tab in batches.
 */
export async function exportRequisitionsToSheet(actor: AuditActor = SYSTEM_ACTOR): Promise<RequisitionExportResult> {
  const startedAt = Date.now();
  const spreadsheetId = env.GOOGLE_SHEET_ID;

  if (!spreadsheetId) {
    return {
      success: false,
      rowsWritten: 0,
      durationMs: Date.now() - startedAt,
      spreadsheetId: '',
      tab: 'Requisition',
      error: 'GOOGLE_SHEET_ID is not configured in environment.',
    };
  }

  const keyPath = googleKeyFile();
  if (!keyPath) {
    return {
      success: false,
      rowsWritten: 0,
      durationMs: Date.now() - startedAt,
      spreadsheetId,
      tab: 'Requisition',
      error: 'Google service account credentials file is not configured.',
    };
  }

  try {
    const auth = new GoogleAuth({
      keyFile: keyPath,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    const sheets = google.sheets({ version: 'v4', auth });

    // Query all requisition lines in business order
    const sql = `
      SELECT 
        h.requisition_date,
        h.requisition_no,
        l.item_code,
        l.item_description,
        v.requested_qty,
        u.code AS uom_code,
        l.main_group_name,
        h.employee_name,
        h.department_name,
        m.name AS machine_name,
        cc.name AS cost_centre_name,
        h.hod_name,
        bal.hod_status,
        (SELECT i.issue_slip_no FROM requisition_issues i 
          WHERE i.requisition_id = h.id AND i.status = 'POSTED'
          ORDER BY i.created_at DESC LIMIT 1) AS last_issue_slip_no,
        (SELECT MAX(i.issue_date) FROM requisition_issues i
          WHERE i.requisition_id = h.id AND i.status = 'POSTED') AS last_issue_date,
        v.issued_qty,
        l.remarks
      FROM requisition_lines l
      JOIN requisition_headers h ON h.id = l.requisition_id
      JOIN v_requisition_line_balance v ON v.requisition_line_id = l.id
      JOIN v_requisition_header_balance bal ON bal.requisition_id = h.id
      LEFT JOIN lookups u  ON u.id  = l.uom_id
      LEFT JOIN lookups m  ON m.id  = h.machine_id
      LEFT JOIN lookups cc ON cc.id = h.cost_centre_id
      ORDER BY h.requisition_date DESC, h.requisition_no DESC, l.line_no
    `;

    const records = await query<{
      requisition_date: Date | string | null;
      requisition_no: string;
      item_code: string;
      item_description: string;
      requested_qty: number | string | null;
      uom_code: string | null;
      main_group_name: string | null;
      employee_name: string | null;
      department_name: string | null;
      machine_name: string | null;
      cost_centre_name: string | null;
      hod_name: string | null;
      hod_status: string | null;
      last_issue_slip_no: string | null;
      last_issue_date: Date | string | null;
      issued_qty: number | string | null;
      remarks: string | null;
    }>(sql);

    const sheetRows: string[][] = records.map((r, i) => [
      String(i + 1), // 1. Sr. no
      formatSheetDate(r.requisition_date), // 2. Requisition Date
      r.requisition_no || '', // 3. Requisition No
      r.item_code || '', // 4. Item code
      r.item_description || '', // 5. Item Name
      r.requested_qty != null ? String(r.requested_qty) : '', // 6. Requisition Qty
      r.uom_code || '', // 7. UOM
      r.main_group_name || '', // 8. Main Group
      r.employee_name || '', // 9. User Name
      r.department_name || '', // 10. Department
      r.machine_name || '', // 11. Machine No
      r.cost_centre_name || '', // 12. Cost Centre
      r.hod_name || '', // 13. HOD Name
      r.hod_status || '', // 14. HOD Approval Status
      r.last_issue_slip_no || '', // 15. Issue Slip No
      formatSheetDate(r.last_issue_date), // 16. Issue Date
      r.issued_qty != null ? String(r.issued_qty) : '0', // 17. Issued Qty
      r.remarks || '', // 18. Remarks
    ]);

    // Clear data rows (row 2 onwards) first to guarantee exact parity with ERP
    await sheets.spreadsheets.values.clear({
      spreadsheetId,
      range: "'Requisition'!A2:R",
    });

    // Batch write in chunks of 2000 rows if there are rows
    if (sheetRows.length > 0) {
      const chunkSize = 2000;
      for (let c = 0; c < sheetRows.length; c += chunkSize) {
        const chunk = sheetRows.slice(c, c + chunkSize);
        const startRow = c + 2; // header is row 1
        const endRow = startRow + chunk.length - 1;
        const range = `'Requisition'!A${startRow}:R${endRow}`;

        await sheets.spreadsheets.values.update({
          spreadsheetId,
          range,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: chunk },
        });
      }
    }

    const durationMs = Date.now() - startedAt;
    logger.info('Requisitions exported to Google Sheets tab successfully', {
      rowsWritten: sheetRows.length,
      durationMs,
      spreadsheetId,
    });

    await audit({
      actor,
      action: 'EXPORT',
      entity: 'requisitions',
      entityLabel: 'Google Sheet tab Requisition',
      after: { rowsWritten: sheetRows.length, durationMs },
      result: 'SUCCESS',
      message: `Exported ${sheetRows.length} requisition lines to Google Sheet "Requisition" tab in ${durationMs}ms.`,
    });

    return {
      success: true,
      rowsWritten: sheetRows.length,
      durationMs,
      spreadsheetId,
      tab: 'Requisition',
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Failed to export requisitions to Google Sheet', { error: msg, durationMs });

    await audit({
      actor,
      action: 'EXPORT',
      entity: 'requisitions',
      entityLabel: 'Google Sheet tab Requisition',
      result: 'FAILURE',
      message: `Requisition export to Google Sheets failed: ${msg.slice(0, 300)}`,
    });

    return {
      success: false,
      rowsWritten: 0,
      durationMs,
      spreadsheetId,
      tab: 'Requisition',
      error: msg,
    };
  }
}
