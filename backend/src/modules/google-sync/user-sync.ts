/**
 * User & IT Status synchronization for the "Purchase" tab in Google Sheets (Phase 5A).
 *
 * Spreadsheet: 123cHQDlwvSI4Gb5qlYtYy-8WMPNP8IUZbhzr-B-0vAQ
 * Tab: "Purchase" (gid: 1263283121)
 *
 * Headers:
 *   [Employee Name, User ID / Login ID, Role, Account Status, Last Password Change, Last Updated, Password Status]
 *
 * STRICT SECURITY REQUIREMENT:
 *   Never store or synchronize users' plaintext login passwords in Google Sheets.
 *   The ERP keeps ONLY a salted one-way hash (bcrypt) of each password, so the original
 *   password cannot be read back by anyone - there is no "actual password" to export.
 *   Column G used to carry a fixed "restricted / hashed" placeholder under an "actual
 *   password" header, which read as if a password were being withheld. It now states each account's real
 *   password STATE (2026-11-28, owner request): set by the user (date), temporary password
 *   pending change, open reset link, locked - and where a Super Admin issues a new one.
 */
import { google } from 'googleapis';
import { GoogleAuth } from 'google-auth-library';
import { query } from '../../db/index.js';
import { requireGoogleKeyFile } from '../../config/google.js';
import { logger } from '../../core/logger.js';
import { isSyncEnabled } from './engine.js';

export const USER_PASS_SPREADSHEET_ID = '123cHQDlwvSI4Gb5qlYtYy-8WMPNP8IUZbhzr-B-0vAQ';
export const USER_PASS_TAB_NAME = 'Purchase';

/** Header of column G. Says plainly that passwords themselves are never stored or exported. */
export const PASSWORD_STATUS_HEADER = 'Password Status (passwords are never stored or exported)';

export interface PasswordStateRow {
  must_change_password: boolean;
  password_changed_at: string | Date | null;
  locked_until: string | Date | null;
  reset_link_expires_at: string | Date | null;
}

const IST = 'Asia/Kolkata';
const fmtDate = (v: string | Date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(v)).replace(/ /g, '-');
const fmtDateTime = (v: string | Date) =>
  `${fmtDate(v)} ${new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(v))}`;

/**
 * The truthful password state of one account for column G. Never contains a password, a hash
 * or a reset token - only dates and what an administrator can do.
 */
export function passwordStatusText(u: PasswordStateRow, now: Date = new Date()): string {
  const parts: string[] = [];
  if (u.must_change_password) {
    parts.push(u.password_changed_at
      ? `Temporary password issued ${fmtDate(u.password_changed_at)} - must be changed at next sign-in`
      : 'Initial password - must be changed at first sign-in');
  } else if (u.password_changed_at) {
    parts.push(`Set by the user on ${fmtDate(u.password_changed_at)} - not retrievable (one-way hash only)`);
  } else {
    parts.push('No password change recorded - not retrievable (one-way hash only)');
  }
  if (u.reset_link_expires_at && new Date(u.reset_link_expires_at) > now) {
    parts.push(`reset link open until ${fmtDateTime(u.reset_link_expires_at)}`);
  }
  if (u.locked_until && new Date(u.locked_until) > now) {
    parts.push(`ACCOUNT LOCKED until ${fmtDateTime(u.locked_until)}`);
  }
  parts.push('a Super Admin can issue a temporary password in ERP > Administration > Password Management');
  return parts.join('; ');
}

export interface UserSyncResult {
  success: boolean;
  spreadsheetId: string;
  tab: string;
  usersExported: number;
  usersUpdatedFromSheet: number;
  errors: string[];
}

/**
 * p2-rbac (audit UM-01 / AUD-01 / SYNC-07): EXPORT ONLY.
 *
 * This used to read the tab first and copy its "Account Status" column into users.is_active,
 * so anyone who could edit the sheet could re-activate a deactivated ex-employee or suspend
 * every Super Admin, with no guard and no audit, and a "force" flag ran it with Live Sync
 * OFF. The ERP owns account status: the sheet is now only ever written, never read back,
 * the call honours the Live Sync switch with no bypass, the route needs a Super Admin and
 * audits every run (routes.ts), and values are written RAW so a name starting with "=" is
 * never evaluated as a formula.
 */
export async function syncUserAccountsWithSheet(): Promise<UserSyncResult> {
  const enabled = await isSyncEnabled();
  if (!enabled) {
    return {
      success: false,
      spreadsheetId: USER_PASS_SPREADSHEET_ID,
      tab: USER_PASS_TAB_NAME,
      usersExported: 0,
      usersUpdatedFromSheet: 0,
      errors: ['Google Live Sync is currently switched OFF in system settings.'],
    };
  }

  const errors: string[] = [];
  let usersExported = 0;
  // Always 0: the sheet never changes ERP accounts (kept in the result for API compatibility).
  const usersUpdatedFromSheet = 0;

  try {
    const keyFile = requireGoogleKeyFile('User account sync skipped.');
    const auth = new GoogleAuth({
      keyFile,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    const sheets = google.sheets({ version: 'v4', auth: auth as any });

    // Query all authoritative users from the ERP database (never the password hash).
    const usersRes = await query<{
      id: number;
      employee_name: string;
      login_id: string;
      role: string;
      account_status: string;
      last_password_change: string | null;
      last_updated: string;
      must_change_password: boolean;
      password_changed_at: string | Date | null;
      locked_until: string | Date | null;
      reset_link_expires_at: string | Date | null;
    }>(`
      SELECT u.id,
             u.employee_name,
             COALESCE(NULLIF(u.email, ''), u.employee_id) AS login_id,
             COALESCE(string_agg(r.name, ', '), 'Employee') AS role,
             CASE WHEN u.is_active THEN 'ACTIVE' ELSE 'SUSPENDED' END AS account_status,
             to_char(u.password_changed_at AT TIME ZONE 'Asia/Kolkata', 'DD-Mon-YYYY') AS last_password_change,
             to_char(u.updated_at AT TIME ZONE 'Asia/Kolkata', 'DD-Mon-YYYY HH24:MI:SS') AS last_updated,
             u.must_change_password,
             u.password_changed_at,
             u.locked_until,
             (SELECT MAX(t.expires_at) FROM password_reset_tokens t
               WHERE t.user_id = u.id AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > now()) AS reset_link_expires_at
        FROM users u
        LEFT JOIN user_roles ur ON ur.user_id = u.id
        LEFT JOIN roles r ON r.id = ur.role_id
       WHERE u.deleted_at IS NULL
       GROUP BY u.id, u.employee_name, u.email, u.employee_id, u.is_active, u.password_changed_at, u.created_at, u.updated_at,
                u.must_change_password, u.locked_until
       ORDER BY u.id ASC
    `);

    const headers = [
      'Employee Name',
      'User ID / Login ID',
      'Role',
      'Account Status',
      'Last Password Change',
      'Last Updated',
      PASSWORD_STATUS_HEADER,
    ];

    const now = new Date();
    const dataRows = usersRes.map((u) => [
      u.employee_name,
      u.login_id,
      u.role,
      u.account_status,
      u.last_password_change ?? 'Never changed',
      u.last_updated,
      // The account's password STATE only. Passwords exist solely as one-way hashes and are never exported.
      passwordStatusText(u, now),
    ]);

    // 3. Clear existing data rows (from A2 downwards, however many there were)
    try {
      await sheets.spreadsheets.values.clear({
        spreadsheetId: USER_PASS_SPREADSHEET_ID,
        range: `'${USER_PASS_TAB_NAME}'!A2:G`,
      });
    } catch (clearErr: any) {
      logger.warn(`UserSync: Note clearing range: ${clearErr.message}`);
    }

    // 4. Write header + data
    const allValues = [headers, ...dataRows];
    await sheets.spreadsheets.values.update({
      spreadsheetId: USER_PASS_SPREADSHEET_ID,
      range: `'${USER_PASS_TAB_NAME}'!A1:G${allValues.length}`,
      valueInputOption: 'RAW',
      requestBody: { values: allValues },
    });

    usersExported = dataRows.length;
    logger.info(`UserSync: Successfully synchronized ${usersExported} users to '${USER_PASS_TAB_NAME}' tab.`);

    return {
      success: true,
      spreadsheetId: USER_PASS_SPREADSHEET_ID,
      tab: USER_PASS_TAB_NAME,
      usersExported,
      usersUpdatedFromSheet,
      errors,
    };
  } catch (err: any) {
    logger.error(`UserSync: Fatal error: ${err.message}`);
    errors.push(err.message);
    return {
      success: false,
      spreadsheetId: USER_PASS_SPREADSHEET_ID,
      tab: USER_PASS_TAB_NAME,
      usersExported,
      usersUpdatedFromSheet,
      errors,
    };
  }
}
