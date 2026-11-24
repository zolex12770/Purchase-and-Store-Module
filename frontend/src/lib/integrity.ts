/**
 * The read-only data integrity report (GET /admin/data-management/integrity,
 * backend domain/integrity-checks.ts): its shapes and the pure rules the
 * IntegrityPanel renders with, apart from the component so they are unit-tested.
 */
import type { Tone } from './status';

export type IntegrityArea = 'items' | 'indents' | 'pos' | 'grns' | 'requisitions' | 'stock' | 'sync' | 'system';
export type IntegritySeverity = 'HIGH' | 'MEDIUM' | 'LOW';
export type CheckStatus = 'OK' | 'FINDINGS' | 'NOT_VERIFIED' | 'ERROR';

export interface IntegritySample {
  docNo: string;
  detail: string;
  entity: string | null;
  entityId: number | null;
}

export interface IntegrityCheckResult {
  code: string;
  area: IntegrityArea;
  label: string;
  severity: IntegritySeverity;
  unit: string;
  cause: string;
  decides: string;
  ref: string | null;
  invariant: boolean;
  verified: boolean;
  status: CheckStatus;
  count: number | null;
  samples: IntegritySample[];
  note: string | null;
  durationMs: number;
}

export interface IntegrityReport {
  generatedAt: string;
  schemaVersion: string | null;
  summary: {
    checks: number; verified: number; withFindings: number; clean: number;
    notVerified: number; failed: number; invariantFailures: number;
  };
  checks: IntegrityCheckResult[];
  notVerified: Array<{ code: string; label: string; reason: string }>;
}

export const INTEGRITY_URL = '/admin/data-management/integrity';

export const AREA_ORDER: IntegrityArea[] = ['items', 'indents', 'pos', 'grns', 'requisitions', 'stock', 'sync', 'system'];

export const AREA_LABEL: Record<IntegrityArea, string> = {
  items: 'Item master',
  indents: 'Indents',
  pos: 'Purchase orders',
  grns: 'GRNs',
  requisitions: 'Requisitions / issues',
  stock: 'Stock',
  sync: 'Google sync',
  system: 'System',
};

export const SEVERITY_LABEL: Record<IntegritySeverity, string> = { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };

export function severityTone(s: IntegritySeverity): Tone {
  return s === 'HIGH' ? 'danger' : s === 'MEDIUM' ? 'warning' : 'neutral';
}

/** The words and tone of a check's state — never a count of 0 for something not checked. */
export function statusMeta(r: Pick<IntegrityCheckResult, 'status'>): { label: string; tone: Tone } {
  switch (r.status) {
    case 'OK': return { label: 'Clean', tone: 'success' };
    case 'FINDINGS': return { label: 'Findings', tone: 'attention' };
    case 'NOT_VERIFIED': return { label: 'Not verified', tone: 'void' };
    default: return { label: 'Could not run', tone: 'danger' };
  }
}

/** The count as shown: '—' when the check did not run (never 0). */
export function countText(r: Pick<IntegrityCheckResult, 'count'>): string {
  return r.count === null ? '—' : r.count.toLocaleString('en-IN');
}

/** The screen a sample opens on, or null when there is no screen for it. */
export function entityLink(entity: string | null, id: number | null): string | null {
  if (!entity) return null;
  const withId = (base: string) => (id ? `${base}/${id}` : base);
  switch (entity) {
    case 'item': return withId('/masters/items');
    case 'indent': return id ? `/indents/${id}` : null;
    case 'po': return id ? `/purchase-orders/${id}` : null;
    case 'grn': return id ? `/grn/${id}` : null;
    case 'requisition': return id ? `/requisitions/${id}` : null;
    case 'direct_issue': return '/inventory/direct-issue';
    case 'inventory_item': return '/inventory';
    case 'stock_ledger': return '/masters/stock-reconciliation';
    case 'sync_error':
    case 'sync_job': return '/admin/sync';
    case 'user': return '/admin/users';
    default: return null;
  }
}

const SEVERITY_RANK: Record<IntegritySeverity, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 };
const STATUS_RANK: Record<CheckStatus, number> = { ERROR: 0, FINDINGS: 1, NOT_VERIFIED: 2, OK: 3 };

export interface AreaGroup {
  area: IntegrityArea;
  label: string;
  checks: IntegrityCheckResult[];
  /** Checks of this area hidden by the "clean" filter. */
  hiddenClean: number;
}

/**
 * Groups the report by area in AREA_ORDER. Within an area: checks that could not run
 * first, then findings (high severity first, larger counts first), then not verified,
 * then clean. Clean checks are hidden unless `showClean`; a check that could not run
 * or was not verified is never hidden.
 */
export function groupChecks(
  checks: IntegrityCheckResult[], opts: { showClean: boolean; area?: IntegrityArea | '' },
): AreaGroup[] {
  const groups: AreaGroup[] = [];
  for (const area of AREA_ORDER) {
    if (opts.area && opts.area !== area) continue;
    const all = checks.filter((c) => c.area === area);
    if (all.length === 0) continue;
    const shown = all
      .filter((c) => opts.showClean || c.status !== 'OK')
      .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]
        || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
        || (b.count ?? 0) - (a.count ?? 0)
        || a.label.localeCompare(b.label));
    groups.push({ area, label: AREA_LABEL[area], checks: shown, hiddenClean: all.length - shown.length });
  }
  return groups;
}

/** One line saying what the report did and did not check. */
export function summaryLine(r: IntegrityReport): string {
  const s = r.summary;
  const parts = [
    `${s.verified} of ${s.checks} checks run against the database`,
    `${s.withFindings} with findings`,
    `${s.clean} clean`,
    `${s.notVerified} not verified (need the Google sheets)`,
  ];
  if (s.failed > 0) parts.push(`${s.failed} could not run`);
  return `${parts.join(', ')}.`;
}
