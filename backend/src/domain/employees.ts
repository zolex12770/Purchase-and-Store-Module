/**
 * The ONE list of employees behind every Employee / Requested By / HOD / Received By picker and
 * filter (owner, 2-Dec: "one shared source of unique employees, used by every form; no duplicates").
 *
 *   - one entry per person: a user row is listed once, and two rows whose Employee ID differs only
 *     in case or spaces are one employee (the active, most recently updated row is kept);
 *   - every entry carries the id, the name (spaces collapsed) and the Employee ID, so two people
 *     with the same name are told apart by their code instead of reading as a duplicate;
 *   - active employees first, then by name and code. Inactive employees stay in the list, flagged,
 *     because filters run over documents they raised; a form offers only the active ones (the
 *     server accepts only an active Requested By: domain/requester.ts).
 *
 * GET /lookups/employees serves the whole list and GET /lookups/users its active part.
 */
import { query } from '../db/index.js';
import { appCache, CACHE_NS } from '../core/cache.js';

export interface EmployeeOption {
  id: number;
  employeeId: string;
  employeeName: string;
  departmentId: number | null;
  departmentName: string | null;
  isHod: boolean;
  isActive: boolean;
}

interface EmployeeRow {
  id: number | string;
  employee_id: string;
  employee_name: string;
  department_id: number | string | null;
  department_name: string | null;
  is_hod: boolean;
  is_active: boolean;
}

const CACHE_KEY = 'lookups:employees';
/** Short: a user created, renamed or switched off elsewhere (sheet sync, another server path) shows within a minute. */
const CACHE_TTL_MS = 60_000;

const tidy = (s: string | null | undefined): string => String(s ?? '').replace(/\s+/g, ' ').trim();

/** One entry per Employee ID (case and spaces ignored), active first, then name and code. Rows arrive active-first. */
export function uniqueEmployees(rows: readonly EmployeeRow[]): EmployeeOption[] {
  const seen = new Set<string>();
  const out: EmployeeOption[] = [];
  for (const r of rows) {
    const code = tidy(r.employee_id);
    const key = (code || `#${r.id}`).toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: Number(r.id),
      employeeId: code,
      employeeName: tidy(r.employee_name) || code,
      departmentId: r.department_id == null ? null : Number(r.department_id),
      departmentName: r.department_name ?? null,
      isHod: Boolean(r.is_hod),
      isActive: Boolean(r.is_active),
    });
  }
  return out;
}

export async function listEmployees(): Promise<EmployeeOption[]> {
  return appCache.getOrSet(CACHE_KEY, async () => uniqueEmployees(await query<EmployeeRow>(
    `SELECT u.id, u.employee_id, u.employee_name, u.department_id, d.name AS department_name, u.is_active,
            (EXISTS (SELECT 1 FROM lookups dept
                      WHERE dept.category = 'DEPARTMENT' AND dept.deleted_at IS NULL
                        AND ((dept.extra->>'hodUserId')::bigint = u.id OR (dept.extra->>'secondaryHodUserId')::bigint = u.id))
             OR EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                         WHERE ur.user_id = u.id AND r.code = 'HOD')) AS is_hod
       FROM users u
       LEFT JOIN lookups d ON d.id = u.department_id AND d.deleted_at IS NULL
      WHERE u.deleted_at IS NULL
      ORDER BY u.is_active DESC, lower(regexp_replace(btrim(u.employee_name), '\\s+', ' ', 'g')) ASC,
               upper(btrim(u.employee_id)) ASC, u.updated_at DESC NULLS LAST, u.id DESC`,
  )), CACHE_TTL_MS, CACHE_NS.LOOKUPS); // a department's name or HOD changes with the lookups
}

/** After a user is created, edited, switched on or off: the next picker shows it at once. */
export function invalidateEmployeeCache(): void {
  appCache.delete(CACHE_KEY);
}
