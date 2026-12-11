/**
 * The RBAC catalogue (SRS §5, §18).
 *
 * This file is the single source of truth for what permissions exist and which
 * roles hold them by default. The seeder reconciles the database against it, so
 * adding a permission here and re-running `npm run seed` provisions it everywhere.
 */

export const ACTIONS = [
  'view', 'create', 'edit', 'delete', 'approve', 'reject', 'issue',
  'export', 'import', 'print', 'analyze', 'admin', 'inspect', 'config',
  'adjust', 'manage',
] as const;
export type Action = (typeof ACTIONS)[number];

export interface PermissionDef {
  code: string;
  module: string;
  action: Action;
  label: string;
  description: string;
}

interface ModuleDef {
  module: string;
  label: string;
  actions: Partial<Record<Action, string>>;
}

const MODULES: ModuleDef[] = [
  {
    module: 'dashboard',
    label: 'Management Analysis',
    actions: {
      view: 'Open the management dashboard',
      analyze: 'Use analytics, filters and drill-down',
      export: 'Export or snapshot dashboards',
    },
  },
  {
    module: 'item',
    label: 'Item Master',
    actions: {
      view: 'View items', create: 'Create items', edit: 'Edit items',
      delete: 'Deactivate/delete items', import: 'Import items', export: 'Export items',
    },
  },
  {
    module: 'supplier',
    label: 'Supplier Master',
    actions: {
      view: 'View suppliers', create: 'Create suppliers', edit: 'Edit suppliers',
      delete: 'Deactivate/delete suppliers', import: 'Import suppliers', export: 'Export suppliers',
      // Release 1 (migration 047): correct, confirm as new or dismiss a PO/GRN whose supplier is not a
      // verified Supplier Master record. New to the catalogue, so seedRoles grants it to the roles that
      // list it by default (SUPER_ADMIN, PURCHASE_HEAD) on their existing databases too.
      approve: 'Correct supplier mapping exceptions',
    },
  },
  {
    module: 'lookup',
    label: 'Supporting Masters',
    actions: {
      view: 'View PO Type, Indent Type, Cost Centre, Department, UOM and groups',
      create: 'Create supporting master values',
      edit: 'Edit supporting master values',
      delete: 'Deactivate supporting master values',
      import: 'Import supporting masters',
      export: 'Export supporting masters',
    },
  },
  {
    module: 'indent',
    label: 'Purchase Indent',
    actions: {
      view: 'View indents', create: 'Create indents', edit: 'Edit draft indents',
      delete: 'Delete draft indents', approve: 'Approve indents', reject: 'Reject indents',
      export: 'Export indents', print: 'Print indents', analyze: 'Indent analysis',
      // Migration 147 (owner 5-Dec-2026): also needs the indent's approval authority.
      adjust: 'Amend an approved indent (add, remove or change lines) with a reason',
    },
  },
  {
    module: 'po',
    label: 'Purchase Order',
    actions: {
      view: 'View purchase orders', create: 'Create purchase orders', edit: 'Edit draft POs',
      delete: 'Delete draft POs', approve: 'Issue, short-close or cancel POs',
      export: 'Export POs', print: 'Print POs', analyze: 'PO analysis',
      // Migration 147 (owner 5-Dec-2026).
      adjust: 'Amend an issued purchase order (add, remove or change lines, quantities and rates) with a reason',
    },
  },
  // Terms & Conditions (migration 078, owner directive 2026-12-01). terms.manage is honoured for
  // system.admin holders too; po_terms.adjust amends an issued PO's terms with a reason.
  {
    module: 'terms',
    label: 'Terms & Conditions',
    actions: {
      view: 'View the Terms & Conditions master and supplier-specific terms',
      manage: 'Create, edit and deactivate terms and terms types; assign supplier-specific terms',
    },
  },
  {
    module: 'po_terms',
    label: 'PO Terms & Conditions',
    actions: {
      edit: 'Change the terms of a new or draft purchase order',
      adjust: 'Amend the terms of an issued purchase order, with a reason (a new revision)',
    },
  },
  {
    module: 'grn',
    label: 'GRN',
    actions: {
      view: 'View GRNs', create: 'Create GRNs', edit: 'Edit draft GRNs',
      delete: 'Delete draft GRNs', approve: 'Post or cancel GRNs',
      export: 'Export GRNs', print: 'Print GRNs', analyze: 'GRN analysis',
      // Migration 147 (owner 5-Dec-2026).
      adjust: 'Amend a posted GRN (remove a line, or correct a quantity already drawn on) with a reason; the stock is re-posted',
    },
  },
  {
    module: 'requisition',
    label: 'Requisition',
    actions: {
      view: 'View requisitions', create: 'Create/submit requisitions',
      edit: 'Edit own draft/pending/returned requisitions',
      delete: 'Delete draft requisitions',
      approve: 'HOD approve, reject, return or unapprove requisitions',
      issue: 'Store: issue material against an approved requisition',
      export: 'Export requisitions', print: 'Print requisitions/issue slips', analyze: 'Requisition analysis',
    },
  },
  {
    module: 'user',
    label: 'User Management',
    actions: {
      view: 'View users', create: 'Create users', edit: 'Edit users',
      delete: 'Deactivate users', export: 'Export users', import: 'Import users',
    },
  },
  {
    module: 'role',
    label: 'Role & Permission Management',
    actions: {
      view: 'View roles and permissions', create: 'Create roles',
      edit: 'Edit roles and grant permissions', delete: 'Delete roles',
    },
  },
  {
    module: 'audit',
    label: 'Audit Log',
    actions: { view: 'View the audit trail', export: 'Export audit records' },
  },
  {
    module: 'sync',
    label: 'Google Sheets Sync',
    actions: {
      view: 'View sync status and history',
      admin: 'Turn sync on/off, run a sync, resolve conflicts',
    },
  },
  {
    module: 'backup',
    label: 'Backup & Restore',
    actions: { view: 'View backups', create: 'Create a backup', admin: 'Restore or delete a backup' },
  },
  {
    module: 'qc',
    label: 'Quality Control',
    actions: {
      view: 'View QC inspection queue and history',
      inspect: 'Inspect material and enter QC test measurements',
      approve: 'Pass, Fail, or Hold GRN inspection release',
      // Migration 141 (owner 2026-12-04): granted to Super Admin and administrator roles.
      adjust: 'Change a recorded QC decision (passed, failed, on hold) with a reason; the stock is re-posted',
    },
  },
  {
    module: 'auto_indent',
    label: 'Inventory & Auto Indent',
    actions: {
      view: 'View live inventory stock and auto indent suggestions',
      approve: 'Approve or reject auto indent suggestions',
      config: 'Configure replenishment thresholds and auto indent rules',
    },
  },
  {
    module: 'direct_issue',
    label: 'Direct Store Issue',
    actions: {
      view: 'View direct store issue register and slips',
      create: 'Issue items directly from store with stock deduction',
      print: 'Print direct store issue slips',
      export: 'Export direct store issues register',
    },
  },
  {
    module: 'nrgp',
    label: 'Non-Returnable Gate Pass (NRGP)',
    actions: {
      view: 'View Non-Returnable Gate Passes and history',
      create: 'Create and submit Non-Returnable Gate Passes',
      edit: 'Edit draft/pending gate passes',
      approve: 'Approve, issue, or cancel Non-Returnable Gate Passes',
      print: 'Print Non-Returnable Gate Pass slips',
      export: 'Export Non-Returnable Gate Pass register',
    },
  },
  {
    module: 'rack',
    label: 'Rack Management',
    actions: {
      view: 'View racks, rack locations, and item rack allocations',
      create: 'Create racks and allocate items to racks',
      edit: 'Update rack details and item-rack allocations',
      adjust: 'Transfer or adjust item quantities across racks',
      export: 'Export rack-wise and item-wise allocation reports',
    },
  },
  {
    module: 'loss_destruction',
    label: 'Loss & Destruction Management',
    actions: {
      view: 'View loss, damage, and destruction entries',
      create: 'Record damaged, lost, expired, or unusable stock entries',
      approve: 'Approve or reject loss & destruction entries before stock deduction',
      print: 'Print loss & destruction slips and reports',
      export: 'Export loss & destruction register',
    },
  },
  {
    module: 'inventory',
    label: 'Inventory Management',
    actions: {
      view: 'View inventory dashboard, stock register, and movement history',
      adjust: 'Adjust physical stock counts and audit book balances',
      export: 'Export stock register and inventory reports to CSV',
    },
  },
  {
    module: 'job_work',
    label: 'Job Work',
    actions: {
      view: 'View Job Work orders, inward entries and balance reports',
      create: 'Create Job Work outward challans, FMS requests and Gate Passes',
      edit: 'Edit Job Work records',
      approve: 'Approve Job Work FMS stages and Gate Passes',
      issue: 'Record Job Work inward receipts and reconciliation',
      print: 'Print and download Delivery Challan and Annexure-II documents',
      export: 'Export Job Work reports to CSV',
      admin: 'Job Work administrative sync and configuration',
      // p3-jw: new to the catalogue; seedRoles grants them to the roles that list them by default
      // (SUPER_ADMIN, PURCHASE_HEAD). job_work.admin is held far more widely (migration 054).
      config: 'Maintain item base units and conversion factors used by Job Work',
      adjust: 'Close, reopen or cancel Job Work lines (with a reason)',
    },
  },
  {
    module: 'system',
    label: 'System Administration',
    actions: { admin: 'Manage settings and system configuration' },
  },
];

export const PERMISSIONS: PermissionDef[] = MODULES.flatMap((m) =>
  (Object.entries(m.actions) as [Action, string][]).map(([action, description]) => ({
    code: `${m.module}.${action}`,
    module: m.module,
    action,
    label: `${m.label} — ${action}`,
    description,
  })),
);

export const PERMISSION_CODES = PERMISSIONS.map((p) => p.code);

export const MODULE_LABELS: Record<string, string> = Object.fromEntries(
  MODULES.map((m) => [m.module, m.label]),
);

/* ── Default roles (SRS §5) ─────────────────────────────────────────────────── */

export interface RoleDef {
  code: string;
  name: string;
  description: string;
  /** `'*'` grants every permission, now and in future. */
  permissions: '*' | string[];
}

const viewAll = (modules: string[]) => modules.map((m) => `${m}.view`);

export const ROLES: RoleDef[] = [
  {
    code: 'SUPER_ADMIN',
    name: 'Super Admin',
    description: 'Unrestricted system administration, security configuration and data management.',
    permissions: '*',
  },
  {
    code: 'PURCHASE_HEAD',
    name: 'Purchase Head',
    description: 'Approves or rejects purchase indents and performs authorised purchasing analysis.',
    permissions: [
      'dashboard.view', 'dashboard.analyze', 'dashboard.export',
      ...viewAll(['item', 'supplier', 'lookup', 'audit', 'sync']),
      'sync.admin', 'backup.view', 'backup.create',
      'indent.view', 'indent.create', 'indent.edit', 'indent.approve', 'indent.reject', 'indent.adjust',
      'indent.export', 'indent.print', 'indent.analyze',
      'po.view', 'po.create', 'po.edit', 'po.approve', 'po.adjust', 'po.export', 'po.print', 'po.analyze',
      'grn.view', 'grn.export', 'grn.print', 'grn.analyze',
      'qc.view', 'auto_indent.view', 'auto_indent.approve',
      'inventory.view', 'inventory.export',
      'item.export', 'supplier.export', 'supplier.approve',
      // A Purchase Head is very often ALSO a department HOD — same
      // "explicit permission, never a blanket role check" self-approval
      // policy as Indent applies here (requisition/routes.ts).
      'requisition.view', 'requisition.create', 'requisition.edit', 'requisition.approve',
      'requisition.export', 'requisition.print', 'requisition.analyze',
      'job_work.view', 'job_work.create', 'job_work.edit', 'job_work.approve', 'job_work.issue', 'job_work.print', 'job_work.export', 'job_work.admin',
      'job_work.config', 'job_work.adjust',
      'terms.view', 'terms.manage', 'po_terms.edit', 'po_terms.adjust',
      'nrgp.view', 'nrgp.create', 'nrgp.edit', 'nrgp.approve', 'nrgp.print', 'nrgp.export',
      'rack.view', 'rack.create', 'rack.edit', 'rack.adjust', 'rack.export',
      'loss_destruction.view', 'loss_destruction.create', 'loss_destruction.approve', 'loss_destruction.print', 'loss_destruction.export',
    ],
  },
  {
    code: 'PURCHASE_USER',
    name: 'Purchase User',
    description: 'Creates and manages permitted indents and purchase orders.',
    permissions: [
      'dashboard.view', 'dashboard.analyze',
      ...viewAll(['item', 'supplier', 'lookup']),
      'indent.view', 'indent.create', 'indent.edit', 'indent.delete',
      'indent.export', 'indent.print', 'indent.analyze',
      'po.view', 'po.create', 'po.edit', 'po.delete', 'po.adjust', 'po.export', 'po.print', 'po.analyze',
      'grn.view', 'grn.print',
      'auto_indent.view', 'inventory.view',
      'item.create', 'item.edit', 'supplier.create', 'supplier.edit',
      'requisition.view', 'requisition.create', 'requisition.edit', 'requisition.print',
      'job_work.view', 'job_work.create', 'job_work.edit', 'job_work.print', 'job_work.export',
      'terms.view', 'po_terms.edit',
    ],
  },
  {
    code: 'STORE_USER',
    name: 'Store User',
    description: 'Manages authorised GRN and store receipt activities, and issues material against approved requisitions.',
    permissions: [
      'dashboard.view',
      ...viewAll(['item', 'supplier', 'lookup']),
      'indent.view',
      'po.view', 'po.print',
      'grn.view', 'grn.create', 'grn.edit', 'grn.delete', 'grn.approve', 'grn.adjust',
      'grn.export', 'grn.print', 'grn.analyze',
      'qc.view', 'qc.inspect', 'qc.approve',
      'auto_indent.view', 'auto_indent.approve',
      'inventory.view', 'inventory.adjust', 'inventory.export',
      'requisition.view', 'requisition.create', 'requisition.edit', 'requisition.issue',
      'requisition.print', 'requisition.analyze',
      'direct_issue.view', 'direct_issue.create', 'direct_issue.print', 'direct_issue.export',
      'nrgp.view', 'nrgp.create', 'nrgp.edit', 'nrgp.approve', 'nrgp.print', 'nrgp.export',
      'rack.view', 'rack.create', 'rack.edit', 'rack.adjust', 'rack.export',
      'loss_destruction.view', 'loss_destruction.create', 'loss_destruction.print', 'loss_destruction.export',
      'job_work.view', 'job_work.create', 'job_work.issue', 'job_work.print', 'job_work.export',
    ],
  },
  {
    code: 'MANAGEMENT',
    name: 'Management',
    description: 'Read-only analytical access with full drill-down to source transactions.',
    permissions: [
      'dashboard.view', 'dashboard.analyze', 'dashboard.export',
      ...viewAll(['item', 'supplier', 'lookup', 'indent', 'po', 'grn', 'audit', 'sync', 'requisition', 'qc', 'auto_indent', 'direct_issue', 'inventory', 'job_work', 'terms', 'nrgp', 'rack', 'loss_destruction']),
      'indent.analyze', 'po.analyze', 'grn.analyze', 'requisition.analyze',
      'indent.export', 'po.export', 'grn.export', 'requisition.export', 'direct_issue.export', 'inventory.export', 'job_work.export', 'nrgp.export', 'rack.export', 'loss_destruction.export',
      'indent.print', 'po.print', 'grn.print', 'requisition.print', 'direct_issue.print', 'job_work.print', 'nrgp.print', 'loss_destruction.print',
    ],
  },
  {
    code: 'VIEWER',
    name: 'Viewer',
    description: 'Read-only access to permitted screens.',
    // Least privilege: the User Master sync gives this role to every employee it
    // creates, so it must not open suppliers, indents, purchase orders or GRNs —
    // with their rates and amounts — to all staff. A business role adds those.
    // This default reaches new databases only: the seed never re-grants a right
    // an administrator removed from an existing role (seed.ts seedRoles).
    permissions: [
      'dashboard.view',
      ...viewAll(['item', 'lookup', 'requisition']),
    ],
  },
  {
    // Production has had this role since 2026-10-14 (created by a one-off script, 25 users on
    // 2026-12-01); defined here so a new database has it too. Seeding gives an EXISTING role only
    // permission codes that are new to the catalogue, so production's HOD role is left as it is.
    // Owner, 2026-12-01: an HOD may approve or reject any requisition raised by someone else, whatever
    // its department (domain/requisition-approval.ts).
    code: 'HOD',
    name: 'HOD',
    description: 'Department Head: approves and decides material requisitions.',
    permissions: [
      'dashboard.view', 'item.view', 'lookup.view',
      'indent.view', 'indent.edit', 'indent.approve', 'indent.reject', 'indent.adjust', 'indent.print',
      'requisition.view', 'requisition.create', 'requisition.edit', 'requisition.delete',
      'requisition.approve', 'requisition.print', 'requisition.analyze',
    ],
  },
  {
    code: 'EMPLOYEE',
    name: 'Employee',
    description: 'General staff baseline: raise material requisitions for their own department, and — where their ' +
      'department\'s HOD mapping names them specifically — review and decide their department\'s requisitions.',
    permissions: [
      'dashboard.view',
      ...viewAll(['item', 'lookup']),
      'requisition.view', 'requisition.create', 'requisition.edit', 'requisition.delete',
      // Holding this does NOT make an Employee an approver: an approver must also be an HOD (HOD role,
      // a department's designated HOD), a Super Admin, or explicitly granted requisition.approve as a
      // user-wise right (domain/requisition-approval.ts, owner 2026-12-01).
      'requisition.approve', 'requisition.print',
    ],
  },
];

/** Roles that always hold every permission, regardless of grants in the database. */
export const OMNIPOTENT_ROLES = new Set(['SUPER_ADMIN']);
