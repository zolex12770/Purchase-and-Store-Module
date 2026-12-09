/**
 * Document History (migration 069): the append-only record of every indent, PO, GRN,
 * requisition, issue slip, direct issue and Job Work entry, at document and line level,
 * written by the database itself. Read-only: nothing on this screen can change it.
 *
 * Filters are sent to the server (module, document no, item, done by, requested by,
 * status, action, source, level, date range, search); the list is paged there and the
 * Excel copy is built there from the same filters. Without a document, item or date
 * filter the list covers the last 30 days, and says so.
 */
import { useMemo, useState } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { History, RotateCcw, Download } from 'lucide-react';
import { api, qs, downloadFile, type PageMeta } from '../lib/api';
import { PageHeader } from '../layout/AppShell';
import { DateRangeFilter } from '../components/FilterBar';
import { DataTable, type Column } from '../components/DataTable';
import { Banner, Button, Card, CardBody, Field, Input, Select, Badge, Modal } from '../components/ui';
import { useToast } from '../components/Toast';
import { formatDateTime, qty } from '../lib/format';
import { FyBadge } from '../components/FyBadge';

export interface HistoryRow {
  id: number;
  occurred_at: string;
  module: string;
  document_type: string;
  document_id?: number | null;
  document_no: string | null;
  /** p8: the Indent / PO / GRN's financial year (numbers restart every 1 April). */
  financial_year?: string | null;
  related_document_no: string | null;
  level: 'DOCUMENT' | 'LINE';
  line_no: number | null;
  line_ref: string | null;
  item_code: string | null;
  item_description: string | null;
  action: string;
  previous_status: string | null;
  new_status: string | null;
  qty_label: string | null;
  previous_qty: string | null;
  new_qty: string | null;
  actor_name: string;
  requested_by: string | null;
  reason: string | null;
  source: string;
  changed_fields: string[] | null;
}

interface HistoryMeta extends PageMeta {
  totalCapped?: boolean;
  windowFrom?: string | null;
  historyStartedAt?: string | null;
}

interface MetaInfo {
  modules: { value: string; label: string }[];
  exportModules: string[];
  actions: string[];
  sources: string[];
  historyStartedAt: string | null;
  defaultWindowDays: number;
  canSeeAuditLog: boolean;
}

/** The filters this screen sends, as URL parameters (so a filtered view is a shareable link). */
export const HISTORY_FILTER_KEYS = [
  'module', 'documentNo', 'itemCode', 'employee', 'requester', 'status', 'action', 'source', 'level', 'dateFrom', 'dateTo', 'search',
] as const;

const SOURCE_LABEL: Record<string, string> = {
  ERP: 'ERP', GOOGLE_SHEET: 'Google Sheet import', GOOGLE_DB: 'Google DB replica', AUTOMATED: 'Automated', SYSTEM: 'System',
};

const ACTION_TONE: Record<string, 'success' | 'danger' | 'warning' | 'info' | 'neutral'> = {
  CREATE: 'info', APPROVE: 'success', ISSUE: 'success', RECEIVE: 'success', POST: 'success', COMPLETE: 'success',
  REJECT: 'danger', CANCEL: 'danger', REVERSE: 'danger', DELETE: 'danger',
  CLOSE: 'warning', SHORT_CLOSE: 'warning', RETURN: 'warning', REOPEN: 'info', EDIT: 'neutral', SUBMIT: 'info',
};

const words = (s: string | null | undefined) => (s ? s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : '');

/** A quantity change as the screen shows it: "10 → 12", "+10", "-5", or blank. */
export function qtyChange(prev: string | null, next: string | null): string {
  if (prev == null && next == null) return '';
  if (prev == null) return qty(next);
  if (next == null) return `${qty(prev)} → –`;
  return `${qty(prev)} → ${qty(next)}`;
}

export default function HistoryPage() {
  const [params, setParams] = useSearchParams();
  const toast = useToast();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sortBy, setSortBy] = useState<string>('occurredAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  // p8: the row's document by id (its number names one document per FY), with the number for the title.
  const [auditDoc, setAuditDoc] = useState<{ documentNo: string; module: string; documentId: number | null } | null>(null);

  const filters = useMemo(() => {
    const out: Record<string, string> = {};
    for (const k of HISTORY_FILTER_KEYS) {
      const v = params.get(k);
      if (v) out[k] = v;
    }
    return out;
  }, [params]);
  const [draft, setDraft] = useState<Record<string, string>>(filters);

  const meta = useQuery({ queryKey: ['history-meta'], queryFn: () => api.get<MetaInfo>('/history/meta') });
  const list = useQuery({
    queryKey: ['history', filters, page, pageSize, sortBy, sortDir],
    queryFn: () => api.getWithMeta<HistoryRow[], HistoryMeta>(`/history${qs({
      ...filters,
      page,
      pageSize,
      sortBy: sortBy !== 'occurredAt' ? sortBy : undefined,
      sortDir: sortDir !== 'desc' || sortBy !== 'occurredAt' ? sortDir : undefined,
    })}`),
    placeholderData: keepPreviousData,
  });

  const apply = (next: Record<string, string>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v && v.trim()) p.set(k, v.trim());
    setParams(p, { replace: true });
    setPage(1);
  };
  const reset = () => { setDraft({}); apply({}); };
  const set = (k: string, v: string) => setDraft((d) => ({ ...d, [k]: v }));

  const canExport = (meta.data?.exportModules?.length ?? 0) > 0
    && (!filters.module || meta.data!.exportModules.includes(filters.module));

  const exportXlsx = async () => {
    try {
      await downloadFile(`/history/export${qs(filters)}`, `document_history_${new Date().toISOString().slice(0, 10)}.xlsx`);
      toast.success('Document History exported with the active filters.');
    } catch (err) {
      toast.fromError(err, 'Could not export the history');
    }
  };

  const columns: Column<HistoryRow>[] = [
    { key: 'occurred_at', header: 'Date & time', sortKey: 'occurredAt', width: '150px', render: (r) => <span className="mono">{formatDateTime(r.occurred_at)}</span> },
    { key: 'module', header: 'Module', sortKey: 'module', render: (r) => r.document_type },
    {
      key: 'document_no', header: 'Document', sortKey: 'documentNo', render: (r) => (
        <div>
          <strong className="mono">{r.document_no ?? '—'}</strong>
          {r.financial_year && <> <FyBadge fy={r.financial_year} /></>}
          {r.related_document_no && <div className="cell-muted">for {r.related_document_no}</div>}
        </div>
      ),
    },
    {
      key: 'level', header: 'Line', render: (r) => (r.level === 'LINE'
        ? <span className="mono">{r.line_ref ?? (r.line_no != null ? `Line ${r.line_no}` : 'Line')}</span>
        : <span className="cell-muted">Document</span>),
    },
    {
      key: 'item', header: 'Item', render: (r) => (r.item_code
        ? <div><span className="mono">{r.item_code}</span>{r.item_description && <div className="cell-muted">{r.item_description}</div>}</div>
        : <span className="cell-muted">—</span>),
    },
    { key: 'action', header: 'Action', sortKey: 'action', render: (r) => <Badge tone={ACTION_TONE[r.action] ?? 'neutral'}>{words(r.action)}</Badge> },
    {
      key: 'status', header: 'Status', render: (r) => (r.previous_status || r.new_status
        ? <span>{words(r.previous_status) || '—'} → <strong>{words(r.new_status) || '—'}</strong></span>
        : <span className="cell-muted">—</span>),
    },
    {
      key: 'qty', header: 'Quantity', align: 'right', render: (r) => (r.previous_qty != null || r.new_qty != null
        ? <div><span className="mono">{qtyChange(r.previous_qty, r.new_qty)}</span>{r.qty_label && <div className="cell-muted">{r.qty_label}</div>}</div>
        : <span className="cell-muted">—</span>),
    },
    { key: 'actor', header: 'Done by', sortKey: 'actorName', render: (r) => r.actor_name },
    { key: 'requested_by', header: 'Requested by', render: (r) => r.requested_by ?? <span className="cell-muted">—</span> },
    {
      key: 'reason', header: 'Reason / comments', render: (r) => (
        <span>{r.reason ?? ''}{r.changed_fields?.length ? <span className="cell-muted">{r.reason ? ' · ' : ''}Changed: {r.changed_fields.join(', ')}</span> : null}</span>
      ),
    },
    { key: 'source', header: 'Source', render: (r) => SOURCE_LABEL[r.source] ?? r.source },
  ];

  const m = list.data?.meta;
  const started = meta.data?.historyStartedAt ?? m?.historyStartedAt ?? null;

  return (
    <div>
      <PageHeader
        title="Document History"
        subtitle="Every create, edit, approval, rejection, issue, receipt, close, reopen, cancellation and reversal, at document and line level. Append-only: nobody can edit or delete it."
        actions={
          <div className="row" style={{ gap: 'var(--sp-2)' }}>
            {canExport && (
              <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={() => void exportXlsx()}>
                Export Excel
              </Button>
            )}
          </div>
        }
      />

      <Banner tone="info">
        <strong>History is complete from {started ? formatDateTime(started) : 'the day it was switched on'}.</strong>{' '}
        Events before that are not reconstructed here; they exist only in the audit log
        {meta.data?.canSeeAuditLog ? ' (open a document\'s audit entries from its row below)' : ''}.
        {m?.windowFrom ? ` Without a document, item or date filter this list shows the last ${meta.data?.defaultWindowDays ?? 30} days (from ${m.windowFrom}).` : ''}
      </Banner>

      <Card style={{ margin: 'var(--sp-3) 0' }}>
        <CardBody>
          <form
            className="form-grid"
            style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))' }}
            onSubmit={(e) => { e.preventDefault(); apply(draft); }}
          >
            <Field label="Module">
              <Select
                value={draft.module ?? ''}
                placeholder="All modules"
                onChange={(e) => set('module', e.target.value)}
                options={(meta.data?.modules ?? []).map((o) => ({ value: o.value, label: o.label }))}
              />
            </Field>
            <Field label="Document no.">
              <Input value={draft.documentNo ?? ''} placeholder="e.g. RN-1864" onChange={(e) => set('documentNo', e.target.value)} />
            </Field>
            <Field label="Item code">
              <Input value={draft.itemCode ?? ''} placeholder="Item code" onChange={(e) => set('itemCode', e.target.value)} />
            </Field>
            <Field label="Done by (employee)">
              <Input value={draft.employee ?? ''} placeholder="Name or user id" onChange={(e) => set('employee', e.target.value)} />
            </Field>
            <Field label="Requested by">
              <Input value={draft.requester ?? ''} placeholder="Requester name or code" onChange={(e) => set('requester', e.target.value)} />
            </Field>
            <Field label="Status">
              <Input value={draft.status ?? ''} placeholder="e.g. APPROVED" onChange={(e) => set('status', e.target.value)} />
            </Field>
            <Field label="Action">
              <Select
                value={draft.action ?? ''}
                placeholder="All actions"
                onChange={(e) => set('action', e.target.value)}
                options={(meta.data?.actions ?? []).map((a) => ({ value: a, label: words(a) }))}
              />
            </Field>
            <Field label="Source">
              <Select
                value={draft.source ?? ''}
                placeholder="All sources"
                onChange={(e) => set('source', e.target.value)}
                options={(meta.data?.sources ?? []).map((s) => ({ value: s, label: SOURCE_LABEL[s] ?? s }))}
              />
            </Field>
            <Field label="Level">
              <Select
                value={draft.level ?? ''}
                placeholder="Document and line"
                onChange={(e) => set('level', e.target.value)}
                options={[{ value: 'DOCUMENT', label: 'Document' }, { value: 'LINE', label: 'Line' }]}
              />
            </Field>
            <Field label="Date range">
              <DateRangeFilter
                dateFrom={draft.dateFrom || undefined}
                dateTo={draft.dateTo || undefined}
                onApply={(dateFrom, dateTo) => {
                  const next = { ...draft, dateFrom: dateFrom ?? '', dateTo: dateTo ?? '' };
                  setDraft(next);
                  apply(next);
                }}
              />
            </Field>
            <Field label="Search">
              <Input value={draft.search ?? ''} placeholder="Document, item, reason, person" onChange={(e) => set('search', e.target.value)} />
            </Field>
            <div className="row" style={{ gap: 'var(--sp-2)', alignItems: 'flex-end' }}>
              <Button type="submit" variant="primary" size="sm" icon={<History size={14} />}>Apply</Button>
              <Button type="button" variant="ghost" size="sm" icon={<RotateCcw size={14} />} onClick={reset}>Clear</Button>
            </div>
          </form>
        </CardBody>
      </Card>

      {m?.totalCapped && (
        <Banner tone="warning"><strong>More than 100,000 entries match.</strong> Narrow the filters to count them exactly; the list still pages through them.</Banner>
      )}

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        sortBy={sortBy}
        sortDir={sortDir}
        onSortChange={(sb, sd) => { setSortBy(sb || 'occurredAt'); setSortDir(sd ?? 'desc'); setPage(1); }}
        meta={m}
        onPageChange={setPage}
        onPageSizeChange={(s) => { setPageSize(s); setPage(1); }}
        onRowClick={meta.data?.canSeeAuditLog ? (r) => (r.document_no ? setAuditDoc({ documentNo: r.document_no, module: r.module, documentId: r.document_id ?? null }) : undefined) : undefined}
        storageKey="document-history"
        emptyTitle="No history matches these filters"
        emptyMessage="History is recorded from the moment it was switched on; widen the dates or clear a filter."
      />

      {auditDoc && <AuditEntries {...auditDoc} onClose={() => setAuditDoc(null)} />}
    </div>
  );
}

/** The document's audit-log entries, read-only (earlier events live only there). */
function AuditEntries({ documentNo, module, documentId, onClose }: {
  documentNo: string; module: string; documentId: number | null; onClose: () => void;
}) {
  const q = useQuery({
    queryKey: ['history-audit', documentNo, module, documentId],
    queryFn: () => api.get<{ id: number; created_at: string; action: string; actor_name: string | null; message: string | null; source: string }[]>(
      `/history/audit${qs({ documentNo, module, documentId: documentId ?? undefined })}`,
    ),
  });
  return (
    <Modal open onClose={onClose} title={`Audit log entries for ${documentNo}`} size="lg">
      {q.isLoading ? <p>Loading…</p> : (q.data ?? []).length === 0 ? <p className="cell-muted">The audit log holds no entries for this document.</p> : (
        <table className="table compact">
          <thead><tr><th>When</th><th>Action</th><th>By</th><th>Source</th><th>Message</th></tr></thead>
          <tbody>
            {(q.data ?? []).map((a) => (
              <tr key={a.id}>
                <td className="mono">{formatDateTime(a.created_at)}</td>
                <td>{a.action}</td>
                <td>{a.actor_name ?? 'System'}</td>
                <td>{a.source}</td>
                <td>{a.message ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}
