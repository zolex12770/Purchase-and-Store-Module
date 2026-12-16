/**
 * The sidebar's navigation model and its active-entry rule, apart from the
 * shell so the rule is unit-tested (navModel.test.ts).
 */
import type { ReactNode } from 'react';
import {
  LayoutDashboard, Database, FileText, ShoppingCart, Truck, Shield, RefreshCw, Package, Building2, Tags,
  Users as UsersIcon, ScrollText, HardDriveDownload, ArrowLeftRight, Settings, CircleAlert, Zap, Tag,
  PackageSearch, PackageCheck, CheckCircle2, ListChecks, Home, ShieldCheck, Boxes, PackageMinus, History,
  ClipboardCheck, Layers, BarChart3, Factory, Warehouse, Wrench, Activity,
  Bell, KeyRound, Barcode, Gauge, AlertTriangle, Globe,
} from 'lucide-react';
import { Scale } from 'lucide-react'; // p2-fmsrecon
import { FolderOpen, FileCheck2, Receipt, ClipboardPen } from 'lucide-react'; // p2-docs
import { DATA_ADMIN_RIGHTS } from '../components/health/healthModel';
import { UserCog } from 'lucide-react'; // p2-rbac
import { CalendarClock } from 'lucide-react'; // p3-items: GRN due & pending receipt

export interface NavItem {
  to: string;
  label: string;
  icon: ReactNode;
  permission?: string;
  /** Shown to a holder of ANY of these rights (takes the place of `permission`). */
  anyOf?: string[];
  /** Sub-heading inside a long group (inventory). */
  section?: string;
}
export interface NavLeaf extends NavItem {
  /** Module identity hue for the icon tile. */
  hue: string;
}
export interface NavGroup {
  label: string;
  icon: ReactNode;
  base: string;
  hue: string;
  items: NavItem[];
}
export type NavEntry = NavLeaf | NavGroup;

export const isGroup = (n: NavEntry): n is NavGroup => 'items' in n;

/** Whether a menu entry is shown to this user. Must agree with the route guards in App.tsx. */
export const navAllowed = (item: { permission?: string; anyOf?: string[] }, can: (p: string) => boolean): boolean =>
  item.anyOf ? item.anyOf.some((p) => can(p)) : !item.permission || can(item.permission);

/** Analysis screens open for the module's own "analyze" right or the dashboard-wide one — the analytics API's rule. */
const analysisRights = (module: string) => ({ permission: `${module}.analyze`, anyOf: [`${module}.analyze`, 'dashboard.analyze'] });

export interface Access { permission: string; anyOf?: string[] }

/**
 * The rule of each screen whose menu entry and route guard (App.tsx guardScreen) disagreed
 * with its API, written once for both (C17). Data management admitted role.view and the
 * nonexistent user.admin, and showed "0 records" when every call came back 403 (S1-D8);
 * Direct issue admitted inventory, requisition-issue and auto-indent viewers, and showed
 * "Nothing to show" (S4). Each is the right its API demands:
 */
export const SCREEN_ACCESS = {
  // backend inventory/routes.ts: overview, stock, ledger and adjustments
  '/inventory': { permission: 'inventory.view', anyOf: ['inventory.view', 'auto_indent.view'] },
  // backend inventory/direct-issue.routes.ts: the register's list
  '/inventory/direct-issue': { permission: 'direct_issue.view' },
  // p2-fmsrecon: backend inventory/fms-recon.routes.ts: router.use(requirePermission('inventory.view'))
  '/inventory/fms-reconciliation': { permission: 'inventory.view' },
  // backend admin/data-management.routes.ts: router.use(requirePermission('system.admin'))
  '/admin/data-management': { permission: 'system.admin' },
  '/gstin-lookup': { permission: 'supplier.view', anyOf: ['supplier.view', 'item.view', 'po.view', 'grn.view', 'requisition.view'] },
  // Import / export had no route guard, and its menu entry asked only item.view, so every
  // role that may see items was shown an Admin group: now only those who maintain a master.
  '/admin/import-export': {
    permission: 'item.create',
    anyOf: ['item.create', 'item.edit', 'supplier.create', 'supplier.edit', 'user.create', 'user.edit', 'system.admin'],
  },
  // backend system-health routes: diagnostics, issues and quarantine (components/health/healthModel.ts DATA_ADMIN_RIGHTS)
  '/admin/system-health': { permission: 'sync.admin', anyOf: [...DATA_ADMIN_RIGHTS] },
  // backend reports/registers-*.ts: each register opens with its module's view right (the catalog lists only those)
  '/reports': {
    permission: 'report.view',
    anyOf: ['report.view', 'dashboard.view', 'indent.view', 'po.view', 'grn.view', 'qc.view', 'inventory.view', 'auto_indent.view',
      'requisition.view', 'requisition.issue', 'direct_issue.view', 'job_work.view'],
  },
  // p3-invsync: backend history/routes.ts lists the modules whose documents the user may view (audit.view: all)
  '/history': {
    permission: 'audit.view',
    anyOf: ['audit.view', 'indent.view', 'po.view', 'grn.view', 'requisition.view', 'inventory.view', 'direct_issue.view', 'job_work.view'],
  },
} satisfies Record<string, Access>;

const INVENTORY_VIEW = SCREEN_ACCESS['/inventory'].anyOf;

/**
 * The inventory tabs open on the /inventory route, so none may be offered to a user that
 * route refuses, and each needs what its own list does: the category workspaces read
 * /inventory/categories/:category (inventory.view), the auto-indent tab /inventory/auto-indents
 * (auto_indent.view). Count adjustments and the requisition queue were offered on
 * inventory.adjust or requisition.issue alone, which the route refuses.
 */
const INVENTORY_TAB = {
  view: { anyOf: INVENTORY_VIEW },
  category: { permission: 'inventory.view' },
  autoIndent: { permission: 'auto_indent.view' },
} satisfies Record<string, Partial<Access>>;

/*
 * Labels are sentence case and unique: the four children that were all called
 * "Analysis" now say whose analysis they are (audit UI-031). Every URL is the
 * one the sidebar always used.
 */
export const NAV: NavEntry[] = [
  // Everyone's landing page: the work waiting for them. No permission — it
  // shows only the cards the signed-in user may act on.
  { to: '/home', label: 'My work', icon: <Home size={16} />, hue: 'var(--module-home)' },
  // p9: the live management Dashboard (every module's figures, the 12-step flow, drill-down popups).
  { to: '/management-dashboard', label: 'Dashboard', icon: <Gauge size={16} />, permission: 'dashboard.view', hue: 'var(--module-dashboard)' },
  { to: '/dashboard', label: 'Management analysis', icon: <LayoutDashboard size={16} />, permission: 'dashboard.view', hue: 'var(--module-dashboard)' },
  {
    label: 'Masters', icon: <Database size={16} />, base: '/masters', hue: 'var(--module-master)',
    items: [
      { to: '/masters/suppliers', label: 'Suppliers', icon: <Building2 size={14} />, permission: 'supplier.view' },
      // WP-SUP: POs and GRNs on suppliers that are not Supplier Master records (sync holders).
      { to: '/masters/supplier-exceptions', label: 'Supplier Exceptions', icon: <CircleAlert size={14} />, permission: 'supplier.view' },
      { to: '/masters/items', label: 'Items', icon: <Package size={14} />, permission: 'item.view' },
      { to: '/masters/lookups', label: 'Supporting masters', icon: <Tags size={14} />, permission: 'lookup.view' },
      { to: '/masters/stock-reconciliation', label: 'Stock reconciliation', icon: <ListChecks size={14} />, permission: 'item.view' },
    ],
  },
  {
    to: '/gstin-lookup',
    label: 'GSTIN Lookup',
    icon: <ShieldCheck size={16} />,
    hue: 'var(--module-gstin)',
    ...SCREEN_ACCESS['/gstin-lookup'],
  },
  {
    label: 'Purchase indent', icon: <FileText size={16} />, base: '/indents', hue: 'var(--module-indent)',
    items: [
      { to: '/indents', label: 'All indents', icon: <FileText size={14} />, permission: 'indent.view' },
      // p3-flow: every indent line with its HOD approval and what is still pending for a PO; the HOD queue.
      { to: '/indents/pending-lines', label: 'Indent lines pending for PO', icon: <ListChecks size={14} />, permission: 'indent.view' },
      // Migration 148: every saved URS (indent and Direct-PO lines) and the new-item lines still waiting for one.
      { to: '/urs', label: 'URS register', icon: <FileText size={14} />, permission: 'indent.view' },
      { to: '/indents/pending-lines?view=PENDING_HOD&decidableOnly=true', label: 'Indent lines awaiting my approval', icon: <ClipboardCheck size={14} />, permission: 'indent.approve' },
      { to: '/indents/analysis', label: 'Indent analysis', icon: <BarChart3 size={14} />, ...analysisRights('indent') },
    ],
  },
  {
    label: 'Purchase order', icon: <ShoppingCart size={16} />, base: '/purchase-orders', hue: 'var(--module-po)',
    items: [
      { to: '/purchase-orders', label: 'All PO', icon: <ShoppingCart size={14} />, permission: 'po.view' },
      { to: '/purchase-orders/to-receive', label: 'Pending to be Received', icon: <CircleAlert size={14} />, permission: 'po.view' },
      { to: '/purchase-orders/partial', label: 'Partially Received', icon: <PackageSearch size={14} />, permission: 'po.view' },
      { to: '/purchase-orders/complete', label: 'Fully Received', icon: <PackageCheck size={14} />, permission: 'po.view' },
      { to: '/purchase-orders/awaiting', label: 'Indent Pending for PO', icon: <ListChecks size={14} />, permission: 'po.view' },
      { to: '/purchase-orders/follow-ups', label: 'Follow-ups', icon: <Bell size={14} />, permission: 'po.view' },
    ],
  },
  {
    label: 'Goods receipt', icon: <Truck size={16} />, base: '/grn', hue: 'var(--module-grn)',
    items: [
      { to: '/grn', label: 'All GRNs', icon: <Truck size={14} />, permission: 'grn.view' },
      { to: '/grn/pending', label: 'Material to receive', icon: <PackageSearch size={14} />, permission: 'grn.create' },
      { to: '/grn/due', label: 'Due & pending receipt', icon: <CalendarClock size={14} />, permission: 'grn.view' },
      { to: '/grn/labels', label: 'Labels', icon: <Tag size={14} />, permission: 'grn.view' },
      { to: '/grn/analysis', label: 'GRN analysis', icon: <BarChart3 size={14} />, ...analysisRights('grn') },
    ],
  },
  // A group with one child is just a link.
  { to: '/qc', label: 'Quality control', icon: <ShieldCheck size={16} />, permission: 'qc.view', hue: 'var(--module-qc)' },
  {
    label: 'Requisition', icon: <PackageCheck size={16} />, base: '/requisitions', hue: 'var(--module-requisition)',
    items: [
      { to: '/requisitions', label: 'All requisitions', icon: <PackageCheck size={14} />, permission: 'requisition.view' },
      { to: '/requisitions/mine', label: 'My requisitions', icon: <FileText size={14} />, permission: 'requisition.view' },
      { to: '/requisitions/hod-queue', label: 'Waiting for my approval', icon: <ListChecks size={14} />, permission: 'requisition.approve' },
      { to: '/requisitions/store-queue', label: 'Material to issue', icon: <PackageSearch size={14} />, permission: 'requisition.issue' },
      { to: '/requisitions/issued', label: 'Issue', icon: <CheckCircle2 size={14} />, permission: 'requisition.view' },
      { to: '/requisitions/analysis', label: 'Requisition analysis', icon: <BarChart3 size={14} />, ...analysisRights('requisition') },
    ],
  },
  {
    label: 'Inventory & stock', icon: <Boxes size={16} />, base: '/inventory', hue: 'var(--module-inventory)',
    items: [
      { to: '/inventory?tab=overview', label: 'Overview', icon: <LayoutDashboard size={14} />, ...INVENTORY_TAB.view },
      { to: '/inventory?tab=movement-decision', label: 'Stock movement & decision', icon: <ArrowLeftRight size={14} />, ...INVENTORY_TAB.view },
      { to: '/inventory?tab=rm', label: 'Raw material (RM)', icon: <Layers size={14} />, ...INVENTORY_TAB.category, section: 'Stock by category' },
      { to: '/inventory?tab=fg', label: 'Finished goods (FG)', icon: <PackageCheck size={14} />, ...INVENTORY_TAB.category, section: 'Stock by category' },
      { to: '/inventory?tab=wip', label: 'Work in progress (WIP)', icon: <Factory size={14} />, ...INVENTORY_TAB.category, section: 'Stock by category' },
      { to: '/inventory?tab=trading', label: 'Trading materials', icon: <Tag size={14} />, ...INVENTORY_TAB.category, section: 'Stock by category' },
      { to: '/inventory?tab=general', label: 'General stores & spares', icon: <Wrench size={14} />, ...INVENTORY_TAB.category, section: 'Stock by category' },
      { to: '/inventory?tab=stock', label: 'Stock register', icon: <Warehouse size={14} />, ...INVENTORY_TAB.view, section: 'Registers' },
      { to: '/inventory?tab=ledger', label: 'Movement ledger', icon: <History size={14} />, ...INVENTORY_TAB.view, section: 'Registers' },
      { to: '/inventory?tab=mln', label: 'MLN / Lot register', icon: <Barcode size={14} />, ...INVENTORY_TAB.view, section: 'Registers' },
      { to: '/inventory?tab=adjustments', label: 'Count adjustments', icon: <ClipboardCheck size={14} />, ...INVENTORY_TAB.view, section: 'Registers' },
      // p2-fmsrecon
      { to: '/inventory/fms-reconciliation', label: 'FMS reconciliation', icon: <Scale size={14} />, ...SCREEN_ACCESS['/inventory/fms-reconciliation'], section: 'Registers' },
      { to: '/inventory/imported-items', label: 'Imported Items Tracker', icon: <Globe size={14} />, ...INVENTORY_TAB.view, section: 'Registers' },
      { to: '/inventory?tab=requisition-queue', label: 'Requisition queue', icon: <PackageSearch size={14} />, ...INVENTORY_TAB.view, section: 'Store' },
      { to: '/inventory/direct-issue', label: 'Direct issue', icon: <PackageMinus size={14} />, ...SCREEN_ACCESS['/inventory/direct-issue'], section: 'Store' },
      { to: '/inventory/nrgp', label: 'Non-returnable gate pass (NRGP)', icon: <Truck size={14} />, permission: 'nrgp.view', section: 'Store' },
      { to: '/inventory/racks', label: 'Rack management', icon: <Warehouse size={14} />, permission: 'rack.view', section: 'Store' },
      { to: '/inventory/loss-destruction', label: 'Loss & Destroy', icon: <AlertTriangle size={14} />, permission: 'loss_destruction.view', section: 'Store' },
      { to: '/inventory?tab=auto-indent', label: 'Auto-indent', icon: <Zap size={14} />, ...INVENTORY_TAB.autoIndent, section: 'Store' },
    ],
  },
  {
    label: 'Job work', icon: <Layers size={16} />, base: '/job-work', hue: 'var(--module-job-work)',
    items: [
      { to: '/job-work?tab=dashboard', label: 'Job work dashboard', icon: <LayoutDashboard size={14} />, permission: 'job_work.view' },
      { to: '/job-work?tab=conversion', label: 'Conversion & moulding', icon: <Layers size={14} />, permission: 'job_work.view' },
      { to: '/job-work?tab=fms', label: 'Outsourced FMS', icon: <Factory size={14} />, permission: 'job_work.view' },
      { to: '/job-work?tab=gate-pass', label: 'Returnable gate pass', icon: <Truck size={14} />, permission: 'job_work.view' },
      // p2-jw: Annexure-II register tab
      { to: '/job-work?tab=annexure', label: 'Annexure-II register', icon: <ClipboardCheck size={14} />, permission: 'job_work.view' },
    ],
  },
  // p2-docs: Document Management. The soft copies of the four documents, found by their number;
  // each needs its module's view right, like the document's own preview (print-view).
  {
    label: 'Document Management', icon: <FolderOpen size={16} />, base: '/documents', hue: 'var(--module-master)',
    items: [
      { to: '/documents/indent', label: 'Indent Soft Copy', icon: <FileText size={14} />, permission: 'indent.view' },
      { to: '/documents/po', label: 'PO Soft Copy', icon: <FileCheck2 size={14} />, permission: 'po.view' },
      { to: '/documents/grn', label: 'GRN Soft Copy', icon: <Receipt size={14} />, permission: 'grn.view' },
      { to: '/documents/requisition', label: 'Requisition Slip Soft Copy', icon: <ClipboardPen size={14} />, permission: 'requisition.view' },
    ],
  },
  // end p2-docs
  {
    to: '/reports',
    label: 'Reports & Registers',
    icon: <BarChart3 size={16} />,
    hue: 'var(--module-dashboard)',
    ...SCREEN_ACCESS['/reports'],
  },
  // p3-invsync: the append-only Document History
  {
    to: '/history',
    label: 'Document History',
    icon: <History size={16} />,
    hue: 'var(--module-dashboard)',
    ...SCREEN_ACCESS['/history'],
  },
  {
    label: 'Admin', icon: <Shield size={16} />, base: '/admin', hue: 'var(--module-admin)',
    items: [
      { to: '/admin/users', label: 'Users', icon: <UsersIcon size={14} />, permission: 'user.view' },
      // p2-rbac: per-user roles, direct grants, restrictions and effective rights (API: /admin/user-rights, user.view)
      { to: '/admin/user-rights', label: 'User-wise Rights & Access', icon: <UserCog size={14} />, permission: 'user.view' },
      { to: '/admin/roles', label: 'Roles & permissions', icon: <Shield size={14} />, permission: 'role.view' },
      // p2-auth: password management and two-factor authentication.
      { to: '/admin/security?tab=passwords', label: 'Password Management', icon: <KeyRound size={14} />, permission: 'user.view' },
      { to: '/admin/security?tab=two-factor', label: 'Security & authentication (2FA)', icon: <ShieldCheck size={14} />, permission: 'user.view' },
      // merged from the 2026-11-28 in-place build: notifications, audit log, active sessions
      { to: '/admin/sessions', label: 'Active sessions & sign-in security', icon: <KeyRound size={14} />, permission: 'system.admin' },
      { to: '/admin/notifications', label: 'Notifications', icon: <Bell size={14} />, permission: 'system.admin' },
      { to: '/admin/audit', label: 'Audit log', icon: <ScrollText size={14} />, permission: 'audit.view' },
      { to: '/admin/data-management', label: 'Data management & audit', icon: <Database size={14} />, ...SCREEN_ACCESS['/admin/data-management'] },
      { to: '/admin/import-export', label: 'Import / export', icon: <ArrowLeftRight size={14} />, ...SCREEN_ACCESS['/admin/import-export'] },
      { to: '/admin/system-health', label: 'System health', icon: <Activity size={14} />, ...SCREEN_ACCESS['/admin/system-health'] },
      { to: '/admin/sync', label: 'Google Sheets sync', icon: <RefreshCw size={14} />, permission: 'sync.view' },
      { to: '/admin/backup', label: 'Backup & restore', icon: <HardDriveDownload size={14} />, permission: 'backup.view' },
      { to: '/admin/settings', label: 'Settings', icon: <Settings size={14} />, permission: 'system.admin' },
    ],
  },
];

/**
 * How well a sidebar entry matches the current URL; 0 = not at all.
 *   • an entry with a query (`/inventory?tab=rm`) matches only its own tab —
 *     v2 used NavLink, which ignores the query, so all 11 inventory links
 *     carried aria-current on every inventory page (audit UI-012);
 *   • an exact path beats a parent path;
 *   • a parent path highlights its detail, new and edit pages
 *     (/purchase-orders/1119 → All purchase orders).
 */
export function matchScore(to: string, pathname: string, search: string): number {
  const [path = '', query] = to.split('?');
  if (query) {
    if (pathname !== path) return 0;
    const have = new URLSearchParams(search);
    for (const [k, v] of new URLSearchParams(query)) {
      const actual = have.get(k) ?? (path === '/inventory' && k === 'tab' ? 'overview' : null);
      if (actual !== v) return 0;
    }
    return 2000 + path.length;
  }
  if (pathname === path) return 1000 + path.length;
  if (pathname.startsWith(`${path}/`)) return path.length;
  return 0;
}

export interface ActiveNav { to: string | null; groupBase: string | null; section: string | null }

/** The ONE sidebar entry the current URL belongs to. */
export function findActive(nav: NavEntry[], pathname: string, search: string): ActiveNav {
  let best = { score: 0, to: null as string | null, groupBase: null as string | null, section: null as string | null };
  for (const n of nav) {
    const candidates = isGroup(n) ? n.items : [n];
    for (const i of candidates) {
      const s = matchScore(i.to, pathname, search);
      if (s > best.score) best = { score: s, to: i.to, groupBase: isGroup(n) ? n.base : null, section: n.label };
    }
  }
  if (!best.to && pathname.startsWith('/profile')) best.section = 'My profile';
  return { to: best.to, groupBase: best.groupBase, section: best.section };
}
