/**
 * User-wise Rights & Access: how the permission catalogue is laid out for one user
 * (package p2-rbac).
 *
 * The screen groups modules the way the owner works — PURCHASE, STORE, JOB WORK, ADMIN — and
 * shows, per module, ONLY the actions that have a real permission code in auth/permissions.ts
 * (no Verify/Receive/Close column appears, because no such code exists). A module the groups do
 * not name still appears under OTHER, so every permission the backend checks is visible.
 */
import { PERMISSIONS, type Action } from '../../auth/permissions.js';
import type { PermissionBreakdown } from '../../auth/effective-permissions.js';

export interface ModuleSlot { module: string; label: string; note?: string }
export interface GroupDef { key: string; label: string; modules: ModuleSlot[] }

export const RIGHTS_GROUPS: GroupDef[] = [
  {
    key: 'PURCHASE', label: 'Purchase',
    modules: [
      { module: 'indent', label: 'Indent' },
      { module: 'po', label: 'Purchase Order' },
      {
        module: 'grn', label: 'GRN',
        note: 'MLN numbers are recorded on GRN lines and issued through Requisition; there is no separate MLN permission.',
      },
      { module: 'supplier', label: 'Supplier Master' },
      { module: 'terms', label: 'Terms & Conditions' },
      { module: 'po_terms', label: 'PO Terms & Conditions' },
      { module: 'qc', label: 'Quality Control' },
    ],
  },
  {
    key: 'STORE', label: 'Store',
    modules: [
      { module: 'requisition', label: 'Requisition' },
      { module: 'inventory', label: 'Inventory' },
      { module: 'item', label: 'Item Master' },
      { module: 'direct_issue', label: 'Direct Store Issue' },
      { module: 'auto_indent', label: 'Auto Indent' },
      { module: 'lookup', label: 'Supporting Masters' },
    ],
  },
  {
    key: 'JOB_WORK', label: 'Job Work',
    modules: [
      {
        module: 'job_work', label: 'Job Work',
        note: 'Conversion & Moulding, Outsourced FMS, Returnable Gate Pass and Annexure-II all use these job_work permissions.',
      },
    ],
  },
  {
    key: 'ADMIN', label: 'Admin',
    modules: [
      { module: 'user', label: 'User Management' },
      { module: 'role', label: 'Roles & Permissions' },
      { module: 'system', label: 'Security, Settings & System' },
      { module: 'audit', label: 'Audit Log' },
      { module: 'dashboard', label: 'Reports & Dashboards' },
      { module: 'sync', label: 'Google Sheets Sync' },
      { module: 'backup', label: 'Backup & Restore' },
    ],
  },
];

/** Column order of the action matrix; only actions some permission uses are ever shown. */
export const ACTION_ORDER: { action: Action; label: string }[] = [
  { action: 'view', label: 'View' },
  { action: 'create', label: 'Create' },
  { action: 'edit', label: 'Edit' },
  { action: 'delete', label: 'Delete' },
  { action: 'approve', label: 'Approve' },
  { action: 'reject', label: 'Reject' },
  { action: 'issue', label: 'Issue' },
  { action: 'import', label: 'Import' },
  { action: 'export', label: 'Export' },
  { action: 'print', label: 'Print' },
  { action: 'analyze', label: 'Analyse' },
  { action: 'inspect', label: 'Inspect' },
  { action: 'adjust', label: 'Adjust' },
  { action: 'config', label: 'Configure' },
  { action: 'manage', label: 'Manage' },
  { action: 'admin', label: 'Administer' },
];

export interface RightsCell {
  code: string;
  permissionId: number | null;
  action: string;
  description: string;
  /** Active roles of the user that grant this permission. */
  inheritedFrom: string[];
  override: 'GRANT' | 'DENY' | null;
  overrideReason: string | null;
  /** What the backend authorises right now. */
  effective: boolean;
}

export interface RightsModule { module: string; label: string; note: string | null; cells: Record<string, RightsCell> }
export interface RightsGroup { key: string; label: string; modules: RightsModule[] }

/** Every group with its modules, including OTHER for any catalogue module the groups do not name. */
export function allGroups(): GroupDef[] {
  const named = new Set(RIGHTS_GROUPS.flatMap((g) => g.modules.map((m) => m.module)));
  const present = new Set(PERMISSIONS.map((p) => p.module));
  const other = [...present].filter((m) => !named.has(m)).map((m) => ({
    module: m, label: PERMISSIONS.find((p) => p.module === m)!.label.split(' — ')[0] ?? m,
  }));
  const groups = RIGHTS_GROUPS.map((g) => ({ ...g, modules: g.modules.filter((m) => present.has(m.module)) }));
  return other.length ? [...groups, { key: 'OTHER', label: 'Other', modules: other }] : groups;
}

/** The actions that at least one catalogue permission uses, in column order. */
export function usedActions(): { action: Action; label: string }[] {
  const used = new Set(PERMISSIONS.map((p) => p.action));
  return ACTION_ORDER.filter((a) => used.has(a.action));
}

/** Where each permission code sits: group, module and action (for exports). */
const located = new Map<string, { group: string; module: string; action: string }>();
export function locate(code: string): { group: string; module: string; action: string } {
  const hit = located.get(code);
  if (hit) return hit;
  const found = locateUncached(code);
  located.set(code, found);
  return found;
}

function locateUncached(code: string): { group: string; module: string; action: string } {
  const def = PERMISSIONS.find((p) => p.code === code);
  if (!def) return { group: 'Other', module: code.split('.')[0] ?? code, action: code.split('.')[1] ?? '' };
  for (const g of allGroups()) {
    const m = g.modules.find((x) => x.module === def.module);
    if (m) return { group: g.label, module: m.label, action: ACTION_ORDER.find((a) => a.action === def.action)?.label ?? def.action };
  }
  return { group: 'Other', module: def.module, action: def.action };
}

/** The module-grouped action matrix of one user. */
export function buildGrid(b: PermissionBreakdown, permissionIds: Map<string, number>): RightsGroup[] {
  return allGroups().map((g) => ({
    key: g.key,
    label: g.label,
    modules: g.modules.map((m) => {
      const cells: Record<string, RightsCell> = {};
      for (const p of PERMISSIONS.filter((x) => x.module === m.module)) {
        const grant = b.grants.get(p.code);
        const deny = b.denies.get(p.code);
        cells[p.action] = {
          code: p.code,
          permissionId: permissionIds.get(p.code) ?? null,
          action: p.action,
          description: p.description,
          inheritedFrom: b.isSuperAdmin ? ['Super Admin'] : (b.inherited.get(p.code) ?? []),
          override: b.isSuperAdmin ? null : deny ? 'DENY' : grant ? 'GRANT' : null,
          overrideReason: b.isSuperAdmin ? null : (deny ?? grant)?.reason ?? null,
          effective: b.effective.has(p.code),
        };
      }
      return { module: m.module, label: m.label, note: m.note ?? null, cells };
    }),
  }));
}
