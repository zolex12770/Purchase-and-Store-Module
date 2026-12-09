/**
 * Supplier Exceptions (WP-SUP register, backend masters/supplier-mapping.ts).
 *
 * A PO or GRN row of the Google Sheet that named a supplier the Supplier Master does not hold was
 * put on a sync holder: an UNVERIFIED supplier (origin SYNC_UNMATCHED, code like SUP_3OPGAE).
 * No PO can be issued on such a supplier (assertSupplierUsable). This screen is where they are
 * resolved: the register of documents on those suppliers, a scan that fills it, the strong
 * proposals that can be applied in one go, and per document: correct to a Supplier Master
 * supplier (always planned first), confirm the holder as a new supplier, or dismiss.
 *
 * Viewing needs supplier.view; every write needs supplier.approve (the API checks both again).
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient, keepPreviousData, type QueryClient } from '@tanstack/react-query';
import {
  ScanSearch, Sparkles, ExternalLink, ArrowRight, UserPlus, Ban, UserCheck, X,
} from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useFilters } from '../../lib/useFilters';
import { useSuppliersById, type SupplierProfile } from '../../lib/masters';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import {
  Button, Badge, StatusBadge, Drawer, Modal, Field, Input, Select, Textarea, Checkbox, Banner,
  DetailGrid, DetailItem, SectionTitle, LoadingBlock, ErrorState, Chip,
} from '../../components/ui';
import { StatTile, StatGrid } from '../../components/KpiCard';
import { HelpStrip } from '../../components/simple';
import { SupplierSelect } from '../../components/MasterSelect';
import { count, formatDate, formatDateTime, relativeTime, text } from '../../lib/format';
import type { Tone } from '../../lib/status';

/* ── API shapes (backend supplier-mapping.ts) ─────────────────────────────────────────────── */

type Verification = 'VERIFIED' | 'UNVERIFIED' | 'MERGED';
type DocumentType = 'PO' | 'GRN';

interface SupplierRef { id: number; code: string; name: string; verificationStatus?: Verification }

interface ExceptionRow {
  id: number;
  documentType: DocumentType;
  poId: number | null;
  grnId: number | null;
  documentNo: string;
  documentDate: string | null;
  documentStatus: string | null;
  status: string;
  reason: string;
  assessment: string;
  sourceValue: string | null;
  detectedBy: string;
  firstSeenAt: string;
  lastSeenAt: string;
  originalSupplier: SupplierRef;
  currentSupplier: SupplierRef;
  proposedSupplier: SupplierRef | null;
  resolvedSupplier: SupplierRef | null;
  resolutionNote: string | null;
  resolvedBy: { id: number; name: string } | null;
  resolvedAt: string | null;
  evidenceCount: number;
}

interface Evidence {
  source: string;
  ref?: string;
  row?: number;
  rows?: number[];
  value?: string;
  matchKind?: string;
  supplierId?: number;
  supplierCode?: string;
  supplierName?: string;
  note?: string;
}

interface LinkedDoc {
  id: number;
  status: string;
  supplierId: number;
  supplierCode: string;
  supplierName: string;
  supplierVerification: Verification;
  openExceptionId: number | null;
}

interface ExceptionDetail extends ExceptionRow {
  evidence: Evidence[];
  sourceRef: Record<string, unknown>;
  linkedGrns: (LinkedDoc & { grnNo: string; grnDate: string | null })[];
  linkedPos: (LinkedDoc & { poNo: string; poDate: string | null })[];
  history: ExceptionRow[];
}

interface ListMeta extends PageMeta {
  statusCounts?: Record<string, number>;
  totals?: { byStatus: Record<string, number>; byAssessment: Record<string, number> };
}

interface UnverifiedCount { unverifiedSuppliers: number; openExceptions: number }

interface ScanResult {
  scanned: number;
  opened: number;
  refreshed: number;
  unchanged: number;
  kept: number;
  byAssessment: Record<string, number>;
  sheetRead: boolean;
  sheetError?: string;
  tabsRead: string[];
}

interface StrongProposal {
  exceptionId: number;
  documentType: DocumentType;
  documentId: number;
  documentNo: string;
  fromSupplier: SupplierRef;
  toSupplier: SupplierRef;
  followers: { grnId: number; grnNo: string }[];
  evidence: Evidence[];
  blocked: string | null;
}

interface ProposalPreview { rows: StrongProposal[]; selectionHash: string; count: number }

interface BulkApplyResult {
  applied: number;
  exceptions: number[];
  movedWithTheirPo: number[];
  documents: { pos: number; grns: number };
}

/** A supplier as planCorrection returns it (a raw database row). */
interface PlanSupplier { id: number | string; supplier_code: string; supplier_name: string; verification_status: Verification }
interface PlanFollower { id: number; grn_no: string; supplier_id: number; status: string }

interface CorrectionPlan {
  document: { id: number; no: string; supplier_id: number; status: string };
  from: PlanSupplier;
  to: PlanSupplier;
  movers: PlanFollower[];
  disagreeing: PlanFollower[];
}

interface CorrectionResult {
  exception: ExceptionRow;
  moved: { poIds: number[]; grnIds: number[]; stockLedgerRows: number; qcInspections: number };
  disagreements: number[];
  emptiedSupplier?: { id: number; verificationStatus: 'MERGED' | 'UNVERIFIED'; mergedIntoSupplierId: number | null };
}

interface ConfirmNewResult {
  supplier: { id: number; supplierCode: string; supplierName: string };
  confirmed: number;
  stillOpen: number;
}

/* ── Words ────────────────────────────────────────────────────────────────────────────────── */

const STATUS_LABEL: Record<string, string> = {
  OPEN: 'Open', CORRECTED: 'Corrected', CONFIRMED_NEW: 'Confirmed as new', DISMISSED: 'Dismissed',
};
const STATUS_TONE: Record<string, Tone> = {
  OPEN: 'attention', CORRECTED: 'success', CONFIRMED_NEW: 'success', DISMISSED: 'closed',
};
const ASSESSMENT_LABEL: Record<string, string> = {
  PROPOSED_STRONG: 'Strong match',
  PROPOSED_SINGLE_SOURCE: 'Likely match (one clue)',
  CONFLICTING_EVIDENCE: 'Conflicting evidence',
  SUPPLIER_MAPPING_UNVERIFIED: 'No match found',
};
const ASSESSMENT_TONE: Record<string, Tone> = {
  PROPOSED_STRONG: 'success', PROPOSED_SINGLE_SOURCE: 'info', CONFLICTING_EVIDENCE: 'danger', SUPPLIER_MAPPING_UNVERIFIED: 'warning',
};
const REASON_LABEL: Record<string, string> = {
  BLANK_SOURCE: 'Supplier left blank',
  NO_MASTER_MATCH: 'Name not in Supplier Master',
  PLACEHOLDER_SUPPLIER: 'Placeholder supplier',
  SOURCE_CHANGED: 'Sheet name changed',
  DOCUMENT_DISAGREES: 'Documents disagree',
};
const SOURCE_LABEL: Record<string, string> = {
  PO_TAB: 'Sheet: Purchase Order tab',
  GRN_TAB: 'Sheet: GRN tab',
  SUPPLIER_MASTER_TAB: 'Sheet: Supplier Master tab',
  ERP_GRN: 'ERP GRN',
  ERP_PO: 'ERP PO',
  HOLDER_NAME: 'Name of the unverified record',
  NAME_KEY: 'Name match',
};
const MATCH_LABEL: Record<string, string> = {
  EXACT: 'Exact name', NORMALISED: 'Same name, written differently', ALIAS: 'Known alias', LOOSE: 'Close spelling',
};
const DETECTED_LABEL: Record<string, string> = { SCAN: 'Scan', SYNC: 'Google sync', MIGRATION: 'Migration' };

const label = (m: Record<string, string>, k: string | null | undefined) => (k ? m[k] ?? k.replace(/_/g, ' ').toLowerCase() : '—');

/** A sync holder's name may carry " [UNV-12]" to keep it unique: not part of the company name. */
const holderName = (name: string) => name.replace(/ \[UNV-[0-9]+\]$/, '');

const docPath = (r: { documentType: DocumentType; poId: number | null; grnId: number | null }) =>
  (r.documentType === 'PO' ? `/purchase-orders/${r.poId}` : `/grn/${r.grnId}`);

function invalidateAll(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: ['supplier-exceptions'] });
  void qc.invalidateQueries({ queryKey: ['suppliers'] });
  void qc.invalidateQueries({ queryKey: ['supplier'] });
}

function VerificationBadge({ status }: { status?: string | null }) {
  if (status === 'VERIFIED') return <Badge tone="success" plain>Verified</Badge>;
  if (status === 'MERGED') return <Badge tone="closed" plain>Merged</Badge>;
  if (status === 'UNVERIFIED') return <Badge tone="warning" plain>Unverified</Badge>;
  return null;
}

function SupplierCell({ s, badge = true }: { s: SupplierRef | null; badge?: boolean }) {
  if (!s) return <span className="cell-muted">—</span>;
  return (
    <div style={{ minWidth: 150, maxWidth: 260 }}>
      <div className="cell-wrap cell-strong">{s.name}</div>
      <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
        <span className="cell-code">{s.code}</span>
        {badge && <VerificationBadge status={s.verificationStatus} />}
      </div>
    </div>
  );
}

const linkStyle = { background: 'none', border: 0, padding: 0, color: 'var(--text-link)', cursor: 'pointer', font: 'inherit' } as const;

/* ── Page ─────────────────────────────────────────────────────────────────────────────────── */

export default function SupplierExceptions() {
  const navigate = useNavigate();
  const { can } = useAuth();
  const canApprove = can('supplier.approve');
  const toast = useToast();
  const qc = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters();

  const [detailId, setDetailId] = useState<number | null>(null);
  const [proposalsOpen, setProposalsOpen] = useState(false);
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);

  // Status: OPEN unless the address says otherwise; ALL = every status.
  const statusParam = (filters.status as string[] | undefined)?.[0] ?? 'OPEN';
  const statusFilter = statusParam === 'ALL' ? undefined : statusParam;
  const supplierParam = (filters.supplier as string | undefined) ?? '';

  const query = qs({
    page: filters.page, pageSize: filters.pageSize, sortBy: filters.sortBy, sortDir: filters.sortDir,
    status: statusFilter, documentType: filters.documentType, assessment: filters.assessment,
    supplier: supplierParam, q: filters.search,
  });

  const list = useQuery({
    queryKey: ['supplier-exceptions', 'list', query],
    queryFn: () => api.getWithMeta<ExceptionRow[], ListMeta>(`/suppliers/exceptions${query}`),
    placeholderData: keepPreviousData,
  });

  const counts = useQuery({
    queryKey: ['supplier-exceptions', 'count'],
    queryFn: () => api.get<UnverifiedCount>('/suppliers/exceptions/unverified-count'),
  });

  const supplierNamed = useSuppliersById(supplierParam ? [supplierParam] : []);
  const namedSupplier = supplierNamed.data?.find((s) => String(s.id) === supplierParam);

  const scan = useMutation({
    mutationFn: () => api.post<ScanResult>('/suppliers/exceptions/scan'),
    onSuccess: (res) => {
      setScanResult(res);
      toast.success('Scan finished', `${count(res.scanned)} document(s) examined, ${count(res.opened)} new exception(s).`);
      invalidateAll(qc);
    },
    onError: (err) => toast.fromError(err, 'The scan did not run'),
  });

  const meta = list.data?.meta;
  const byStatus = meta?.totals?.byStatus ?? meta?.statusCounts;
  const strongOpen = meta?.totals?.byAssessment?.PROPOSED_STRONG;

  const columns: Column<ExceptionRow>[] = [
    {
      key: 'document', header: 'Document', sortKey: 'documentNo', width: '150px',
      render: (r) => (
        <div>
          <Badge tone="neutral" plain dot={false}>{r.documentType}</Badge>{' '}
          <span
            className="cell-code cell-link"
            role="link"
            tabIndex={0}
            onClick={(e) => { e.stopPropagation(); navigate(docPath(r)); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.stopPropagation(); navigate(docPath(r)); } }}
          >
            {r.documentNo}
          </span>
        </div>
      ),
    },
    { key: 'date', header: 'Date', render: (r) => <span className="cell-muted">{r.documentDate ? formatDate(r.documentDate) : '—'}</span> },
    { key: 'docStatus', header: 'Doc status', align: 'center', render: (r) => (r.documentStatus ? <StatusBadge status={r.documentStatus} /> : '—') },
    { key: 'supplier', header: 'Current supplier', sortKey: 'supplier', render: (r) => <SupplierCell s={r.currentSupplier} /> },
    {
      key: 'source', header: 'Name in sheet',
      render: (r) => (r.sourceValue == null
        ? <span className="cell-muted">—</span>
        : r.sourceValue === '' ? <span className="cell-muted">(blank)</span>
          : <span className="cell-wrap" style={{ display: 'block', maxWidth: 220 }}>{r.sourceValue}</span>),
    },
    {
      key: 'assessment', header: 'Assessment', sortKey: 'assessment',
      render: (r) => (
        <div style={{ minWidth: 140 }}>
          <Badge tone={ASSESSMENT_TONE[r.assessment] ?? 'neutral'}>{label(ASSESSMENT_LABEL, r.assessment)}</Badge>
          <div className="cell-muted" style={{ marginTop: 2 }}>{label(REASON_LABEL, r.reason)}</div>
        </div>
      ),
    },
    { key: 'proposed', header: 'Proposed supplier', sortKey: 'proposedSupplier', render: (r) => <SupplierCell s={r.proposedSupplier} /> },
    {
      key: 'resolved', header: 'Resolved to', optional: true,
      render: (r) => (r.resolvedSupplier ? <SupplierCell s={r.resolvedSupplier} badge={false} /> : <span className="cell-muted">—</span>),
    },
    {
      key: 'lastSeen', header: 'Last seen', sortKey: 'lastSeenAt', align: 'right',
      render: (r) => <span className="cell-muted" title={formatDateTime(r.lastSeenAt)}>{relativeTime(r.lastSeenAt)}</span>,
    },
    {
      key: 'status', header: 'Status', sortKey: 'status', align: 'center',
      render: (r) => <Badge tone={STATUS_TONE[r.status] ?? 'neutral'}>{label(STATUS_LABEL, r.status)}</Badge>,
    },
  ];

  const statusTile = (key: string, title: string, tone: 'default' | 'success' | 'warning' | 'danger' | 'info') => (
    <StatTile
      label={title}
      value={byStatus ? count(byStatus[key] ?? 0) : null}
      loading={list.isLoading}
      tone={tone}
      onClick={() => setFilters({ status: [key] })}
      selected={statusParam === key}
    />
  );

  const unverified = counts.data?.unverifiedSuppliers ?? 0;
  const neverScanned = counts.data != null && unverified > 0 && counts.data.openExceptions === 0;

  return (
    <>
      <PageHeader
        title="Supplier Exceptions"
        subtitle="POs and GRNs that sit on a supplier the Supplier Master does not hold"
        breadcrumbs={[{ label: 'Master', to: '/masters/suppliers' }, { label: 'Supplier Exceptions' }]}
        actions={canApprove ? (
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <Button variant="secondary" size="sm" icon={<Sparkles size={13} />} onClick={() => setProposalsOpen(true)}>
              Strong proposals
            </Button>
            <Button variant="primary" size="sm" icon={<ScanSearch size={14} />} loading={scan.isPending} onClick={() => scan.mutate()}>
              Scan documents
            </Button>
          </div>
        ) : undefined}
      />

      <HelpStrip>
        When a Google Sheet PO or GRN named a supplier that is not in the Supplier Master, the sync put it on an
        unverified supplier, and no new PO can be issued on it. For each document: <strong>correct</strong> it to the
        right Supplier Master supplier, <strong>confirm</strong> the supplier as new, or <strong>dismiss</strong> it
        (only when the document is already on a verified supplier).
        {canApprove && (
          <> <strong>Scan documents</strong> finds every PO and GRN on an unverified supplier and records it here; it only
            reads, no document is changed.</>
        )}
      </HelpStrip>

      {neverScanned && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Banner
            tone="warning"
            action={canApprove ? (
              <Button variant="primary" size="sm" icon={<ScanSearch size={13} />} loading={scan.isPending} onClick={() => scan.mutate()}>
                Scan now
              </Button>
            ) : undefined}
          >
            {count(unverified)} supplier(s) are unverified, but no exception is recorded yet.{' '}
            {canApprove ? 'Run a scan to list their POs and GRNs here.' : 'Ask a user who may approve suppliers to run a scan.'}
          </Banner>
        </div>
      )}

      {scanResult && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Banner
            tone={scanResult.sheetError ? 'warning' : 'info'}
            block
            action={<Button variant="ghost" size="sm" title="Hide" onClick={() => setScanResult(null)}><X size={13} /></Button>}
          >
            <div>
              <strong>Scan finished.</strong> {count(scanResult.scanned)} document(s) examined: {count(scanResult.opened)} opened,{' '}
              {count(scanResult.refreshed)} refreshed, {count(scanResult.unchanged)} unchanged, {count(scanResult.kept)} kept as they were.
            </div>
            <div className="cell-muted" style={{ marginTop: 2 }}>
              {Object.entries(scanResult.byAssessment ?? {}).map(([k, n]) => `${label(ASSESSMENT_LABEL, k)}: ${count(n)}`).join(' · ')}
            </div>
            <div className="cell-muted" style={{ marginTop: 2 }}>
              {scanResult.sheetRead ? `Sheet tabs read: ${scanResult.tabsRead.join(', ')}.` : 'Database only: the Google Sheet was not read.'}
              {scanResult.sheetError ? ` ${scanResult.sheetError}` : ''}
            </div>
          </Banner>
        </div>
      )}

      <StatGrid min={150}>
        <StatTile label="Unverified suppliers" value={counts.data ? count(counts.data.unverifiedSuppliers) : null} loading={counts.isLoading} error={counts.error} tone="warning" />
        <StatTile
          label="Open exceptions"
          value={counts.data ? count(counts.data.openExceptions) : null}
          loading={counts.isLoading}
          error={counts.error}
          tone="danger"
          onClick={() => setFilters({ status: undefined })}
          selected={statusParam === 'OPEN'}
        />
        {statusTile('CORRECTED', 'Corrected', 'success')}
        {statusTile('CONFIRMED_NEW', 'Confirmed as new', 'success')}
        {statusTile('DISMISSED', 'Dismissed', 'default')}
        <StatTile
          label="Open strong matches"
          value={strongOpen != null ? count(strongOpen) : null}
          loading={list.isLoading}
          tone="info"
          onClick={() => setFilters({ status: undefined, assessment: filters.assessment === 'PROPOSED_STRONG' ? undefined : 'PROPOSED_STRONG' })}
          selected={filters.assessment === 'PROPOSED_STRONG'}
        />
      </StatGrid>

      {supplierParam && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
          <Chip onRemove={() => setFilters({ supplier: undefined })}>
            Supplier: {namedSupplier ? `${namedSupplier.supplier_name} (${namedSupplier.supplier_code})` : `#${supplierParam}`}
          </Chip>
          {namedSupplier?.verification_status && <VerificationBadge status={namedSupplier.verification_status} />}
          <Button variant="ghost" size="sm" iconRight={<ExternalLink size={12} />} onClick={() => navigate(`/masters/suppliers/${supplierParam}`)}>
            Open in Supplier Master
          </Button>
        </div>
      )}

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="supplier-exceptions"
        search={filters.search as string}
        onSearchChange={(v) => setFilters({ search: v || undefined })}
        searchPlaceholder="Search document, supplier, sheet name…"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={meta}
        onPageChange={(page) => setFilters({ page }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(r) => setDetailId(r.id)}
        selectedKey={detailId}
        emptyTitle={statusParam === 'OPEN' && activeCount === 0 ? 'No open exceptions' : 'Nothing to show'}
        emptyMessage={
          activeCount > 0 ? 'No exception matches these filters.'
            : neverScanned ? 'No exception is recorded yet. A scan lists the POs and GRNs on unverified suppliers.'
              : 'Every PO and GRN is on a Supplier Master supplier.'
        }
        emptyAction={neverScanned && canApprove ? (
          <Button variant="primary" icon={<ScanSearch size={14} />} loading={scan.isPending} onClick={() => scan.mutate()}>Scan documents</Button>
        ) : undefined}
        toolbar={
          <>
            <Select
              className="input-sm" style={{ width: 150, height: 30 }}
              value={statusParam}
              onChange={(e) => setFilters({ status: e.target.value === 'OPEN' ? undefined : [e.target.value] })}
              aria-label="Status filter"
            >
              <option value="OPEN">Open</option>
              <option value="CORRECTED">Corrected</option>
              <option value="CONFIRMED_NEW">Confirmed as new</option>
              <option value="DISMISSED">Dismissed</option>
              <option value="ALL">All statuses</option>
            </Select>
            <Select
              className="input-sm" style={{ width: 120, height: 30 }}
              value={(filters.documentType as string) ?? ''}
              onChange={(e) => setFilters({ documentType: e.target.value || undefined })}
              aria-label="Document type filter"
            >
              <option value="">POs and GRNs</option>
              <option value="PO">POs only</option>
              <option value="GRN">GRNs only</option>
            </Select>
            <Select
              className="input-sm" style={{ width: 190, height: 30 }}
              value={(filters.assessment as string) ?? ''}
              onChange={(e) => setFilters({ assessment: e.target.value || undefined })}
              aria-label="Assessment filter"
            >
              <option value="">All assessments</option>
              {Object.entries(ASSESSMENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </>
        }
      />

      {activeCount > 0 && (
        <div style={{ marginTop: 8, textAlign: 'right' }}>
          <Button variant="ghost" size="sm" onClick={() => clearFilters()}>Clear filters</Button>
        </div>
      )}

      {detailId !== null && (
        <ExceptionDrawer
          key={detailId}
          id={detailId}
          canApprove={canApprove}
          onClose={() => setDetailId(null)}
          onOpenOther={(id) => setDetailId(id)}
        />
      )}

      {proposalsOpen && <ProposalsModal onClose={() => setProposalsOpen(false)} />}
    </>
  );
}

/* ── Detail drawer ────────────────────────────────────────────────────────────────────────── */

type Mode = 'none' | 'correct' | 'confirm' | 'dismiss';

function ExceptionDrawer({
  id, canApprove, onClose, onOpenOther,
}: { id: number; canApprove: boolean; onClose: () => void; onOpenOther: (id: number) => void }) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<Mode>('none');
  const [busy, setBusy] = useState(false);
  const detail = useQuery({
    queryKey: ['supplier-exceptions', 'detail', id],
    queryFn: () => api.get<ExceptionDetail>(`/suppliers/exceptions/${id}`),
    staleTime: 0,
  });
  const d = detail.data;
  const open = d?.status === 'OPEN';
  const cur = d?.currentSupplier;

  return (
    <Drawer
      open
      onClose={onClose}
      busy={busy}
      wide
      title={d ? `${d.documentType} ${d.documentNo}` : 'Supplier exception'}
      subtitle={d ? `Exception #${d.id} · ${label(STATUS_LABEL, d.status)} · ${label(ASSESSMENT_LABEL, d.assessment)}` : undefined}
    >
      {detail.isLoading ? <LoadingBlock /> : detail.error ? (
        <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      ) : d && cur ? (
        <div className="stack" style={{ gap: 'var(--sp-6)' }}>
          <div>
            <SectionTitle
              action={(
                <Button variant="ghost" size="sm" iconRight={<ExternalLink size={12} />} onClick={() => navigate(docPath(d))}>
                  Open {d.documentType}
                </Button>
              )}
            >
              Document
            </SectionTitle>
            <DetailGrid cols={3}>
              <DetailItem label="Document" mono>{d.documentType} {d.documentNo}</DetailItem>
              <DetailItem label="Date">{d.documentDate ? formatDate(d.documentDate) : '—'}</DetailItem>
              <DetailItem label="Document status">{d.documentStatus ? <StatusBadge status={d.documentStatus} /> : '—'}</DetailItem>
              <DetailItem label="Current supplier">
                <div>{cur.name}</div>
                <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                  <span className="cell-code">{cur.code}</span><VerificationBadge status={cur.verificationStatus} />
                  <button type="button" style={linkStyle} onClick={() => navigate(`/masters/suppliers/${cur.id}`)}>Supplier Master</button>
                </div>
              </DetailItem>
              <DetailItem label="Name in sheet">
                {d.sourceValue == null ? '—' : d.sourceValue === '' ? '(blank)' : d.sourceValue}
              </DetailItem>
              <DetailItem label="Proposed supplier">
                {d.proposedSupplier ? (
                  <>
                    <div>{d.proposedSupplier.name}</div>
                    <div className="row" style={{ gap: 4 }}><span className="cell-code">{d.proposedSupplier.code}</span><VerificationBadge status={d.proposedSupplier.verificationStatus} /></div>
                  </>
                ) : '—'}
              </DetailItem>
              <DetailItem label="Assessment">
                <Badge tone={ASSESSMENT_TONE[d.assessment] ?? 'neutral'}>{label(ASSESSMENT_LABEL, d.assessment)}</Badge>
              </DetailItem>
              <DetailItem label="Reason">{label(REASON_LABEL, d.reason)}</DetailItem>
              <DetailItem label="Status">
                <Badge tone={STATUS_TONE[d.status] ?? 'neutral'}>{label(STATUS_LABEL, d.status)}</Badge>
              </DetailItem>
              {d.originalSupplier.id !== cur.id && (
                <DetailItem label="Supplier when recorded">{d.originalSupplier.name} ({d.originalSupplier.code})</DetailItem>
              )}
              <DetailItem label="Found by">{label(DETECTED_LABEL, d.detectedBy)}</DetailItem>
              <DetailItem label="First seen">{formatDateTime(d.firstSeenAt)}</DetailItem>
              <DetailItem label="Last seen">{formatDateTime(d.lastSeenAt)}</DetailItem>
              {d.status !== 'OPEN' && (
                <>
                  <DetailItem label="Resolved to">{d.resolvedSupplier ? `${d.resolvedSupplier.name} (${d.resolvedSupplier.code})` : '—'}</DetailItem>
                  <DetailItem label="Resolved by">{text(d.resolvedBy?.name)}{d.resolvedAt ? ` · ${formatDateTime(d.resolvedAt)}` : ''}</DetailItem>
                  <div style={{ gridColumn: '1 / -1' }}><DetailItem label="Note">{text(d.resolutionNote)}</DetailItem></div>
                </>
              )}
            </DetailGrid>
          </div>

          {canApprove && open && (
            <div>
              <SectionTitle>Resolve</SectionTitle>
              {mode === 'none' && (
                <div className="stack" style={{ gap: 'var(--sp-2)' }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <Button variant="primary" size="sm" icon={<ArrowRight size={13} />} onClick={() => setMode('correct')}>
                      Correct to a Supplier Master supplier
                    </Button>
                    {cur.verificationStatus === 'UNVERIFIED' && (
                      <Button variant="secondary" size="sm" icon={<UserPlus size={13} />} onClick={() => setMode('confirm')}>
                        Confirm as a new supplier
                      </Button>
                    )}
                    <Button
                      variant="secondary" size="sm" icon={<Ban size={13} />}
                      disabled={cur.verificationStatus !== 'VERIFIED'}
                      title={cur.verificationStatus !== 'VERIFIED' ? 'Only when the document is already on a verified supplier' : undefined}
                      onClick={() => setMode('dismiss')}
                    >
                      Dismiss
                    </Button>
                  </div>
                  {cur.verificationStatus !== 'VERIFIED' && (
                    <div className="cell-muted">Dismiss is possible only when the document is already on a verified supplier.</div>
                  )}
                </div>
              )}
              {mode === 'correct' && <CorrectPanel ex={d} onBusy={setBusy} onCancel={() => setMode('none')} onDone={onClose} />}
              {mode === 'confirm' && <ConfirmNewPanel ex={d} onBusy={setBusy} onCancel={() => setMode('none')} onDone={onClose} />}
              {mode === 'dismiss' && <DismissPanel ex={d} onBusy={setBusy} onCancel={() => setMode('none')} onDone={onClose} />}
            </div>
          )}

          <div>
            <SectionTitle>Evidence ({d.evidence.length})</SectionTitle>
            {d.evidence.length === 0 ? (
              <div className="cell-muted">No evidence was recorded for this document.</div>
            ) : (
              <EvidenceList items={d.evidence} />
            )}
          </div>

          {d.documentType === 'PO' && (
            <LinkedTable
              title="GRNs of this PO"
              empty="No GRN has been made against this PO."
              rows={d.linkedGrns.map((g) => ({ ...g, no: g.grnNo, date: g.grnDate, path: `/grn/${g.id}` }))}
              onOpen={(p) => navigate(p)}
              onOpenException={onOpenOther}
              currentId={d.id}
            />
          )}
          {d.documentType === 'GRN' && (
            <LinkedTable
              title="POs this GRN receives against"
              empty="This GRN is not linked to an ERP PO."
              rows={d.linkedPos.map((p) => ({ ...p, no: p.poNo, date: p.poDate, path: `/purchase-orders/${p.id}` }))}
              onOpen={(p) => navigate(p)}
              onOpenException={onOpenOther}
              currentId={d.id}
            />
          )}

          {d.history.length > 0 && (
            <div>
              <SectionTitle>Earlier exceptions on this document</SectionTitle>
              <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                <table className="table table-compact">
                  <thead>
                    <tr><th>#</th><th>Status</th><th>Assessment</th><th>Resolved to</th><th>Note</th><th>When</th></tr>
                  </thead>
                  <tbody>
                    {d.history.map((h) => (
                      <tr key={h.id} className="clickable" onClick={() => onOpenOther(h.id)}>
                        <td className="cell-code">{h.id}</td>
                        <td><Badge tone={STATUS_TONE[h.status] ?? 'neutral'} plain>{label(STATUS_LABEL, h.status)}</Badge></td>
                        <td>{label(ASSESSMENT_LABEL, h.assessment)}</td>
                        <td>{h.resolvedSupplier ? `${h.resolvedSupplier.name} (${h.resolvedSupplier.code})` : '—'}</td>
                        <td><span className="cell-wrap" style={{ display: 'block', maxWidth: 260 }}>{text(h.resolutionNote)}</span></td>
                        <td className="cell-muted">{formatDateTime(h.resolvedAt ?? h.lastSeenAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </Drawer>
  );
}

function EvidenceList({ items }: { items: Evidence[] }) {
  return (
    <div className="stack" style={{ gap: 'var(--sp-2)' }}>
      {items.map((e, i) => {
        const rows = e.rows?.length ? `row ${e.rows.join(', ')}` : e.row ? `row ${e.row}` : null;
        const where = [e.ref, rows].filter(Boolean).join(' · ');
        return (
          <div key={i} style={{ padding: 'var(--sp-2) var(--sp-3)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', background: 'var(--surface-2)' }}>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <Badge tone="info" plain>{label(SOURCE_LABEL, e.source)}</Badge>
              {e.matchKind && <Badge tone="neutral" plain>{label(MATCH_LABEL, e.matchKind)}</Badge>}
              {e.supplierName && (
                <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-2)' }}>
                  points to <strong>{e.supplierName}</strong>{e.supplierCode ? ` (${e.supplierCode})` : ''}
                </span>
              )}
            </div>
            {e.note && <div style={{ marginTop: 4, fontSize: 'var(--fs-13)', color: 'var(--text-1)' }}>{e.note}</div>}
            {(where || e.value) && (
              <div className="cell-muted" style={{ marginTop: 2, overflowWrap: 'anywhere' }}>
                {where}{where && e.value ? ' · ' : ''}{e.value ? `value "${e.value}"` : ''}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function LinkedTable({
  title, empty, rows, onOpen, onOpenException, currentId,
}: {
  title: string;
  empty: string;
  rows: (LinkedDoc & { no: string; date: string | null; path: string })[];
  onOpen: (path: string) => void;
  onOpenException: (id: number) => void;
  currentId: number;
}) {
  return (
    <div>
      <SectionTitle>{title}</SectionTitle>
      {rows.length === 0 ? <div className="cell-muted">{empty}</div> : (
        <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
          <table className="table table-compact">
            <thead>
              <tr><th>No</th><th>Date</th><th>Status</th><th>Supplier</th><th>Open exception</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td><button type="button" className="cell-code" style={linkStyle} onClick={() => onOpen(r.path)}>{r.no}</button></td>
                  <td className="cell-muted">{r.date ? formatDate(r.date) : '—'}</td>
                  <td><StatusBadge status={r.status} /></td>
                  <td>
                    <div className="cell-wrap" style={{ maxWidth: 240 }}>{r.supplierName}</div>
                    <div className="row" style={{ gap: 4 }}><span className="cell-code">{r.supplierCode}</span><VerificationBadge status={r.supplierVerification} /></div>
                  </td>
                  <td>
                    {r.openExceptionId == null ? <span className="cell-muted">None</span>
                      : r.openExceptionId === currentId ? <span className="cell-muted">#{r.openExceptionId} (this one)</span>
                        : <button type="button" style={linkStyle} onClick={() => onOpenException(r.openExceptionId!)}>#{r.openExceptionId}</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ── Correct: plan first, then a note, then the correction ────────────────────────────────── */

const planName = (s: PlanSupplier) => `${s.supplier_name} (${s.supplier_code})`;

function CorrectPanel({
  ex, onBusy, onCancel, onDone,
}: { ex: ExceptionDetail; onBusy: (b: boolean) => void; onCancel: () => void; onDone: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const prefill = ex.proposedSupplier?.verificationStatus === 'VERIFIED' ? ex.proposedSupplier : null;
  const [targetId, setTargetId] = useState<number | null>(prefill?.id ?? null);
  const [targetName, setTargetName] = useState<string | undefined>(prefill?.name);
  const [plan, setPlan] = useState<CorrectionPlan | null>(null);
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const planM = useMutation({
    mutationFn: (target: number) => api.post<CorrectionPlan>(`/suppliers/exceptions/${ex.id}/plan`, {
      targetSupplierId: target, expectedOriginalSupplierId: ex.currentSupplier.id,
    }),
    onSuccess: (p) => { setPlan(p); setErrors({}); },
    onError: (err) => { setPlan(null); if (err instanceof ApiError) setErrors(err.fieldErrors); toast.fromError(err, 'The correction could not be planned'); },
  });

  const correctM = useMutation({
    mutationFn: (p: CorrectionPlan) => api.post<CorrectionResult>(`/suppliers/exceptions/${ex.id}/correct`, {
      targetSupplierId: Number(p.to.id), expectedOriginalSupplierId: ex.currentSupplier.id, note: note.trim(),
    }),
    onSuccess: (res, p) => {
      const bits = [
        `${ex.documentType} ${ex.documentNo} is now on ${planName(p.to)}.`,
        res.moved.grnIds.length > 0 && ex.documentType === 'PO' ? `${res.moved.grnIds.length} GRN(s) moved with it.` : '',
        res.disagreements.length > 0 ? `${res.disagreements.length} GRN(s) on another supplier stay open for review.` : '',
        res.emptiedSupplier
          ? `${planName(p.from)} has no document left and is now inactive${res.emptiedSupplier.verificationStatus === 'MERGED' ? ' (merged into the new supplier)' : ''}.`
          : '',
      ].filter(Boolean).join(' ');
      toast.success('Supplier corrected', bits);
      invalidateAll(qc);
      onDone();
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors);
      toast.fromError(err, 'The supplier was not corrected');
      // The document or exception may have changed meanwhile: plan again before trying.
      if (err instanceof ApiError && err.status === 409) { setPlan(null); invalidateAll(qc); }
    },
  });

  useEffect(() => { onBusy(correctM.isPending); }, [correctM.isPending, onBusy]);

  const planned = plan != null && targetId != null && Number(plan.to.id) === targetId;
  const noteMissing = !note.trim();

  return (
    <div className="stack" style={{ gap: 'var(--sp-3)' }}>
      <Field
        label="Supplier Master supplier"
        required
        error={errors.targetSupplierId}
        hint={prefill ? 'Filled in with the proposed supplier. Change it if it is wrong.' : 'Only verified, active suppliers are listed.'}
      >
        <SupplierSelect
          value={targetId}
          selectedName={targetName}
          verifiedOnly
          placeholder="Type the supplier name…"
          onChange={(sid, s) => { setTargetId(sid); setTargetName(s?.supplier_name); setPlan(null); }}
        />
      </Field>

      {!planned && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <Button variant="primary" size="sm" disabled={targetId == null} loading={planM.isPending} onClick={() => targetId != null && planM.mutate(targetId)}>
            Check what will change
          </Button>
          <Button variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
        </div>
      )}

      {planned && plan && (
        <>
          <HelpStrip tone={plan.disagreeing.length > 0 ? 'warning' : 'info'}>
            <div>
              <strong>{ex.documentType} {plan.document.no}</strong> moves from <strong>{planName(plan.from)}</strong> to{' '}
              <strong>{planName(plan.to)}</strong>.
            </div>
            {ex.documentType === 'PO' && (
              <div>
                {plan.movers.length > 0
                  ? <>GRNs on the same supplier move with it: {plan.movers.map((g) => g.grn_no).join(', ')}.</>
                  : 'No GRN moves with it.'}
              </div>
            )}
            {(ex.documentType === 'GRN' || plan.movers.length > 0) && (
              <div>The stock ledger entries and QC inspections of the GRN(s) that move follow them.</div>
            )}
            {plan.disagreeing.length > 0 && (
              <div>
                These GRNs of the PO are on another supplier and stay where they are; each gets an exception to review:{' '}
                {plan.disagreeing.map((g) => g.grn_no).join(', ')}.
              </div>
            )}
            {plan.from.verification_status === 'UNVERIFIED' && (
              <div>
                If {planName(plan.from)} is left with no PO, GRN or indent, it becomes inactive (kept as an alias of the
                supplier its documents went to). Every change is recorded in the audit log.
              </div>
            )}
          </HelpStrip>
          <Field label="Note" required error={errors.note} hint="Why this is the right supplier. Recorded in the audit log.">
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} placeholder="e.g. Same company: GSTIN on the bill matches" />
          </Field>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <Button
              variant="primary" size="sm" icon={<UserCheck size={13} />}
              disabled={noteMissing} loading={correctM.isPending}
              onClick={() => correctM.mutate(plan)}
            >
              Correct supplier
            </Button>
            <Button variant="ghost" size="sm" disabled={correctM.isPending} onClick={onCancel}>Cancel</Button>
          </div>
        </>
      )}
    </div>
  );
}

/* ── Confirm the holder as a new Supplier Master supplier ─────────────────────────────────── */

interface ConfirmForm {
  supplierName: string; gstNo: string; gstExemptReason: string; address: string; city: string; state: string;
  pinCode: string; country: string; mobileNo: string; email: string; contactPerson: string; paymentTerms: string;
  currencyCode: string; notes: string; note: string;
}

const PLACEHOLDER_ORIGINS = new Set(['SYNC_BLANK', 'IMPORT_PLACEHOLDER']);

function ConfirmNewPanel({
  ex, onBusy, onCancel, onDone,
}: { ex: ExceptionDetail; onBusy: (b: boolean) => void; onCancel: () => void; onDone: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const holder = ex.currentSupplier;
  const profile = useQuery({
    queryKey: ['supplier-exceptions', 'holder-profile', holder.id],
    queryFn: () => api.get<SupplierProfile & { pinCode?: string }>(`/suppliers/${holder.id}/profile`),
    staleTime: 0,
  });
  const [form, setForm] = useState<ConfirmForm>({
    supplierName: holderName(holder.name), gstNo: '', gstExemptReason: '', address: '', city: '', state: '',
    pinCode: '', country: 'India', mobileNo: '', email: '', contactPerson: '', paymentTerms: '', currencyCode: 'INR',
    notes: '', note: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [filled, setFilled] = useState(false);

  // Anything the holder already knows (the sync rarely knows more than the name).
  useEffect(() => {
    const p = profile.data;
    if (!p || filled) return;
    setFilled(true);
    setForm((f) => ({
      ...f,
      supplierName: holderName(p.supplierName || f.supplierName),
      gstNo: p.gstNo ?? '', address: p.address ?? '', city: p.city ?? '', state: p.state ?? '',
      pinCode: p.pinCode ?? '', country: p.country || 'India', mobileNo: p.mobileNo ?? '', email: p.email ?? '',
      contactPerson: p.contactPerson ?? '', paymentTerms: p.paymentTerms ?? '', currencyCode: p.currencyCode || 'INR',
    }));
  }, [profile.data, filled]);

  const confirm = useMutation({
    // The route's :id is the SUPPLIER to confirm (backend confirmNewSupplier(tx, supplierId, …)),
    // not the exception id: every open exception on that supplier is settled by it.
    mutationFn: (f: ConfirmForm) => api.post<ConfirmNewResult>(`/suppliers/exceptions/${holder.id}/confirm-new`, {
      supplierName: f.supplierName.trim(), gstNo: f.gstNo.trim().toUpperCase(),
      ...(f.gstExemptReason.trim() ? { gstExemptReason: f.gstExemptReason.trim() } : {}),
      address: f.address, city: f.city, state: f.state, pinCode: f.pinCode, country: f.country || 'India',
      mobileNo: f.mobileNo, email: f.email, contactPerson: f.contactPerson, paymentTerms: f.paymentTerms,
      currencyCode: f.currencyCode || 'INR', notes: f.notes, note: f.note.trim(),
    }),
    onSuccess: (res) => {
      toast.success(
        'Supplier confirmed',
        `${res.supplier.supplierName} is now Supplier Master supplier ${res.supplier.supplierCode}. ` +
          `${res.confirmed} document(s) confirmed${res.stillOpen > 0 ? `; ${res.stillOpen} stay open because other evidence names another supplier` : ''}.`,
      );
      invalidateAll(qc);
      onDone();
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors);
      toast.fromError(err, 'The supplier was not confirmed');
    },
  });

  useEffect(() => { onBusy(confirm.isPending); }, [confirm.isPending, onBusy]);

  const set = (k: keyof ConfirmForm) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const placeholder = profile.data?.origin != null && PLACEHOLDER_ORIGINS.has(profile.data.origin);

  const submit = () => {
    const local: Record<string, string> = {};
    if (!form.supplierName.trim()) local.supplierName = 'Company name is required.';
    if (!form.gstNo.trim() && !form.gstExemptReason.trim()) local.gstNo = 'Enter the GSTIN, or a reason it has none.';
    if (!form.note.trim()) local.note = 'Confirmation note is required.';
    setErrors(local);
    if (Object.keys(local).length === 0) confirm.mutate(form);
  };

  if (profile.isLoading) return <LoadingBlock height={120} />;
  if (placeholder) {
    return (
      <div className="stack" style={{ gap: 'var(--sp-3)' }}>
        <HelpStrip tone="warning">
          {holder.name} ({holder.code}) is a placeholder, not a company, so it cannot be confirmed as a supplier.
          Correct each of its documents to the real supplier instead.
        </HelpStrip>
        <div><Button variant="ghost" size="sm" onClick={onCancel}>Back</Button></div>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 'var(--sp-3)' }}>
      <HelpStrip tone="warning">
        This makes <strong>{holder.code}</strong> a verified Supplier Master supplier with a new SUP code. It confirms the
        supplier itself, so every open exception on it is settled, except documents whose evidence names another supplier.
        Do this only for a genuine supplier that is missing from the Supplier Master; if it is an existing supplier written
        differently, use <strong>Correct</strong> instead.
      </HelpStrip>
      <div className="form-grid">
        <Field label="Company name" required error={errors.supplierName} span="full">
          <Input value={form.supplierName} onChange={set('supplierName')} invalid={Boolean(errors.supplierName)} maxLength={200} />
        </Field>
        <Field label="GSTIN" error={errors.gstNo} hint="15-character GSTIN">
          <Input
            value={form.gstNo}
            onChange={(e) => setForm((f) => ({ ...f, gstNo: e.target.value.toUpperCase() }))}
            invalid={Boolean(errors.gstNo)} maxLength={15} style={{ fontFamily: 'var(--font-mono)' }} placeholder="27AAACP1234F1Z5"
          />
        </Field>
        <Field label="No GSTIN? Reason" error={errors.gstExemptReason} hint="Only for an unregistered supplier">
          <Input value={form.gstExemptReason} onChange={set('gstExemptReason')} placeholder="e.g. Unregistered small vendor" />
        </Field>
        <Field label="Address" error={errors.address} span="full">
          <Textarea value={form.address} onChange={set('address')} rows={2} />
        </Field>
        <Field label="City" error={errors.city}><Input value={form.city} onChange={set('city')} /></Field>
        <Field label="State" error={errors.state}><Input value={form.state} onChange={set('state')} /></Field>
        <Field label="PIN code" error={errors.pinCode}><Input value={form.pinCode} onChange={set('pinCode')} inputMode="numeric" maxLength={10} /></Field>
        <Field label="Country" error={errors.country}><Input value={form.country} onChange={set('country')} /></Field>
        <Field label="Mobile number" error={errors.mobileNo}><Input value={form.mobileNo} onChange={set('mobileNo')} type="tel" maxLength={30} /></Field>
        <Field label="Email address" error={errors.email}><Input value={form.email} onChange={set('email')} type="email" maxLength={200} /></Field>
        <Field label="Contact person" error={errors.contactPerson}><Input value={form.contactPerson} onChange={set('contactPerson')} /></Field>
        <Field label="Payment terms" error={errors.paymentTerms}><Input value={form.paymentTerms} onChange={set('paymentTerms')} /></Field>
        <Field label="Supplier notes" error={errors.notes} span="full" hint="Optional. Other details can be added later in Supplier Master.">
          <Textarea value={form.notes} onChange={set('notes')} rows={2} />
        </Field>
        <Field label="Confirmation note" required error={errors.note} span="full" hint="Why this is a genuine new supplier. Recorded in the audit log.">
          <Textarea value={form.note} onChange={set('note')} rows={2} maxLength={500} invalid={Boolean(errors.note)} />
        </Field>
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <Button variant="primary" size="sm" icon={<UserPlus size={13} />} loading={confirm.isPending} onClick={submit}>
          Confirm as new supplier
        </Button>
        <Button variant="ghost" size="sm" disabled={confirm.isPending} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

/* ── Dismiss ──────────────────────────────────────────────────────────────────────────────── */

function DismissPanel({
  ex, onBusy, onCancel, onDone,
}: { ex: ExceptionDetail; onBusy: (b: boolean) => void; onCancel: () => void; onDone: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | undefined>();
  const dismiss = useMutation({
    mutationFn: (n: string) => api.post<ExceptionRow>(`/suppliers/exceptions/${ex.id}/dismiss`, { note: n }),
    onSuccess: () => {
      toast.success('Exception dismissed', `${ex.documentType} ${ex.documentNo} stays on ${ex.currentSupplier.name}.`);
      invalidateAll(qc);
      onDone();
    },
    onError: (err) => {
      if (err instanceof ApiError) setError(err.fieldErrors.note);
      toast.fromError(err, 'The exception was not dismissed');
    },
  });
  useEffect(() => { onBusy(dismiss.isPending); }, [dismiss.isPending, onBusy]);

  return (
    <div className="stack" style={{ gap: 'var(--sp-3)' }}>
      <div className="cell-muted">
        {ex.documentType} {ex.documentNo} stays on {ex.currentSupplier.name} ({ex.currentSupplier.code}). Nothing on the document changes.
      </div>
      <Field label="Reason (optional)" error={error} hint="Optional — recorded in the audit log if entered.">
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} placeholder="Optional — reason for dismissal" />
      </Field>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <Button variant="danger" size="sm" icon={<Ban size={13} />} loading={dismiss.isPending} onClick={() => dismiss.mutate(note.trim())}>
          Dismiss exception
        </Button>
        <Button variant="ghost" size="sm" disabled={dismiss.isPending} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

/* ── Strong proposals: preview, pick, apply with the preview's hash ───────────────────────── */

function ProposalsModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const preview = useQuery({
    queryKey: ['supplier-exceptions', 'proposals'],
    queryFn: () => api.get<ProposalPreview>('/suppliers/exceptions/preview-proposals'),
    staleTime: 0,
  });
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [note, setNote] = useState('');
  const [result, setResult] = useState<BulkApplyResult | null>(null);

  const rows = useMemo(() => preview.data?.rows ?? [], [preview.data]);
  const applicable = useMemo(() => rows.filter((r) => !r.blocked).map((r) => r.exceptionId), [rows]);
  // A new preview may have dropped rows: keep only the ticks that are still offered.
  useEffect(() => {
    setSelected((prev) => new Set([...prev].filter((id) => applicable.includes(id))));
  }, [applicable]);

  const apply = useMutation({
    mutationFn: (body: { exceptionIds: number[]; selectionHash: string; note: string }) =>
      api.post<BulkApplyResult>('/suppliers/exceptions/apply-proposals', body),
    onSuccess: (res) => {
      setResult(res);
      setSelected(new Set());
      toast.success('Strong proposals applied', `${res.applied} exception(s) corrected: ${res.documents.pos} PO(s), ${res.documents.grns} GRN(s).`);
      invalidateAll(qc);
    },
    onError: (err) => {
      toast.fromError(err, 'Nothing was applied');
      if (err instanceof ApiError && err.status === 409) void preview.refetch();
    },
  });

  const allTicked = applicable.length > 0 && applicable.every((id) => selected.has(id));
  const toggle = (id: number) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const go = (path: string) => { onClose(); navigate(path); };

  return (
    <Modal
      open
      onClose={onClose}
      busy={apply.isPending}
      size="xl"
      title="Strong proposals"
      subtitle="Open exceptions where the evidence points to exactly one Supplier Master supplier"
      footer={(
        <div className="stack" style={{ gap: 'var(--sp-2)', width: '100%' }}>
          <Field label="Note" required hint="Recorded on every correction in the audit log.">
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="e.g. Same companies, names written differently in the sheet" />
          </Field>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={onClose} disabled={apply.isPending}>Close</Button>
            <Button
              variant="primary"
              icon={<UserCheck size={14} />}
              disabled={selected.size === 0 || !note.trim() || !preview.data}
              loading={apply.isPending}
              onClick={() => preview.data && apply.mutate({
                exceptionIds: [...selected], selectionHash: preview.data.selectionHash, note: note.trim(),
              })}
            >
              Apply selected ({selected.size})
            </Button>
          </div>
        </div>
      )}
    >
      {result && (
        <div style={{ marginBottom: 'var(--sp-3)' }}>
          <HelpStrip tone="success">
            {result.applied} exception(s) corrected ({result.documents.pos} PO(s), {result.documents.grns} GRN(s) moved).
            {result.movedWithTheirPo.length > 0 && ` ${result.movedWithTheirPo.length} had already moved with their PO.`}
          </HelpStrip>
        </div>
      )}
      {preview.isLoading ? <LoadingBlock /> : preview.error ? (
        <ErrorState error={preview.error} onRetry={() => void preview.refetch()} />
      ) : rows.length === 0 ? (
        <div className="cell-muted" style={{ padding: 'var(--sp-4)', textAlign: 'center' }}>
          No strong proposal is waiting. Run a scan to look again, or resolve the exceptions one by one.
        </div>
      ) : (
        <div className="stack" style={{ gap: 'var(--sp-3)' }}>
          <HelpStrip>
            Each ticked document is moved to the proposed supplier, with the GRNs that follow it, exactly as a single
            correction would. A row marked blocked must be corrected on its own.
          </HelpStrip>
          <Checkbox
            label={`Select all that can be applied (${applicable.length} of ${rows.length})`}
            checked={allTicked}
            disabled={applicable.length === 0}
            onChange={(v) => setSelected(v ? new Set(applicable) : new Set())}
          />
          <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', maxHeight: '50vh' }}>
            <table className="table table-compact">
              <thead>
                <tr><th aria-label="Select" /><th>Document</th><th>Now on</th><th>Proposed supplier</th><th>Moves with it</th><th>Evidence</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.exceptionId}>
                    <td>
                      <input
                        type="checkbox" className="checkbox" aria-label={`Select ${r.documentType} ${r.documentNo}`}
                        checked={selected.has(r.exceptionId)} disabled={Boolean(r.blocked)}
                        onChange={() => toggle(r.exceptionId)}
                      />
                    </td>
                    <td>
                      <Badge tone="neutral" plain dot={false}>{r.documentType}</Badge>{' '}
                      <button
                        type="button" className="cell-code" style={linkStyle}
                        onClick={() => go(r.documentType === 'PO' ? `/purchase-orders/${r.documentId}` : `/grn/${r.documentId}`)}
                      >
                        {r.documentNo}
                      </button>
                      {r.blocked && <div><Badge tone="danger" plain>Blocked</Badge> <span className="cell-muted">{r.blocked}</span></div>}
                    </td>
                    <td><SupplierCell s={{ ...r.fromSupplier, verificationStatus: undefined }} badge={false} /></td>
                    <td><SupplierCell s={r.toSupplier} badge={false} /></td>
                    <td className="cell-muted">{r.followers.length ? r.followers.map((f) => f.grnNo).join(', ') : '—'}</td>
                    <td>
                      <div className="cell-wrap" style={{ maxWidth: 320, fontSize: 'var(--fs-12)' }}>
                        {r.evidence.map((e) => e.note).filter(Boolean).slice(0, 3).map((n, i) => <div key={i}>{n}</div>)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Modal>
  );
}

