/**
 * User-wise Rights & Access (package p2-rbac; directive 7.1 / 7.5; audit UM-02).
 *
 *   GET  /api/v1/admin/user-rights                  dashboard list (filters, pagination, meta totals)
 *   GET  /api/v1/admin/user-rights/export           ?format=xlsx|pdf|html, same filters as the list
 *   GET  /api/v1/admin/user-rights/:userId          one user's module-grouped permission matrix
 *   GET  /api/v1/admin/user-rights/:userId/export   ?format=xlsx|pdf|html
 *   PUT  /api/v1/admin/user-rights/:userId/overrides {grants[], denies[], reason}
 *   PUT  /api/v1/admin/user-rights/:userId/roles     {roleIds[], reason}
 *
 * Reads need user.view (exports also user.export); writes need user.edit and pass the
 * privilege guard (auth/privilege-guard.ts): never your own account, a Super Admin account only
 * by a Super Admin, never more than the actor holds, and never the last active Super Admin.
 * Every write is one transaction with one audit row holding before and after, and the target's
 * cached rights are dropped, so the change is enforced on the user's very next request.
 *
 * What is shown is what the backend authorises: the same computation as the request
 * middleware (auth/effective-permissions.ts). Exports carry no password, hash or secret: every
 * query names its columns.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { query, queryOne, withTransaction, txQuery, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateBody, validateQuery, parsedQuery, listQuerySchema,
  resolveSort, offsetOf, idParam, csvIdArray, attachmentDisposition, EXPORT_ROW_CAP, refuseTruncatedExport,
} from '../../core/http.js';
import { NotFoundError, BusinessRuleError, ValidationError } from '../../core/errors.js';
import { requirePermission, invalidateAuthState, hasPermission } from '../../auth/middleware.js';
import { audit, auditIn, actorFrom } from '../../core/audit.js';
import { PERMISSION_CODES, OMNIPOTENT_ROLES } from '../../auth/permissions.js';
import { loadPermissionBreakdowns, loadPermissionBreakdown, effectiveOf, type PermissionBreakdown } from '../../auth/effective-permissions.js';
import {
  assertNotSelf, assertWithinOwnRights, assertMayAssignRoles, assertMayChangeUsers, assertActiveSuperAdminRemains,
} from '../../auth/privilege-guard.js';
import { getTwoFactorStatusMap, twoFactorFilterSql } from '../../auth/two-factor-status.js';
import { escapeHtml } from '../../core/html.js';
import { buildGrid, usedActions, locate, type RightsGroup } from './user-rights.model.js';
import { invalidateEmployeeCache } from '../../domain/employees.js';
import { loadUserHodDepartmentsMap, syncUserHodDepartments, type DeptRef } from './hod-mapping.js';

const router = Router();

/* ── Shared: users, filters, rows ───────────────────────────────────────────── */

interface UserRow {
  id: number;
  employee_id: string;
  employee_name: string;
  email: string | null;
  designation: string;
  department_id: number | null;
  department_name: string | null;
  is_active: boolean;
  last_login_at: string | null;
  locked_until: string | null;
}

/** Explicit columns only: never password_hash or anything else secret. */
const USER_COLUMNS = `
  SELECT u.id, u.employee_id, u.employee_name, u.email, u.designation, u.department_id,
         d.name AS department_name, u.is_active, u.last_login_at, u.locked_until
    FROM users u
    LEFT JOIN lookups d ON d.id = u.department_id`;

const SORTABLE: Record<string, string> = {
  employeeName: 'lower(u.employee_name)',
  employeeId: 'u.employee_id',
  department: 'lower(d.name)',
  designation: 'lower(u.designation)',
  lastLoginAt: 'u.last_login_at',
  id: 'u.id',
};

const listSchema = listQuerySchema.extend({
  departmentId: csvIdArray,
  roleId: csvIdArray,
  status: z.enum(['active', 'inactive']).optional(),
  twoFactor: z.enum(['enabled', 'disabled']).optional(),
  overrides: z.enum(['any', 'grants', 'denies']).optional(),
});
type ListQuery = z.infer<typeof listSchema>;

async function buildFilter(q: ListQuery): Promise<SqlBuilder> {
  const b = new SqlBuilder();
  b.addRaw('u.deleted_at IS NULL');
  if (q.status) b.addRaw(`u.is_active = ${q.status === 'active' ? 'TRUE' : 'FALSE'}`);
  b.addIn('u.department_id', q.departmentId);
  if (q.roleId?.length) {
    const p = b.push(q.roleId);
    b.addRaw(`EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = ANY(${p}::bigint[]))`);
  }
  if (q.search) {
    const p = b.push(`%${q.search.toLowerCase()}%`);
    b.addRaw(`(lower(u.employee_name) LIKE ${p} OR lower(u.employee_id) LIKE ${p} OR lower(COALESCE(u.email,'')) LIKE ${p})`);
  }
  if (q.twoFactor) b.addRaw(await twoFactorFilterSql(q.twoFactor));
  if (q.overrides) {
    const effect = q.overrides === 'grants' ? " AND o.effect = 'GRANT'" : q.overrides === 'denies' ? " AND o.effect = 'DENY'" : '';
    b.addRaw(`EXISTS (SELECT 1 FROM user_permission_overrides o WHERE o.user_id = u.id${effect})`);
  }
  return b;
}

interface RightsRow {
  id: number;
  employeeId: string;
  employeeName: string;
  email: string | null;
  designation: string;
  departmentId: number | null;
  departmentName: string | null;
  hodDepartments: DeptRef[];
  isActive: boolean;
  lastLoginAt: string | null;
  lockedUntil: string | null;
  twoFactorEnabled: boolean;
  isSuperAdmin: boolean;
  roles: { id: number; code: string; name: string; isActive: boolean }[];
  grants: string[];
  denies: string[];
  inheritedCount: number;
  effectiveCount: number;
}

async function toRightsRows(users: UserRow[]): Promise<{ rows: RightsRow[]; breakdowns: Map<number, PermissionBreakdown> }> {
  const ids = users.map((u) => Number(u.id));
  const [breakdowns, twoFactor, hodMap] = await Promise.all([
    loadPermissionBreakdowns(ids),
    getTwoFactorStatusMap(ids),
    withTransaction((tx) => loadUserHodDepartmentsMap(tx, ids)),
  ]);
  const rows = users.map((u) => {
    const b = breakdowns.get(Number(u.id))!;
    return {
      id: Number(u.id),
      employeeId: u.employee_id,
      employeeName: u.employee_name,
      email: u.email,
      designation: u.designation,
      departmentId: u.department_id == null ? null : Number(u.department_id),
      departmentName: u.department_name,
      hodDepartments: hodMap.get(Number(u.id)) ?? [],
      isActive: Boolean(u.is_active),
      lastLoginAt: u.last_login_at ? new Date(u.last_login_at).toISOString() : null,
      lockedUntil: u.locked_until ? new Date(u.locked_until).toISOString() : null,
      twoFactorEnabled: twoFactor.get(Number(u.id)) ?? false,
      isSuperAdmin: b.isSuperAdmin,
      roles: b.roles,
      // A Super Admin's override rows (left from before the promotion) have no effect: not shown.
      grants: b.isSuperAdmin ? [] : [...b.grants.keys()],
      denies: b.isSuperAdmin ? [] : [...b.denies.keys()],
      inheritedCount: b.isSuperAdmin ? PERMISSION_CODES.length : b.inherited.size,
      effectiveCount: b.effective.size,
    };
  });
  return { rows, breakdowns };
}

async function permissionIdMap(): Promise<Map<string, number>> {
  const rows = await query<{ id: number; code: string }>('SELECT id, code FROM permissions');
  return new Map(rows.map((r) => [r.code, Number(r.id)]));
}

/** What the signed-in administrator may change on this account (the API re-checks on save). */
function editability(req: Request, target: { id: number; isSuperAdmin: boolean }) {
  const actor = req.user!;
  if (!hasPermission(req, 'user.edit')) {
    return { roles: false, overrides: false, reason: 'Read-only: changing rights needs the user.edit permission.' };
  }
  if (Number(actor.id) === Number(target.id)) {
    return { roles: false, overrides: false, reason: 'You cannot change your own roles or permissions.' };
  }
  if (target.isSuperAdmin && !actor.isSuperAdmin) {
    return { roles: false, overrides: false, reason: 'Only a Super Admin can change a Super Admin account.' };
  }
  if (target.isSuperAdmin) {
    return { roles: true, overrides: false, reason: 'A Super Admin holds every permission; individual grants and restrictions do not apply.' };
  }
  return { roles: true, overrides: true, reason: null };
}

/* ── GET / — the dashboard ──────────────────────────────────────────────────── */

router.get(
  '/',
  requirePermission('user.view'),
  validateQuery(listSchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<ListQuery>(res);
    const b = await buildFilter(q);
    const tfEnabled = await twoFactorFilterSql('enabled');
    const totals = await queryOne<{
      n: string; active: string; inactive: string; supers: string; with_overrides: string; tf: string;
    }>(
      `SELECT COUNT(*) AS n,
              COUNT(*) FILTER (WHERE u.is_active) AS active,
              COUNT(*) FILTER (WHERE NOT u.is_active) AS inactive,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
                                              WHERE ur.user_id = u.id AND r.code = 'SUPER_ADMIN' AND r.is_active)) AS supers,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM user_permission_overrides o WHERE o.user_id = u.id)) AS with_overrides,
              COUNT(*) FILTER (WHERE ${tfEnabled}) AS tf
         FROM users u LEFT JOIN lookups d ON d.id = u.department_id ${b.where()}`,
      b.params,
    );
    // Names read A to Z unless the screen asks for another order.
    const order = q.sortBy ? resolveSort(q, SORTABLE, 'employeeName') : 'lower(u.employee_name) ASC';
    const limit = b.push(q.pageSize);
    const offset = b.push(offsetOf(q));
    const users = await query<UserRow>(
      `${USER_COLUMNS} ${b.where()} ORDER BY ${order}, u.id LIMIT ${limit} OFFSET ${offset}`, b.params,
    );
    const { rows } = await toRightsRows(users);
    const total = Number(totals?.n ?? 0);
    sendPage(res, rows, total, q.page, q.pageSize, {
      totals: {
        totalUsers: total,
        activeUsers: Number(totals?.active ?? 0),
        inactiveUsers: Number(totals?.inactive ?? 0),
        superAdmins: Number(totals?.supers ?? 0),
        usersWithOverrides: Number(totals?.with_overrides ?? 0),
        twoFactorEnabled: Number(totals?.tf ?? 0),
        permissionsInCatalogue: PERMISSION_CODES.length,
      },
    });
  }),
);

/* ── Exports ────────────────────────────────────────────────────────────────── */

const formatSchema = z.enum(['xlsx', 'pdf', 'html']).default('xlsx');
const exportSchema = listSchema.omit({ page: true, pageSize: true }).extend({ format: formatSchema });

const fmtDateTime = (iso: string | null) => (iso
  ? new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })
  : '');
const generatedAt = () => fmtDateTime(new Date().toISOString());
const roleNames = (r: RightsRow) => r.roles.map((x) => `${x.name}${x.isActive ? '' : ' (inactive role)'}`).join(', ');

interface PermissionLine {
  group: string; module: string; action: string; code: string;
  inheritedFrom: string; override: string; reason: string; effective: string;
}

/** One row per permission the user holds or has an override on. */
function permissionLines(b: PermissionBreakdown): PermissionLine[] {
  const codes = new Set<string>([...b.effective, ...(b.isSuperAdmin ? [] : [...b.grants.keys(), ...b.denies.keys()])]);
  return PERMISSION_CODES.filter((c) => codes.has(c)).concat([...codes].filter((c) => !PERMISSION_CODES.includes(c)))
    .map((code) => {
      const where = locate(code);
      const o = b.isSuperAdmin ? undefined : b.denies.get(code) ?? b.grants.get(code);
      return {
        ...where, code,
        inheritedFrom: b.isSuperAdmin ? 'Super Admin (all permissions)' : (b.inherited.get(code) ?? []).join(', '),
        override: o ? (o.effect === 'DENY' ? 'Restricted' : 'Granted') : '',
        reason: o?.reason ?? '',
        effective: b.effective.has(code) ? 'Yes' : 'No',
      };
    });
}

/** The effective rights grouped by module: 'Indent: View, Create · Purchase Order: View'. */
function moduleWise(b: PermissionBreakdown): string {
  if (b.isSuperAdmin) return 'All permissions (Super Admin)';
  const byModule = new Map<string, string[]>();
  for (const code of PERMISSION_CODES) {
    if (!b.effective.has(code)) continue;
    const where = locate(code);
    byModule.set(where.module, [...(byModule.get(where.module) ?? []), where.action]);
  }
  return [...byModule].map(([m, actions]) => `${m}: ${actions.join(', ')}`).join(' · ') || 'None';
}

const USER_HEADERS = [
  'User ID', 'Employee ID / Username', 'Employee Name', 'Email', 'Department', 'Designation', 'Account Status',
  'Assigned Roles', 'Direct Grants', 'Restricted', 'Effective Permissions', 'Last Login', '2FA Status',
];
const userCells = (r: RightsRow) => [
  r.id, r.employeeId, r.employeeName, r.email ?? '', r.departmentName ?? '', r.designation,
  r.isActive ? 'Active' : 'Inactive', roleNames(r), r.grants.join(', '), r.denies.join(', '),
  r.isSuperAdmin ? `All (${r.effectiveCount}, Super Admin)` : r.effectiveCount, fmtDateTime(r.lastLoginAt),
  r.twoFactorEnabled ? 'Enabled' : 'Disabled',
];
const PERM_HEADERS = ['Group', 'Module', 'Action', 'Permission Code', 'Inherited From Role(s)', 'Override', 'Override Reason', 'Effective'];

async function workbook(rows: RightsRow[], breakdowns: Map<number, PermissionBreakdown>, title: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'ZOLEX Purchase-to-Store ERP';
  wb.created = new Date();
  const users = wb.addWorksheet('Users');
  users.addRow([title]).font = { bold: true, size: 13 };
  users.addRow([`Generated ${generatedAt()} (IST). Passwords, hashes and secrets are never exported.`]);
  users.addRow([]);
  const head = users.addRow(USER_HEADERS);
  head.font = { bold: true };
  head.getCell(USER_HEADERS.length + 1).value = 'Effective (module-wise)';
  for (const r of rows) users.addRow([...userCells(r), moduleWise(breakdowns.get(r.id)!)]);
  users.columns.forEach((c, i) => { c.width = [8, 16, 26, 26, 18, 18, 12, 30, 30, 30, 14, 20, 10, 80][i] ?? 16; });

  const perms = wb.addWorksheet('Permissions');
  perms.addRow(['Employee ID / Username', 'Employee Name', ...PERM_HEADERS]).font = { bold: true };
  for (const r of rows) {
    for (const l of permissionLines(breakdowns.get(r.id)!)) {
      perms.addRow([r.employeeId, r.employeeName, l.group, l.module, l.action, l.code, l.inheritedFrom, l.override, l.reason, l.effective]);
    }
  }
  perms.columns.forEach((c, i) => { c.width = [16, 26, 12, 24, 12, 22, 30, 12, 36, 10][i] ?? 16; });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const PAGE_STYLE = `
  @page { size: A4 landscape; margin: 10mm; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 10px; color: #111; margin: 0; }
  h1 { font-size: 16px; margin: 0 0 2px; } h2 { font-size: 13px; margin: 14px 0 4px; }
  .meta { color: #555; margin-bottom: 8px; }
  table { border-collapse: collapse; width: 100%; page-break-inside: auto; }
  th, td { border: 1px solid #bbb; padding: 3px 5px; text-align: left; vertical-align: top; }
  th { background: #eef1f5; } tr { page-break-inside: avoid; }
  .yes { color: #0a6b2d; font-weight: bold; } .no { color: #999; } .deny { color: #b42318; font-weight: bold; } .grant { color: #1d4ed8; font-weight: bold; }`;

function htmlDocument(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" />
<title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head>
<body><h1>${escapeHtml(title)}</h1>
<div class="meta">Zeeta Electrical Engineering — Zolex Smart ERP (Purchase &amp; Store). Generated ${escapeHtml(generatedAt())} IST.
Passwords, hashes and secrets are never exported.</div>${body}</body></html>`;
}

function usersTable(rows: RightsRow[]): string {
  const head = USER_HEADERS.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${userCells(r).map((c) => `<td>${escapeHtml(c as string | number)}</td>`).join('')}</tr>`).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${USER_HEADERS.length}">No users match.</td></tr>`}</tbody></table>`;
}

/** One row per user: their effective rights by module, direct grants and restrictions. */
function moduleWiseTable(rows: RightsRow[], breakdowns: Map<number, PermissionBreakdown>): string {
  const body = rows.map((r) => `<tr><td>${escapeHtml(r.employeeId)}</td><td>${escapeHtml(r.employeeName)}</td>
<td>${escapeHtml(moduleWise(breakdowns.get(r.id)!))}</td><td class="grant">${escapeHtml(r.grants.join(', '))}</td>
<td class="deny">${escapeHtml(r.denies.join(', '))}</td></tr>`).join('');
  return `<table><thead><tr><th>Employee ID / Username</th><th>Employee Name</th><th>Effective permissions (module-wise)</th>
<th>Direct grants</th><th>Restricted</th></tr></thead><tbody>${body}</tbody></table>`;
}

function permissionsTable(b: PermissionBreakdown): string {
  const lines = permissionLines(b);
  const head = PERM_HEADERS.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
  const body = lines.map((l) => `<tr><td>${escapeHtml(l.group)}</td><td>${escapeHtml(l.module)}</td><td>${escapeHtml(l.action)}</td>
<td>${escapeHtml(l.code)}</td><td>${escapeHtml(l.inheritedFrom)}</td>
<td class="${l.override === 'Restricted' ? 'deny' : l.override === 'Granted' ? 'grant' : ''}">${escapeHtml(l.override)}</td>
<td>${escapeHtml(l.reason)}</td><td class="${l.effective === 'Yes' ? 'yes' : 'no'}">${escapeHtml(l.effective)}</td></tr>`).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${PERM_HEADERS.length}">This user holds no permissions.</td></tr>`}</tbody></table>`;
}

async function sendExport(
  req: Request, res: import('express').Response, format: 'xlsx' | 'pdf' | 'html',
  rows: RightsRow[], breakdowns: Map<number, PermissionBreakdown>, opts: { title: string; fileName: string; single: boolean },
): Promise<void> {
  if (format === 'xlsx') {
    const buf = await workbook(rows, breakdowns, opts.title);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(opts.fileName, 'xlsx'));
    res.send(buf);
  } else {
    const body = opts.single
      ? `${usersTable(rows)}<h2>Module-wise permissions (role-inherited, direct grants, restrictions, effective)</h2>${permissionsTable(breakdowns.get(rows[0]!.id)!)}`
      : `${usersTable(rows)}<h2>Module-wise effective permissions</h2>${moduleWiseTable(rows, breakdowns)}`;
    const html = htmlDocument(opts.title, body);
    if (format === 'html') {
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    } else {
      const { generatePdfBufferFromHtml } = await import('../job-work/documents.js');
      const pdf = await generatePdfBufferFromHtml(html);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', attachmentDisposition(opts.fileName, 'pdf'));
      res.send(pdf);
    }
  }
  void audit({
    actor: actorFrom(req), action: 'EXPORT', entity: 'user_rights',
    entityId: opts.single ? rows[0]!.id : null,
    entityLabel: opts.title,
    message: `User rights exported as ${format.toUpperCase()} (${rows.length} user${rows.length === 1 ? '' : 's'})`,
  });
}

router.get(
  '/export',
  requirePermission('user.view', 'user.export'),
  validateQuery(exportSchema),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof exportSchema>>(res);
    const b = await buildFilter({ ...q, page: 1, pageSize: 1 });
    // Names read A to Z unless the screen asks for another order.
    const order = q.sortBy ? resolveSort(q, SORTABLE, 'employeeName') : 'lower(u.employee_name) ASC';
    const users = await query<UserRow>(`${USER_COLUMNS} ${b.where()} ORDER BY ${order}, u.id LIMIT ${EXPORT_ROW_CAP + 1}`, b.params);
    refuseTruncatedExport(users.length);
    const { rows, breakdowns } = await toRightsRows(users);
    const stamp = new Date().toISOString().slice(0, 10);
    await sendExport(req, res, q.format, rows, breakdowns, {
      title: 'User-wise Rights & Access', fileName: `user-rights-${stamp}`, single: false,
    });
  }),
);

/* ── GET /roles — roles for the Assign Roles dialog and the Role filter ─────── */

router.get(
  '/roles',
  requirePermission('user.view'),
  asyncHandler(async (req, res) => {
    const roles = await query<{ id: number; code: string; name: string; description: string; is_active: boolean; is_system: boolean }>(
      'SELECT id, code, name, description, is_active, is_system FROM roles ORDER BY is_system DESC, name',
    );
    const perms = await query<{ role_id: number; code: string }>(
      'SELECT rp.role_id, p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id ORDER BY p.code',
    );
    const byRole = new Map<number, string[]>();
    for (const p of perms) byRole.set(Number(p.role_id), [...(byRole.get(Number(p.role_id)) ?? []), p.code]);
    const actor = req.user!;
    sendOk(res, roles.map((r) => {
      const codes = OMNIPOTENT_ROLES.has(r.code) ? [...PERMISSION_CODES] : (byRole.get(Number(r.id)) ?? []);
      // The privilege guard's rule, for the dialog only: the API re-checks on save.
      const assignable = actor.isSuperAdmin || (!OMNIPOTENT_ROLES.has(r.code) && codes.every((c) => actor.permissions.has(c)));
      return {
        id: Number(r.id), code: r.code, name: r.name, description: r.description,
        isActive: Boolean(r.is_active), isSystem: Boolean(r.is_system),
        permissionCount: codes.length, assignable,
      };
    }));
  }),
);

/* ── GET /:userId — one user's matrix ───────────────────────────────────────── */

async function loadUser(userId: number): Promise<UserRow> {
  const user = await queryOne<UserRow>(`${USER_COLUMNS} WHERE u.id = $1 AND u.deleted_at IS NULL`, [userId]);
  if (!user) throw NotFoundError('User');
  return user;
}

async function detailOf(req: Request, userId: number) {
  const user = await loadUser(userId);
  const { rows, breakdowns } = await toRightsRows([user]);
  const row = rows[0]!;
  const b = breakdowns.get(row.id)!;
  const grid: RightsGroup[] = buildGrid(b, await permissionIdMap());
  const actor = req.user!;
  const overrides = b.isSuperAdmin ? [] : [...b.grants.values(), ...b.denies.values()]
    .sort((x, y) => x.code.localeCompare(y.code))
    .map((o) => ({ ...o, ...locate(o.code) }));
  return {
    user: row,
    actions: usedActions(),
    groups: grid,
    overrides,
    summary: {
      inherited: row.inheritedCount,
      granted: row.grants.length,
      restricted: row.denies.length,
      effective: row.effectiveCount,
      catalogue: PERMISSION_CODES.length,
    },
    editable: editability(req, row),
    // Which permissions this administrator may grant (the privilege guard's rule, for the UI only).
    grantable: actor.isSuperAdmin ? 'ALL' : PERMISSION_CODES.filter((c) => actor.permissions.has(c)),
  };
}

router.get(
  '/:userId',
  requirePermission('user.view'),
  asyncHandler(async (req, res) => {
    sendOk(res, await detailOf(req, idParam(req, 'userId')));
  }),
);

router.get(
  '/:userId/export',
  requirePermission('user.view', 'user.export'),
  validateQuery(z.object({ format: formatSchema })),
  asyncHandler(async (req, res) => {
    const { format } = parsedQuery<{ format: 'xlsx' | 'pdf' | 'html' }>(res);
    const user = await loadUser(idParam(req, 'userId'));
    const { rows, breakdowns } = await toRightsRows([user]);
    await sendExport(req, res, format, rows, breakdowns, {
      title: `User Rights — ${user.employee_id} ${user.employee_name}`,
      fileName: `user-rights-${user.employee_id}`, single: true,
    });
  }),
);

/* ── PUT /:userId/overrides — direct grants and restrictions ────────────────── */

const reasonSchema = z.string().trim().max(500).optional().default('');
const codeList = z.array(z.string().trim().min(1).max(80)).max(PERMISSION_CODES.length).default([]);

const overridesSchema = z.object({ grants: codeList, denies: codeList, reason: reasonSchema });

router.put(
  '/:userId/overrides',
  requirePermission('user.edit'),
  validateBody(overridesSchema),
  asyncHandler(async (req, res) => {
    const userId = idParam(req, 'userId');
    const body = req.body as z.infer<typeof overridesSchema>;
    const grants = new Set(body.grants);
    const denies = new Set(body.denies);

    const unknown = [...grants, ...denies].filter((c) => !PERMISSION_CODES.includes(c));
    if (unknown.length) {
      throw ValidationError(`Unknown permission code(s): ${[...new Set(unknown)].join(', ')}.`, [{ field: 'grants', message: 'Unknown permission.' }]);
    }
    const both = [...grants].filter((c) => denies.has(c));
    if (both.length) {
      throw ValidationError(`A permission cannot be both granted and restricted: ${both.join(', ')}.`, [{ field: 'denies', message: 'Granted and restricted at once.' }]);
    }
    assertNotSelf(req, userId, 'permissions');

    const changed = await withTransaction(async (tx) => {
      const target = await txQueryOne<{ id: number; employee_id: string; employee_name: string }>(
        tx, 'SELECT id, employee_id, employee_name FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [userId],
      );
      if (!target) throw NotFoundError('User');
      // A Super Admin account is changed only by a Super Admin (403) …
      await assertMayChangeUsers(tx, req, [userId]);
      const before = await loadPermissionBreakdown(userId, tx);
      // … and holds every permission anyway, so it cannot be granted or restricted individually.
      if (before.isSuperAdmin) {
        throw BusinessRuleError('A Super Admin holds every permission and cannot be granted or restricted individually. Remove the Super Admin role first.');
      }

      // Rights the target GAINS through this save must be the actor's own (privilege guard).
      // An override on a code no longer in the catalogue is left as it is (the screen cannot show it).
      const inCatalogue = (c: string) => PERMISSION_CODES.includes(c);
      const newlyGranted = [...grants].filter((c) => !before.grants.has(c));
      const lifted = [...before.denies.keys()].filter((c) => inCatalogue(c) && !denies.has(c));
      assertWithinOwnRights(req, [...newlyGranted, ...lifted], 'grant (or lift a restriction on)');

      const ids = new Map((await txQuery<{ id: number; code: string }>(
        tx, 'SELECT id, code FROM permissions WHERE code = ANY($1::text[])', [[...grants, ...denies, ...before.grants.keys(), ...before.denies.keys()]],
      )).map((p) => [p.code, Number(p.id)]));
      const missing = [...grants, ...denies].filter((c) => !ids.has(c));
      if (missing.length) throw ValidationError(`Permission(s) not provisioned in this database yet: ${missing.join(', ')}.`);

      const stateOf = (b: { grants: Set<string> | Map<string, unknown>; denies: Set<string> | Map<string, unknown> }, c: string) =>
        b.denies.has(c) ? 'DENY' : b.grants.has(c) ? 'GRANT' : 'INHERIT';
      const codes = new Set([...grants, ...denies, ...[...before.grants.keys(), ...before.denies.keys()].filter(inCatalogue)]);
      const changes = [...codes].sort()
        .map((code) => ({ code, from: stateOf(before, code), to: stateOf({ grants, denies }, code) }))
        .filter((c) => c.from !== c.to);
      if (changes.length === 0) return null;

      for (const c of changes) {
        if (c.to === 'INHERIT') {
          await tx.query('DELETE FROM user_permission_overrides WHERE user_id = $1 AND permission_id = $2', [userId, ids.get(c.code)]);
        } else {
          await tx.query(
            `INSERT INTO user_permission_overrides (user_id, permission_id, effect, reason, created_by)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (user_id, permission_id)
             DO UPDATE SET effect = EXCLUDED.effect, reason = EXCLUDED.reason,
                           created_by = EXCLUDED.created_by, created_at = now()`,
            [userId, ids.get(c.code), c.to, body.reason, req.user!.id],
          );
        }
      }
      const after = await loadPermissionBreakdown(userId, tx);
      const beforeEff = effectiveOf(before);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'PERMISSION_CHANGE', entity: 'user', entityId: userId,
        entityLabel: `${target.employee_id} — ${target.employee_name}`,
        before: { grants: [...before.grants.keys()], denies: [...before.denies.keys()], effective: [...beforeEff].sort() },
        after: {
          grants: [...after.grants.keys()], denies: [...after.denies.keys()], effective: [...after.effective].sort(),
          changes, reason: body.reason,
        },
        message: `Permission overrides changed (${changes.length}): ${body.reason}`,
      });
      return changes;
    });
    // Enforced on the user's very next request, not after the cache window.
    if (changed) invalidateAuthState(userId);
    sendOk(res, { changed: Boolean(changed), changes: changed ?? [], detail: await detailOf(req, userId) });
  }),
);

/* ── PUT /:userId/roles — assign roles ──────────────────────────────────────── */

const rolesSchema = z.object({
  roleIds: z.array(z.coerce.number().int().positive()).min(1, 'Assign at least one role.').max(50),
  reason: reasonSchema,
});

router.put(
  '/:userId/roles',
  requirePermission('user.edit'),
  validateBody(rolesSchema),
  asyncHandler(async (req, res) => {
    const userId = idParam(req, 'userId');
    const body = req.body as z.infer<typeof rolesSchema>;
    const wanted = [...new Set(body.roleIds.map(Number))];
    assertNotSelf(req, userId, 'roles');

    const changed = await withTransaction(async (tx) => {
      const target = await txQueryOne<{ id: number; employee_id: string; employee_name: string; is_active: boolean }>(
        tx, 'SELECT id, employee_id, employee_name, is_active FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [userId],
      );
      if (!target) throw NotFoundError('User');
      await assertMayChangeUsers(tx, req, [userId]);

      const roles = await txQuery<{ id: number; code: string; name: string }>(
        tx, 'SELECT id, code, name FROM roles WHERE id = ANY($1::bigint[])', [wanted],
      );
      if (roles.length !== wanted.length) {
        throw ValidationError('One or more selected roles do not exist.', [{ field: 'roleIds', message: 'Invalid role.' }]);
      }
      const current = await txQuery<{ id: number; code: string; name: string }>(
        tx, 'SELECT r.id, r.code, r.name FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1', [userId],
      );
      const currentIds = current.map((r) => Number(r.id));
      const added = wanted.filter((r) => !currentIds.includes(r));
      const removed = currentIds.filter((r) => !wanted.includes(r));
      if (added.length === 0 && removed.length === 0) return null;

      await assertMayAssignRoles(tx, req, added);
      const wasSuper = current.some((r) => OMNIPOTENT_ROLES.has(r.code));
      const staysSuper = roles.some((r) => OMNIPOTENT_ROLES.has(r.code));
      if (wasSuper && !staysSuper) await assertActiveSuperAdminRemains(tx, [userId]);

      if (removed.length) await tx.query('DELETE FROM user_roles WHERE user_id = $1 AND role_id = ANY($2::bigint[])', [userId, removed]);
      for (const roleId of added) {
        await tx.query('INSERT INTO user_roles (user_id, role_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [userId, roleId, req.user!.id]);
      }
      await auditIn(tx, {
        actor: actorFrom(req), action: 'ROLE_ASSIGN', entity: 'user', entityId: userId,
        entityLabel: `${target.employee_id} — ${target.employee_name}`,
        before: { roles: current.map((r) => r.code).sort() },
        after: {
          roles: roles.map((r) => r.code).sort(),
          added: roles.filter((r) => added.includes(Number(r.id))).map((r) => r.code),
          removed: current.filter((r) => removed.includes(Number(r.id))).map((r) => r.code),
          reason: body.reason,
        },
        message: `Roles changed: ${body.reason}`,
      });
      return { added, removed };
    });
    if (changed) invalidateAuthState(userId);
    sendOk(res, { changed: Boolean(changed), detail: await detailOf(req, userId) });
  }),
);

/* ── PUT /:userId/department — assign primary department and HOD departments ── */

const deptSchema = z.object({
  departmentId: z.coerce.number().int().positive().nullable().default(null),
  hodDepartmentIds: z.array(z.coerce.number().int().positive()).max(100).default([]),
  reason: reasonSchema,
});

router.put(
  '/:userId/department',
  requirePermission('user.edit'),
  validateBody(deptSchema),
  asyncHandler(async (req, res) => {
    const userId = idParam(req, 'userId');
    const body = req.body as z.infer<typeof deptSchema>;
    await withTransaction(async (tx) => {
      const target = await txQueryOne<{ id: number; employee_id: string; employee_name: string; department_id: number | null }>(
        tx, 'SELECT id, employee_id, employee_name, department_id FROM users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [userId],
      );
      if (!target) throw NotFoundError('User');
      await assertMayChangeUsers(tx, req, [userId]);

      if (body.departmentId != null) {
        const d = await txQueryOne(tx, `SELECT id FROM lookups WHERE id = $1 AND category = 'DEPARTMENT' AND deleted_at IS NULL`, [body.departmentId]);
        if (!d) throw ValidationError('Selected department does not exist.', [{ field: 'departmentId', message: 'Not found.' }]);
      }
      await tx.query(
        'UPDATE users SET department_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1',
        [userId, body.departmentId, req.user!.id],
      );
      const hodRes = await syncUserHodDepartments(tx, userId, target.employee_name, body.hodDepartmentIds, req.user!.id);
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'user_department', entityId: userId,
        entityLabel: `${target.employee_id} — ${target.employee_name}`,
        before: { departmentId: target.department_id, hodDepartments: hodRes.before },
        after: { departmentId: body.departmentId, hodDepartments: hodRes.after, reason: body.reason },
        message: `Department / HOD mapping updated: ${body.reason}`,
      });
    });
    invalidateAuthState(userId);
    invalidateEmployeeCache();
    sendOk(res, { detail: await detailOf(req, userId) });
  }),
);

export default router;
