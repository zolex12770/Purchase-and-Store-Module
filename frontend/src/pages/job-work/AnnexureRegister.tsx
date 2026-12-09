/**
 * Annexure-II register (package p2-jw): every movement sent to a job worker (conversion
 * challan, FMS line, RGP line) with the job worker's GSTIN from the linked supplier record,
 * quantities sent / received / outstanding and dates, derived from the Job Work registers.
 * A user with job_work.approve marks a row verified (with remarks); the server stores who and
 * when and audits it. The statutory format itself must be confirmed by the owner / CA
 * (Rule 45 CGST, ITC-04): this register keeps the facts, the print keeps the existing layout.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Printer } from 'lucide-react';
import { api, qs, downloadFile, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { useSubmitOnce } from '../../lib/submission';
import { DataTable, type Column } from '../../components/DataTable';
import { DateRangeFilter } from '../../components/FilterBar';
import { Badge, Button, Field, Input, Modal, Select, Textarea, Checkbox } from '../../components/ui';
import { useDebounced } from '../../components/simple';
import { qty, formatDate, formatDateTime } from '../../lib/format';

interface AnnexRow {
  module: 'conversion' | 'fms' | 'rgp';
  record_id: number;
  ref: string;
  doc_no: string;
  supplier_id: number | null;
  job_worker: string | null;
  job_worker_gstin: string | null;
  item_code: string | null;
  item_name: string | null;
  uom: string | null;
  qty_sent: string;
  qty_received: string;
  outstanding: string;
  dispatch_date: string | null;
  receipt_date: string | null;
  status: string;
  is_closed: boolean;
  verified: boolean;
  verification_remarks: string | null;
  verified_by_name: string | null;
  verified_at: string | null;
  source: string;
}

const TYPE_LABEL = { conversion: 'Conversion', fms: 'FMS', rgp: 'RGP' } as const;

export function AnnexureRegister({ onPrint }: { onPrint: (module: 'conversion' | 'fms' | 'rgp', id: number, ref: string) => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [module, setModule] = useState('');
  const [vendor, setVendor] = useState('');
  const [status, setStatus] = useState('');
  const [verified, setVerified] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [sortBy, setSortBy] = useState<string | undefined>();
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [editing, setEditing] = useState<AnnexRow | null>(null);
  const [vFlag, setVFlag] = useState(false);
  const [vRemarks, setVRemarks] = useState('');
  const dSearch = useDebounced(search.trim(), 300);
  const dVendor = useDebounced(vendor.trim(), 300);

  const filters = {
    search: dSearch || undefined, from: from || undefined, to: to || undefined, module: module || undefined,
    vendor: dVendor || undefined, status: status || undefined, verified: verified || undefined,
  };
  const params = { ...filters, page, pageSize, sortBy, sortDir };
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['jw-annexure', params],
    queryFn: () => api.getWithMeta<AnnexRow[], PageMeta>(`/job-work/annexure${qs(params)}`),
    placeholderData: (prev) => prev,
  });

  const save = useSubmitOnce<{ module: string; record_id: number; verified: boolean; remarks: string | null }, unknown>({
    formId: 'jw-annexure-verify',
    send: (p, key) => api.post('/job-work/annexure/verify', p, { idempotencyKey: key }),
    onSuccess: () => {
      toast.success('Verification saved');
      setEditing(null);
      void qc.invalidateQueries({ queryKey: ['jw-annexure'] });
      void qc.invalidateQueries({ queryKey: ['job-work-kpis'] });
    },
    onError: (err) => toast.fromError(err, 'The verification was not saved'),
  });

  const exportAs = async (format: 'xlsx' | 'csv') => {
    try {
      await downloadFile(`/job-work/annexure${qs({ ...filters, sortBy, sortDir, format })}`, `annexure-ii-register.${format}`);
    } catch (err) {
      toast.fromError(err, 'The export failed');
    }
  };

  const columns: Column<AnnexRow>[] = [
    { key: 'ref', header: 'Challan / RGP ref', sortKey: 'ref', render: (r) => <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{r.ref}</span> },
    { key: 'module', header: 'Type', render: (r) => TYPE_LABEL[r.module] },
    { key: 'vendor', header: 'Job worker', sortKey: 'vendor', render: (r) => r.job_worker || '—' },
    {
      key: 'gstin', header: 'GSTIN',
      render: (r) => (r.job_worker_gstin
        ? <span style={{ fontFamily: 'var(--font-mono)' }}>{r.job_worker_gstin}</span>
        : <Badge tone="danger">{r.supplier_id ? 'Not in master' : 'Supplier not linked'}</Badge>),
    },
    { key: 'item', header: 'Item', sortKey: 'item', render: (r) => r.item_name || '—' },
    { key: 'qty', header: 'Qty sent', sortKey: 'qty', align: 'right', render: (r) => `${qty(r.qty_sent)} ${r.uom ?? ''}` },
    { key: 'received', header: 'Qty received', sortKey: 'received', align: 'right', render: (r) => qty(r.qty_received) },
    { key: 'pending', header: 'Outstanding', sortKey: 'pending', align: 'right', render: (r) => qty(r.outstanding) },
    { key: 'date', header: 'Dispatch date', sortKey: 'date', render: (r) => formatDate(r.dispatch_date) },
    { key: 'receipt', header: 'Last receipt', sortKey: 'receipt', render: (r) => formatDate(r.receipt_date) },
    { key: 'status', header: 'Status', render: (r) => <Badge tone={r.is_closed ? 'success' : 'neutral'}>{r.status}</Badge> },
    {
      key: 'verified', header: 'Verified',
      render: (r) => (r.verified
        ? <span title={`${r.verified_by_name ?? ''} ${r.verified_at ? formatDateTime(r.verified_at) : ''}${r.verification_remarks ? ` · ${r.verification_remarks}` : ''}`}><Badge tone="success">Verified</Badge></span>
        : <Badge tone="warning">Pending</Badge>),
    },
    {
      key: 'actions', header: '', locked: true,
      render: (r) => (
        <div style={{ display: 'flex', gap: 4 }}>
          {can('job_work.approve') && (
            <Button size="xs" variant="secondary" icon={<CheckCircle2 size={13} />}
              onClick={() => { setEditing(r); setVFlag(!r.verified); setVRemarks(r.verification_remarks ?? ''); }}>
              {r.verified ? 'Review' : 'Verify'}
            </Button>
          )}
          {can('job_work.print') && (
            <Button size="xs" variant="ghost" icon={<Printer size={13} />} onClick={() => onPrint(r.module, r.record_id, r.doc_no)}>Print</Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-2)' }}>
        Movements to job workers derived from the three registers. The job worker&apos;s GSTIN comes only from the linked supplier record.
        The statutory format (Rule 45 CGST / ITC-04) is to be confirmed by the owner / CA.
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div style={{ width: 220 }}><Input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search ref, job worker, item…" /></div>
        <div style={{ width: 200 }}><Input value={vendor} onChange={(e) => { setVendor(e.target.value); setPage(1); }} placeholder="Job worker" /></div>
        {/* Dispatch date: Today, Yesterday, This week, This month or a custom From / To (owner, 2-Dec). */}
        <DateRangeFilter dateFrom={from || undefined} dateTo={to || undefined} onApply={(f, t) => { setFrom(f ?? ''); setTo(t ?? ''); setPage(1); }} />
        <div style={{ width: 140 }}>
          <Select value={module} onChange={(e) => { setModule(e.target.value); setPage(1); }}>
            <option value="">All types</option><option value="conversion">Conversion</option><option value="fms">FMS</option><option value="rgp">RGP</option>
          </Select>
        </div>
        <div style={{ width: 130 }}>
          <Select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">Open and closed</option><option value="open">Open</option><option value="closed">Closed</option>
          </Select>
        </div>
        <div style={{ width: 140 }}>
          <Select value={verified} onChange={(e) => { setVerified(e.target.value); setPage(1); }}>
            <option value="">Verified or not</option><option value="yes">Verified</option><option value="no">Not verified</option>
          </Select>
        </div>
      </div>
      <DataTable<AnnexRow>
        columns={columns}
        rows={data?.data ?? []}
        rowKey={(r) => `${r.module}-${r.record_id}`}
        loading={isLoading}
        error={error}
        onRetry={() => void refetch()}
        meta={data?.meta}
        onPageChange={setPage}
        onPageSizeChange={(n) => { setPageSize(n); setPage(1); }}
        sortBy={sortBy}
        sortDir={sortDir}
        onSortChange={(k, d) => { setSortBy(k); setSortDir(d); setPage(1); }}
        onExport={can('job_work.export') ? exportAs : undefined}
        emptyTitle="No movements"
        emptyMessage="No job work movement matches these filters."
      />
      <Modal
        open={Boolean(editing)}
        onClose={() => { if (!save.isPending) setEditing(null); }}
        size="sm"
        busy={save.isPending}
        title={`Annexure-II verification · ${editing?.ref ?? ''}`}
        subtitle={editing ? `${editing.job_worker ?? ''} · ${editing.item_name ?? ''}` : undefined}
        footer={(
          <>
            <Button variant="ghost" onClick={() => setEditing(null)} disabled={save.isPending}>Cancel</Button>
            <Button variant="primary" loading={save.isPending}
              onClick={() => editing && save.submit({ module: editing.module, record_id: editing.record_id, verified: vFlag, remarks: vRemarks.trim() || null })}>
              Save
            </Button>
          </>
        )}
      >
        <div className="form-grid">
          <Field span="full"><Checkbox checked={vFlag} onChange={setVFlag} label="Verified against the challan copy returned by the job worker" /></Field>
          <Field label="Remarks" span="full"><Textarea rows={3} value={vRemarks} onChange={(e) => setVRemarks(e.target.value)} /></Field>
        </div>
      </Modal>
    </div>
  );
}
