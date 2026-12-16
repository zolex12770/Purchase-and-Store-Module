/**
 * Purchase & Store -> Inventory -> Loss & Destroy
 *
 * Direct post-GRN scrap disposal workflow:
 * - No QC inspection, no consumption entry, no Indent/PO/Requisition required.
 * - Immediately displays Available Live Stock and Balance Stock After Scrap.
 * - Prevents Scrap Quantity from exceeding Available Live Stock or posting duplicates.
 * - Deducts stock via separate LOSS / SCRAP movement (`LOSS_DESTRUCTION`) on confirmation
 *   and syncs completed entries idempotently to Google Sheets (`Loss & Destroy` tab).
 */
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Download, Printer, CheckCircle2, XCircle, Ban, Trash2, Eye, RefreshCw, AlertTriangle } from 'lucide-react';
import { api, qs, fetchHtml, type PageMeta } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile, StatGrid } from '../../components/KpiCard';
import { SpecCell } from '../../components/SpecModal';
import { ItemSelect } from '../../components/MasterSelect';
import { useLookupOptions, type ItemOption } from '../../lib/masters';
import {
  Button, Card, CardBody, Banner, Modal, Drawer, Field, Input, Select, Textarea,
  StatusBadge, ConfirmDialog, DetailGrid, DetailItem, LoadingBlock, Badge,
} from '../../components/ui';
import { qty, count, formatDate, formatDateTime, text, today, toShortUom } from '../../lib/format';

interface LossLineSummary {
  id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  resolved_category?: string;
  item_category?: string;
  uom_code: string | null;
  before_stock_qty?: string | null;
  qty: string;
  balance_after_qty?: string | null;
  live_stock_qty?: string;
  current_live_stock_qty?: string;
  estimated_value: string;
  rack_code?: string | null;
  reason: string;
  erp_txn_id?: string | null;
  sheet_sync_status?: string;
  sheet_last_synced_at?: string | null;
}

interface LossRow {
  id: number;
  loss_no: string;
  financial_year: string;
  entry_date: string;
  entry_time: string;
  loss_type: string;
  department_name: string;
  responsible_person: string;
  reason: string;
  remarks: string;
  status: string;
  stock_deducted: boolean;
  line_count: number;
  total_qty: string;
  total_value: string;
  first_item_code?: string | null;
  first_item_name?: string | null;
  first_item_category?: string | null;
  first_uom_code?: string | null;
  first_before_stock_qty?: string | null;
  first_balance_after_qty?: string | null;
  sheet_sync_status?: string | null;
  sheet_last_synced_at?: string | null;
  created_by_name: string | null;
  approved_by_name: string | null;
  lines?: LossLineSummary[];
}

interface LossDetail extends LossRow {
  approval_notes: string;
  approved_at: string | null;
  completed_at: string | null;
  rejected_by_name: string | null;
  rejection_reason: string;
  cancel_reason: string;
  created_at: string;
  lines: LossLineSummary[];
}

interface DraftLine {
  itemId: number | null;
  itemCode: string;
  itemName: string;
  itemDescription: string;
  specification: string;
  category: string;
  uomCode: string;
  liveStockQty: string;
  qty: string;
  estimatedValue: string;
  rackId: string;
  reason: string;
}

const SCRAP_REASON_OPTIONS = [
  { value: 'Obsolete / Old Material', label: 'Obsolete / Old Material' },
  { value: 'No Longer Required', label: 'No Longer Required' },
  { value: 'Damaged Material', label: 'Damaged Material' },
  { value: 'Expired Material', label: 'Expired Material' },
  { value: 'Excess Stock', label: 'Excess Stock' },
  { value: 'Other', label: 'Other' },
];

const emptyDraftLine = (): DraftLine => ({
  itemId: null,
  itemCode: '',
  itemName: '',
  itemDescription: '',
  specification: '',
  category: '',
  uomCode: '',
  liveStockQty: '0',
  qty: '',
  estimatedValue: '0',
  rackId: '',
  reason: '',
});

function formatScrapStatus(status: string): string {
  switch (status) {
    case 'COMPLETED':
    case 'APPROVED':
      return 'Completed';
    case 'DRAFT':
      return 'Draft';
    case 'CANCELLED':
      return 'Cancelled';
    case 'PENDING_APPROVAL':
      return 'Pending Approval';
    case 'REJECTED':
      return 'Rejected';
    default:
      return status;
  }
}

export default function LossDestructionPage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();
  const { options: departments } = useLookupOptions('DEPARTMENT');

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [reasonFilter, setReasonFilter] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [createOpen, setCreateOpen] = useState(false);
  const [confirmDirectOpen, setConfirmDirectOpen] = useState(false);
  const [entryDate, setEntryDate] = useState(() => today());
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const [responsiblePerson, setResponsiblePerson] = useState('');
  const [reason, setReason] = useState(SCRAP_REASON_OPTIONS[0]!.value);
  const [remarks, setRemarks] = useState('');
  const [draftLines, setDraftLines] = useState<DraftLine[]>([emptyDraftLine()]);

  const [detailId, setDetailId] = useState<number | null>(null);
  const [confirmAct, setConfirmAct] = useState<{ kind: 'complete' | 'approve' | 'reject' | 'cancel'; row: LossRow } | null>(null);
  const [actReason, setActReason] = useState('');
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewTitle, setPreviewTitle] = useState('');

  const racks = useQuery({
    queryKey: ['racks', 'picker'],
    queryFn: () => api.getWithMeta<{ id: number; rack_code: string; rack_name: string }[], PageMeta>('/racks?pageSize=200&activeOnly=true'),
    enabled: createOpen,
  });

  const query = qs({
    page,
    pageSize,
    search: search || undefined,
    status: status || undefined,
    reason: reasonFilter || undefined,
  });

  const list = useQuery({
    queryKey: ['loss-destruction', query],
    queryFn: () => api.getWithMeta<LossRow[], PageMeta & { summary?: Record<string, string | number | null> }>(`/loss-destruction${query}`),
  });

  const detail = useQuery({
    queryKey: ['loss-destruction', 'detail', detailId],
    queryFn: () => api.get<LossDetail>(`/loss-destruction/${detailId}`),
    enabled: detailId !== null,
  });

  // Compute item-wise cumulative validation for draftLines
  const lineTotalsByItem = new Map<number, number>();
  for (const l of draftLines) {
    if (l.itemId && Number(l.qty) > 0) {
      lineTotalsByItem.set(l.itemId, (lineTotalsByItem.get(l.itemId) ?? 0) + Number(l.qty));
    }
  }

  const getDraftErrors = (): string[] => {
    const errs: string[] = [];
    if (!reason.trim()) errs.push('Select a scrap reason.');
    const activeLines = draftLines.filter((l) => l.itemId != null);
    if (activeLines.length === 0) errs.push('Select at least one item to scrap.');
    for (const [idx, l] of draftLines.entries()) {
      if (!l.itemId) continue;
      const scrapNum = Number(l.qty);
      const availNum = Number(l.liveStockQty || 0);
      if (!Number.isFinite(scrapNum) || scrapNum <= 0) {
        errs.push(`Line ${idx + 1} (${l.itemCode}): Enter a positive scrap quantity.`);
      } else if (availNum <= 0) {
        errs.push(`Line ${idx + 1} (${l.itemCode}): Available Live Stock is 0; cannot scrap.`);
      } else if ((lineTotalsByItem.get(l.itemId) ?? scrapNum) > availNum) {
        errs.push(`Line ${idx + 1} (${l.itemCode}): Scrap qty exceeds Available Live Stock (${qty(availNum)}).`);
      }
    }
    return errs;
  };

  const resetForm = () => {
    setEntryDate(today());
    setDepartmentId(null);
    setResponsiblePerson('');
    setReason(SCRAP_REASON_OPTIONS[0]!.value);
    setRemarks('');
    setDraftLines([emptyDraftLine()]);
  };

  const createMut = useMutation({
    mutationFn: ({ completeNow }: { completeNow: boolean }) => {
      const validLines = draftLines.filter((l) => l.itemId && Number(l.qty) > 0);
      return api.post<LossDetail>('/loss-destruction', {
        entryDate,
        departmentId,
        responsiblePerson: responsiblePerson.trim(),
        reason: reason.trim(),
        remarks: remarks.trim(),
        completeNow,
        status: completeNow ? 'COMPLETED' : 'DRAFT',
        lines: validLines.map((l) => ({
          itemId: l.itemId,
          qty: Number(l.qty),
          estimatedValue: Number(l.estimatedValue || 0),
          rackId: l.rackId ? Number(l.rackId) : null,
          reason: l.reason.trim(),
        })),
      });
    },
    onSuccess: (created, vars) => {
      toast.success(
        vars.completeNow ? `Scrap Completed — ${created.loss_no}` : `Draft Saved — ${created.loss_no}`,
        vars.completeNow
          ? 'Live stock deducted as LOSS / SCRAP movement and queued for Google Sheet sync.'
          : 'Saved as Draft. Live stock has not been modified yet.',
      );
      setConfirmDirectOpen(false);
      setCreateOpen(false);
      resetForm();
      void qc.invalidateQueries({ queryKey: ['loss-destruction'] });
      void qc.invalidateQueries({ queryKey: ['items'] });
      void qc.invalidateQueries({ queryKey: ['inventory'] });
    },
    onError: (e) => {
      setConfirmDirectOpen(false);
      toast.fromError(e, 'Could not save Loss & Destroy entry');
    },
  });

  const actMut = useMutation({
    mutationFn: ({ kind, id, note }: { kind: 'complete' | 'approve' | 'reject' | 'cancel'; id: number; note: string }) =>
      api.post<LossDetail>(`/loss-destruction/${id}/${kind}`, { reason: note }),
    onSuccess: (res, vars) => {
      toast.success(
        vars.kind === 'complete' || vars.kind === 'approve'
          ? `Completed ${res.loss_no} — live stock deducted`
          : vars.kind === 'reject'
            ? `Rejected ${res.loss_no} — stock untouched`
            : `Cancelled ${res.loss_no}`,
      );
      setConfirmAct(null);
      setActReason('');
      void qc.invalidateQueries({ queryKey: ['loss-destruction'] });
      void qc.invalidateQueries({ queryKey: ['items'] });
      void qc.invalidateQueries({ queryKey: ['inventory'] });
      void qc.invalidateQueries({ queryKey: ['racks'] });
    },
    onError: (e) => toast.fromError(e, 'Action failed'),
  });

  const syncSheetMut = useMutation({
    mutationFn: () => api.post<{ syncedCount: number; failedCount: number; skipped?: string }>('/loss-destruction/sync-sheet', {}),
    onSuccess: (res) => {
      if (res.skipped) {
        toast.info('Google Sheet sync skipped', 'Google Sheet credentials or ID are not active in this environment.');
      } else {
        toast.success('Loss & Destroy Sheet synced', `${res.syncedCount} row(s) synced (${res.failedCount} failed).`);
      }
      void qc.invalidateQueries({ queryKey: ['loss-destruction'] });
    },
    onError: (e) => toast.fromError(e, 'Google Sheet sync failed'),
  });

  const openPrintPreview = async (row: LossRow) => {
    try {
      const html = await fetchHtml(`/loss-destruction/${row.id}/print-view`);
      setPreviewTitle(row.loss_no);
      setPreviewHtml(html);
    } catch (e) {
      toast.fromError(e, 'Could not open preview');
    }
  };

  const summary = list.data?.meta.summary;
  const rackOptions = (racks.data?.data ?? []).map((r) => ({ value: r.id, label: `${r.rack_code} — ${r.rack_name}` }));
  const draftErrors = createOpen ? getDraftErrors() : [];

  const columns: Column<LossRow>[] = [
    {
      key: 'sr',
      header: 'Sr. No.',
      width: '60px',
      render: (_r, idx) => <span className="num cell-muted">{((page - 1) * pageSize) + idx + 1}</span>,
    },
    { key: 'no', header: 'Loss & Destroy No.', render: (r) => <span className="cell-code">{r.loss_no}</span> },
    { key: 'date', header: 'Date', render: (r) => formatDate(r.entry_date) },
    {
      key: 'item',
      header: 'Item',
      render: (r) => (
        <div>
          <div className="row" style={{ gap: 6, alignItems: 'center' }}>
            <span className="cell-code">{text(r.first_item_code)}</span>
            {r.line_count > 1 && <Badge tone="info">+{r.line_count - 1} more</Badge>}
          </div>
          <div className="cell-strong" style={{ maxWidth: 230 }}>{text(r.first_item_name)}</div>
        </div>
      ),
    },
    { key: 'cat', header: 'Category', render: (r) => text(r.first_item_category) },
    { key: 'uom', header: 'UOM', render: (r) => toShortUom(r.first_uom_code) },
    {
      key: 'before',
      header: 'Avail. Before',
      align: 'right',
      render: (r) => (
        <span className="num cell-muted">
          {r.line_count === 1 && r.first_before_stock_qty != null ? qty(r.first_before_stock_qty) : '—'}
        </span>
      ),
    },
    {
      key: 'qty',
      header: 'Scrap Qty',
      align: 'right',
      render: (r) => <span className="num cell-strong" style={{ color: 'var(--danger-700)' }}>{qty(r.total_qty)}</span>,
    },
    {
      key: 'after',
      header: 'Balance Stock',
      align: 'right',
      render: (r) => (
        <span className="num cell-strong">
          {r.line_count === 1 && r.first_balance_after_qty != null ? qty(r.first_balance_after_qty) : '—'}
        </span>
      ),
    },
    { key: 'reason', header: 'Reason', render: (r) => <span style={{ maxWidth: 180, display: 'inline-block' }}>{text(r.reason)}</span> },
    { key: 'remarks', header: 'Remarks', optional: true, render: (r) => text(r.remarks) },
    {
      key: 'actors',
      header: 'Created / Approved By',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div>{text(r.created_by_name)}</div>
          {r.approved_by_name && <div className="cell-muted">Appr: {r.approved_by_name}</div>}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      align: 'center',
      render: (r) => <StatusBadge status={r.status} label={formatScrapStatus(r.status)} />,
    },
    {
      key: 'sheetSync',
      header: 'Sheet Sync',
      align: 'center',
      render: (r) => {
        if (!r.stock_deducted) return <span className="cell-faint">—</span>;
        const st = r.sheet_sync_status ?? 'PENDING';
        const tone = st === 'SYNCED' ? 'success' : st === 'FAILED' ? 'danger' : 'warning';
        return (
          <Badge tone={tone} title={r.sheet_last_synced_at ? `Last synced: ${formatDateTime(r.sheet_last_synced_at)}` : 'Pending sync to Loss & Destroy sheet tab'}>
            {st === 'SYNCED' ? 'Synced' : st === 'FAILED' ? 'Failed' : 'Pending'}
          </Badge>
        );
      },
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      locked: true,
      width: '92px',
      render: (r) => (
        <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" size="sm" title="View" onClick={() => setDetailId(r.id)}><Eye size={13} /></Button>
          {can('loss_destruction.print') && (
            <Button variant="ghost" size="sm" title="Print / PDF" onClick={() => void openPrintPreview(r)}><Printer size={13} /></Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Loss & Destroy"
        subtitle="Direct post-GRN scrap disposal register (obsolete, damaged, expired or excess material — no QC or consumption entry required)"
        breadcrumbs={[{ label: 'Inventory & Stock', to: '/inventory' }, { label: 'Loss & Destroy' }]}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw size={13} className={syncSheetMut.isPending ? 'spin' : ''} />}
              loading={syncSheetMut.isPending}
              onClick={() => syncSheetMut.mutate()}
              title="Sync completed Loss & Destroy entries to Google Sheet"
            >
              Sync Sheet
            </Button>
            {can('loss_destruction.export') && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Download size={13} />}
                onClick={() => void download(`/loss-destruction/export${query}`, 'loss-destroy-register.xlsx')}
              >
                Export Excel
              </Button>
            )}
            {can('loss_destruction.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => { resetForm(); setCreateOpen(true); }}>
                Add Loss & Destroy
              </Button>
            )}
          </>
        }
      />

      <div style={{ marginBottom: 'var(--sp-3)' }}>
        <Banner tone="info">
          <strong>Direct Scrap Disposal:</strong> Deducts confirmed scrap quantity directly from Available Live Stock using a separate <strong>LOSS / SCRAP</strong> ledger movement (excluded from normal & production consumption) and syncs automatically to the Google Sheet <strong>Loss & Destroy</strong> tab.
          {summary?.last_sheet_synced_at ? (
            <span style={{ marginLeft: 8, opacity: 0.85 }}>
              · Last Sheet Sync: <strong>{formatDateTime(String(summary.last_sheet_synced_at))}</strong>
            </span>
          ) : null}
        </Banner>
      </div>

      {summary && (
        <StatGrid min={165} style={{ marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Total Entries" value={count(Number(summary.total_cnt ?? 0))} />
          <StatTile label="Completed Scraps" value={count(Number(summary.completed_cnt ?? 0))} tone="success" />
          <StatTile label="Drafts" value={count(Number(summary.draft_cnt ?? 0))} tone="info" />
          <StatTile label="Total Scrapped Qty" value={qty(summary.total_scrapped_qty ?? 0)} tone="warning" />
          <StatTile label="Cancelled" value={count(Number(summary.cancelled_cnt ?? 0))} />
          <StatTile
            label="Sheet Synced Lines"
            value={count(Number(summary.synced_lines_cnt ?? 0))}
            sub={Number(summary.failed_lines_cnt ?? 0) > 0 ? `${summary.failed_lines_cnt} failed — click Sync Sheet` : 'Loss & Destroy tab'}
            tone={Number(summary.failed_lines_cnt ?? 0) > 0 ? 'danger' : 'success'}
          />
        </StatGrid>
      )}

      <Card style={{ marginBottom: 'var(--sp-3)' }}>
        <CardBody style={{ padding: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <Input
              className="input-sm"
              style={{ maxWidth: 280 }}
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search Loss & Destroy no, item, reason, remarks…"
            />
            <Select
              className="input-sm"
              style={{ width: 210 }}
              value={reasonFilter}
              onChange={(e) => { setReasonFilter(e.target.value); setPage(1); }}
              options={SCRAP_REASON_OPTIONS}
              placeholder="All reasons"
            />
            <Select
              className="input-sm"
              style={{ width: 175 }}
              value={status}
              onChange={(e) => { setStatus(e.target.value); setPage(1); }}
              options={[
                { value: 'COMPLETED', label: 'Completed' },
                { value: 'DRAFT', label: 'Draft' },
                { value: 'CANCELLED', label: 'Cancelled' },
                { value: 'PENDING_APPROVAL', label: 'Pending Approval' },
                { value: 'REJECTED', label: 'Rejected' },
              ]}
              placeholder="All statuses"
            />
          </div>
        </CardBody>
      </Card>

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        meta={list.data?.meta}
        onPageChange={(p) => setPage(p)}
        onPageSizeChange={(ps) => { setPageSize(ps); setPage(1); }}
        onRowClick={(r) => setDetailId(r.id)}
        emptyTitle="No Loss & Destroy records"
        emptyMessage="Click Add Loss & Destroy to scrap obsolete, damaged, expired or excess inventory directly."
      />

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Add Loss & Destroy"
        subtitle="Select items, review Available Live Stock & Balance After Scrap, and confirm scrap disposal"
        size="xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button
              variant="secondary"
              disabled={draftErrors.length > 0 || createMut.isPending}
              onClick={() => createMut.mutate({ completeNow: false })}
            >
              Save Draft
            </Button>
            <Button
              variant="primary"
              disabled={draftErrors.length > 0 || createMut.isPending}
              onClick={() => setConfirmDirectOpen(true)}
            >
              Submit & Confirm Scrap
            </Button>
          </>
        }
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12, marginBottom: 14 }}>
          <Field label="Transaction Date" required>
            <Input type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} />
          </Field>
          <Field label="Scrap Reason" required>
            <Select value={reason} onChange={(e) => setReason(e.target.value)} options={SCRAP_REASON_OPTIONS} />
          </Field>
          <Field label="Department (optional)">
            <Select
              value={departmentId ?? ''}
              onChange={(e) => setDepartmentId(e.target.value ? Number(e.target.value) : null)}
              options={departments}
              placeholder="Optional…"
            />
          </Field>
          <Field label="Handled By / Store User">
            <Input value={responsiblePerson} onChange={(e) => setResponsiblePerson(e.target.value)} placeholder="Optional custodian name" />
          </Field>
          <Field label="Remarks (optional)" span="full">
            <Textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={2} placeholder="Optional details for audit & Google Sheet" />
          </Field>
        </div>

        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <strong style={{ fontSize: 'var(--text-sm)' }}>Items to Scrap</strong>
          <Button
            size="sm"
            variant="secondary"
            icon={<Plus size={13} />}
            onClick={() => setDraftLines((prev) => [...prev, emptyDraftLine()])}
          >
            Add Item Row
          </Button>
        </div>

        <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
          <table className="table table-compact">
            <thead>
              <tr>
                <th style={{ minWidth: 230 }}>Item Search</th>
                <th>Category</th>
                <th>UOM</th>
                <th className="right" style={{ width: 110 }}>Available Live Stock</th>
                <th style={{ width: 115 }}>Scrap Qty</th>
                <th className="right" style={{ width: 110 }}>Balance Stock</th>
                <th style={{ width: 125 }}>Rack (optional)</th>
                <th>Line Note</th>
                <th style={{ width: 40 }} />
              </tr>
            </thead>
            <tbody>
              {draftLines.map((l, idx) => {
                const availNum = Number(l.liveStockQty || 0);
                const scrapNum = Number(l.qty || 0);
                const totalItemScrap = l.itemId ? (lineTotalsByItem.get(l.itemId) ?? scrapNum) : scrapNum;
                const exceeds = Boolean(l.itemId && scrapNum > 0 && (availNum <= 0 || totalItemScrap > availNum));
                const balAfter = availNum - scrapNum;
                return (
                  <tr key={idx}>
                    <td>
                      <ItemSelect
                        value={l.itemId}
                        selectedCode={l.itemCode}
                        selectedDescription={l.itemDescription}
                        onChange={(id, itm: ItemOption | null) => {
                          setDraftLines((prev) => prev.map((x, i) => (i !== idx ? x : {
                            ...x,
                            itemId: id,
                            itemCode: itm?.item_code ?? '',
                            itemName: itm?.item_name || itm?.item_description || '',
                            itemDescription: itm?.item_description ?? '',
                            specification: itm?.item_specification ?? '',
                            category: (itm as { category?: string } | null)?.category || itm?.main_group_name || itm?.item_type_name || '',
                            uomCode: itm?.uom_code ?? '',
                            liveStockQty: String(itm?.live_stock_qty ?? '0'),
                          })));
                        }}
                      />
                      {l.specification && (
                        <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2, maxWidth: 230, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {l.specification}
                        </div>
                      )}
                    </td>
                    <td className="cell-muted">{text(l.category)}</td>
                    <td className="cell-muted">{toShortUom(l.uomCode)}</td>
                    <td className="right num cell-strong" style={{ color: l.itemId && availNum <= 0 ? 'var(--danger-600)' : undefined }}>
                      {l.itemId ? qty(l.liveStockQty) : '—'}
                    </td>
                    <td>
                      <Input
                        numeric
                        type="number"
                        step="0.0001"
                        min="0"
                        invalid={exceeds}
                        value={l.qty}
                        onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: e.target.value } : x)))}
                        placeholder="0"
                      />
                      {exceeds && (
                        <div className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>
                          Exceeds stock ({qty(availNum)})
                        </div>
                      )}
                    </td>
                    <td className="right num cell-strong" style={{ color: balAfter < 0 ? 'var(--danger-600)' : 'var(--success-700)' }}>
                      {l.itemId && l.qty !== '' ? qty(Math.max(0, balAfter)) : l.itemId ? qty(availNum) : '—'}
                    </td>
                    <td>
                      <Select
                        className="input-sm"
                        value={l.rackId}
                        onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, rackId: e.target.value } : x)))}
                        options={rackOptions}
                        placeholder="Auto"
                      />
                    </td>
                    <td>
                      <Input
                        value={l.reason}
                        onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, reason: e.target.value } : x)))}
                        placeholder="Optional note"
                      />
                    </td>
                    <td>
                      {draftLines.length > 1 && (
                        <Button variant="ghost" size="sm" onClick={() => setDraftLines((prev) => prev.filter((_, i) => i !== idx))}>
                          <Trash2 size={13} />
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {draftErrors.length > 0 && draftLines.some((l) => l.itemId != null) && (
          <div className="row" style={{ gap: 8, marginTop: 10, padding: '8px 12px', borderRadius: 6, background: 'var(--danger-50)', color: 'var(--danger-700)', fontSize: 'var(--text-xs)' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span>{draftErrors[0]}</span>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={confirmDirectOpen}
        onClose={() => setConfirmDirectOpen(false)}
        onConfirm={() => createMut.mutate({ completeNow: true })}
        loading={createMut.isPending}
        title="Confirm Scrap & Deduct Live Stock?"
        confirmLabel="Confirm & Scrap Stock"
        variant="danger"
        message={
          <>
            You are about to permanently scrap <strong>{draftLines.filter((l) => l.itemId && Number(l.qty) > 0).length}</strong> item line(s)
            under reason <strong>{reason}</strong>.
            <br /><br />
            This immediately deducts the scrap quantity from Available Live Stock via a separate <strong>LOSS / SCRAP</strong> ledger movement
            and records it in the <strong>Loss & Destroy</strong> Google Sheet tab.
          </>
        }
      />

      <Drawer
        open={detailId !== null}
        onClose={() => setDetailId(null)}
        title={detail.data?.loss_no ?? 'Loss & Destroy Entry'}
        subtitle={detail.data ? `${detail.data.reason} · ${formatDate(detail.data.entry_date)}` : undefined}
        wide
      >
        {detail.isLoading || !detail.data ? (
          <LoadingBlock />
        ) : (
          <>
            <div className="row" style={{ gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
              <StatusBadge status={detail.data.status} label={formatScrapStatus(detail.data.status)} />
              <span className="chip">{detail.data.stock_deducted ? 'Stock Deducted (LOSS/SCRAP)' : 'Stock Untouched'}</span>
              <div className="spacer" />
              {can('loss_destruction.create') && detail.data.status === 'DRAFT' && (
                <Button size="sm" variant="primary" icon={<CheckCircle2 size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'complete', row: detail.data! }); }}>
                  Confirm & Scrap Stock
                </Button>
              )}
              {can('loss_destruction.approve') && detail.data.status === 'PENDING_APPROVAL' && (
                <>
                  <Button size="sm" variant="primary" icon={<CheckCircle2 size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'approve', row: detail.data! }); }}>
                    Approve & Deduct Stock
                  </Button>
                  <Button size="sm" variant="danger" icon={<XCircle size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'reject', row: detail.data! }); }}>
                    Reject
                  </Button>
                </>
              )}
              {(detail.data.status === 'DRAFT' || ((detail.data.status === 'COMPLETED' || detail.data.status === 'APPROVED') && can('loss_destruction.approve'))) && (
                <Button size="sm" variant="danger" icon={<Ban size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'cancel', row: detail.data! }); }}>
                  {detail.data.stock_deducted ? 'Cancel & Reverse Stock' : 'Cancel Draft'}
                </Button>
              )}
              {can('loss_destruction.print') && (
                <>
                  <Button size="sm" variant="secondary" icon={<Printer size={13} />} onClick={() => void openPrintPreview(detail.data!)}>Print</Button>
                  <Button size="sm" variant="secondary" icon={<Download size={13} />} onClick={() => void download(`/loss-destruction/${detail.data!.id}/pdf`, `${detail.data!.loss_no}.pdf`)}>PDF</Button>
                </>
              )}
            </div>

            <div style={{ marginBottom: 16 }}>
              <DetailGrid cols={2}>
                <DetailItem label="Loss & Destroy No.">{detail.data.loss_no}</DetailItem>
                <DetailItem label="Date">{formatDate(detail.data.entry_date)}</DetailItem>
                <DetailItem label="Scrap Reason">{text(detail.data.reason)}</DetailItem>
                <DetailItem label="Created By">{text(detail.data.created_by_name)} ({formatDateTime(detail.data.created_at)})</DetailItem>
                {detail.data.approved_by_name && (
                  <DetailItem label="Confirmed / Approved By">{detail.data.approved_by_name} {(detail.data.completed_at || detail.data.approved_at) ? `(${formatDateTime(detail.data.completed_at || detail.data.approved_at)})` : ''}</DetailItem>
                )}
                {detail.data.department_name && <DetailItem label="Department">{detail.data.department_name}</DetailItem>}
                {detail.data.responsible_person && <DetailItem label="Handled By">{detail.data.responsible_person}</DetailItem>}
                {detail.data.remarks && (
                  <div style={{ gridColumn: '1 / -1' }}>
                    <DetailItem label="Remarks">{detail.data.remarks}</DetailItem>
                  </div>
                )}
              </DetailGrid>
            </div>

            <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>Sr.</th>
                    <th>Item</th>
                    <th>Category</th>
                    <th>UOM</th>
                    <th className="right">Avail. Before</th>
                    <th className="right">Scrap Qty</th>
                    <th className="right">Balance After</th>
                    <th className="right">Current Live Stock</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.data.lines.map((l) => (
                    <tr key={l.id}>
                      <td className="num cell-muted">{l.line_no}</td>
                      <td>
                        <div className="cell-code">{l.item_code}</div>
                        <div className="cell-strong">{l.item_name || l.item_description}</div>
                        <SpecCell spec={l.item_specification} itemCode={l.item_code} itemName={l.item_name} />
                      </td>
                      <td className="cell-muted">{text(l.item_category)}</td>
                      <td>{toShortUom(l.uom_code)}</td>
                      <td className="right num cell-muted">{qty(l.before_stock_qty ?? l.live_stock_qty ?? 0)}</td>
                      <td className="right num cell-strong" style={{ color: 'var(--danger-700)' }}>{qty(l.qty)}</td>
                      <td className="right num cell-strong">{qty(l.balance_after_qty ?? 0)}</td>
                      <td className="right num cell-muted">{qty(l.live_stock_qty ?? 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Drawer>

      <ConfirmDialog
        open={confirmAct !== null}
        onClose={() => setConfirmAct(null)}
        onConfirm={() => confirmAct && actMut.mutate({ kind: confirmAct.kind, id: confirmAct.row.id, note: actReason })}
        loading={actMut.isPending}
        title={
          confirmAct?.kind === 'complete' ? `Confirm Scrap for ${confirmAct.row.loss_no}?`
            : confirmAct?.kind === 'approve' ? `Approve ${confirmAct.row.loss_no} & Deduct Stock?`
            : confirmAct?.kind === 'reject' ? `Reject ${confirmAct?.row.loss_no}?`
            : `Cancel ${confirmAct?.row.loss_no}?`
        }
        confirmLabel={
          confirmAct?.kind === 'complete' ? 'Confirm & Scrap Stock'
            : confirmAct?.kind === 'approve' ? 'Approve & Deduct Stock'
            : confirmAct?.kind === 'reject' ? 'Reject Entry'
            : confirmAct?.row.stock_deducted ? 'Cancel & Reverse Stock' : 'Cancel Draft'
        }
        variant={confirmAct?.kind === 'complete' || confirmAct?.kind === 'approve' ? 'primary' : 'danger'}
        requireReason={false}
        reasonLabel="Notes / Reason (optional)"
        reasonValue={actReason}
        onReasonChange={setActReason}
        message={
          confirmAct?.kind === 'complete' || confirmAct?.kind === 'approve'
            ? 'Confirming will record this scrap in the stock ledger (LOSS/SCRAP movement), deduct quantities from Available Live Stock, and sync to Google Sheets.'
            : confirmAct?.kind === 'reject'
              ? 'Rejecting closes this entry without changing any stock quantities.'
              : confirmAct?.row.stock_deducted
                ? 'Cancelling reverses the previously deducted stock back to Store Live Stock.'
                : 'Cancelling marks this draft as Cancelled without affecting stock.'
        }
      />

      <Modal
        open={previewHtml !== null}
        onClose={() => setPreviewHtml(null)}
        title={`Loss & Destroy Report — ${previewTitle}`}
        size="xl"
        footer={<Button variant="primary" onClick={() => setPreviewHtml(null)}>Close</Button>}
      >
        <iframe
          title={previewTitle}
          srcDoc={previewHtml ?? ''}
          style={{ width: '100%', height: '70vh', border: '1px solid var(--border)', borderRadius: 6, background: '#fff' }}
        />
      </Modal>
    </>
  );
}
