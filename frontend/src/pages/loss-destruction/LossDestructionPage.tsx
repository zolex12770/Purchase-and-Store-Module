import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Download, Printer, CheckCircle2, XCircle, Ban, Trash2, Eye } from 'lucide-react';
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
  StatusBadge, ConfirmDialog, DetailGrid, DetailItem, LoadingBlock,
} from '../../components/ui';
import { qty, money, count, formatDate, formatDateTime, text, today } from '../../lib/format';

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
  status: string;
  stock_deducted: boolean;
  line_count: number;
  total_qty: string;
  total_value: string;
  created_by_name: string | null;
  approved_by_name: string | null;
}

interface LossLine {
  id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  uom_code: string | null;
  qty: string;
  estimated_value: string;
  live_stock_qty: string;
  rack_code?: string | null;
  reason: string;
}

interface LossDetail extends LossRow {
  remarks: string;
  approval_notes: string;
  approved_at: string | null;
  rejected_by_name: string | null;
  rejection_reason: string;
  cancel_reason: string;
  created_at: string;
  lines: LossLine[];
}

interface DraftLine {
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
  uomCode: string;
  liveStockQty: string;
  qty: string;
  estimatedValue: string;
  rackId: string;
  reason: string;
}

const LOSS_TYPE_OPTIONS = [
  { value: 'DAMAGED', label: 'Damaged' },
  { value: 'LOST', label: 'Lost / Missing' },
  { value: 'EXPIRED', label: 'Expired' },
  { value: 'UNUSABLE', label: 'Unusable' },
  { value: 'SCRAP', label: 'Scrap / Destruction' },
];

export default function LossDestructionPage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();
  const { options: departments } = useLookupOptions('DEPARTMENT');

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [lossType, setLossType] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [createOpen, setCreateOpen] = useState(false);
  const [entryDate, setEntryDate] = useState(() => today());
  const [entryType, setEntryType] = useState('DAMAGED');
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const [responsiblePerson, setResponsiblePerson] = useState('');
  const [reason, setReason] = useState('');
  const [remarks, setRemarks] = useState('');
  const [draftLines, setDraftLines] = useState<DraftLine[]>([
    { itemId: null, itemCode: '', itemDescription: '', uomCode: '', liveStockQty: '0', qty: '', estimatedValue: '0', rackId: '', reason: '' },
  ]);

  const [detailId, setDetailId] = useState<number | null>(null);
  const [confirmAct, setConfirmAct] = useState<{ kind: 'approve' | 'reject' | 'cancel'; row: LossRow } | null>(null);
  const [actReason, setActReason] = useState('');
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewTitle, setPreviewTitle] = useState('');

  const racks = useQuery({
    queryKey: ['racks', 'picker'],
    queryFn: () => api.getWithMeta<{ id: number; rack_code: string; rack_name: string }[], PageMeta>('/racks?pageSize=200&activeOnly=true'),
    enabled: createOpen,
  });

  const query = qs({ page, pageSize, search: search || undefined, status: status || undefined, lossType: lossType || undefined });

  const list = useQuery({
    queryKey: ['loss-destruction', query],
    queryFn: () => api.getWithMeta<LossRow[], PageMeta & { summary?: Record<string, string> }>(`/loss-destruction${query}`),
  });

  const detail = useQuery({
    queryKey: ['loss-destruction', 'detail', detailId],
    queryFn: () => api.get<LossDetail>(`/loss-destruction/${detailId}`),
    enabled: detailId !== null,
  });

  const createMut = useMutation({
    mutationFn: () => {
      const validLines = draftLines.filter((l) => l.itemId && Number(l.qty) > 0);
      if (!reason.trim()) throw new Error('Reason is required.');
      if (validLines.length === 0) throw new Error('Add at least one item with positive quantity.');
      return api.post<LossDetail>('/loss-destruction', {
        entryDate,
        lossType: entryType,
        departmentId,
        responsiblePerson: responsiblePerson.trim(),
        reason: reason.trim(),
        remarks: remarks.trim(),
        submit: true,
        lines: validLines.map((l) => ({
          itemId: l.itemId,
          qty: Number(l.qty),
          estimatedValue: Number(l.estimatedValue || 0),
          rackId: l.rackId ? Number(l.rackId) : null,
          reason: l.reason.trim(),
        })),
      });
    },
    onSuccess: (created) => {
      toast.success(`Recorded ${created.loss_no}`, 'Submitted for approval. Live stock has NOT been deducted yet.');
      setCreateOpen(false);
      setReason(''); setRemarks(''); setResponsiblePerson(''); setDepartmentId(null);
      setDraftLines([{ itemId: null, itemCode: '', itemDescription: '', uomCode: '', liveStockQty: '0', qty: '', estimatedValue: '0', rackId: '', reason: '' }]);
      void qc.invalidateQueries({ queryKey: ['loss-destruction'] });
    },
    onError: (e) => toast.fromError(e, 'Could not record entry'),
  });

  const actMut = useMutation({
    mutationFn: ({ kind, id, note }: { kind: 'approve' | 'reject' | 'cancel'; id: number; note: string }) =>
      api.post<LossDetail>(`/loss-destruction/${id}/${kind}`, { reason: note }),
    onSuccess: (res, vars) => {
      toast.success(
        vars.kind === 'approve'
          ? `Approved ${res.loss_no} — stock adjusted`
          : vars.kind === 'reject'
            ? `Rejected ${res.loss_no} — stock untouched`
            : `Cancelled ${res.loss_no}`,
      );
      setConfirmAct(null);
      setActReason('');
      void qc.invalidateQueries({ queryKey: ['loss-destruction'] });
      void qc.invalidateQueries({ queryKey: ['items'] });
      void qc.invalidateQueries({ queryKey: ['racks'] });
    },
    onError: (e) => toast.fromError(e, 'Action failed'),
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

  const columns: Column<LossRow>[] = [
    { key: 'no', header: 'Entry No', render: (r) => <span className="cell-code">{r.loss_no}</span> },
    { key: 'date', header: 'Date', render: (r) => formatDate(r.entry_date) },
    { key: 'type', header: 'Loss Type', render: (r) => <span className="chip">{r.loss_type}</span> },
    { key: 'dept', header: 'Department', render: (r) => text(r.department_name) },
    { key: 'person', header: 'Responsible', render: (r) => text(r.responsible_person) },
    { key: 'qty', header: 'Total Qty', align: 'right', render: (r) => <span className="num cell-strong">{qty(r.total_qty)}</span> },
    { key: 'val', header: 'Est. Value', align: 'right', render: (r) => <span className="num">{money(r.total_value)}</span> },
    { key: 'status', header: 'Status', align: 'center', render: (r) => <StatusBadge status={r.status} /> },
    {
      key: 'act', header: '', align: 'right', locked: true, width: '110px',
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
        title="Loss & Destruction Management"
        subtitle="Record damaged, lost, expired, or unusable stock with mandatory approval before inventory adjustment"
        breadcrumbs={[{ label: 'Inventory & Stock', to: '/inventory' }, { label: 'Loss & Destruction' }]}
        actions={
          <>
            {can('loss_destruction.export') && (
              <Button
                variant="secondary" size="sm" icon={<Download size={13} />}
                onClick={() => void download(`/loss-destruction/export${query}`, 'loss-destruction-register.xlsx')}
              >
                Export Excel
              </Button>
            )}
            {can('loss_destruction.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                Record Loss / Destruction
              </Button>
            )}
          </>
        }
      />

      <div style={{ marginBottom: 'var(--sp-3)' }}>
        <Banner tone="info">
          <strong>Approval Gate:</strong> Creating a Loss & Destruction entry records the incident only — store stock is adjusted strictly after authorised approval.
        </Banner>
      </div>

      {summary && (
        <StatGrid min={170} style={{ marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Total Entries" value={count(Number(summary.total_cnt ?? 0))} />
          <StatTile label="Pending Approval" value={count(Number(summary.pending_cnt ?? 0))} tone="warning" />
          <StatTile label="Approved (Adjusted)" value={count(Number(summary.approved_cnt ?? 0))} tone="success" />
          <StatTile label="Rejected" value={count(Number(summary.rejected_cnt ?? 0))} tone="danger" />
          <StatTile label="Cancelled" value={count(Number(summary.cancelled_cnt ?? 0))} />
        </StatGrid>
      )}

      <Card style={{ marginBottom: 'var(--sp-3)' }}>
        <CardBody style={{ padding: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <Input
              className="input-sm" style={{ maxWidth: 280 }}
              value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search entry no, item, reason, person…"
            />
            <Select
              className="input-sm" style={{ width: 170 }} value={lossType}
              onChange={(e) => { setLossType(e.target.value); setPage(1); }}
              options={LOSS_TYPE_OPTIONS} placeholder="All loss types"
            />
            <Select
              className="input-sm" style={{ width: 180 }} value={status}
              onChange={(e) => { setStatus(e.target.value); setPage(1); }}
              options={[
                { value: 'PENDING_APPROVAL', label: 'Pending Approval' },
                { value: 'APPROVED', label: 'Approved' },
                { value: 'REJECTED', label: 'Rejected' },
                { value: 'CANCELLED', label: 'Cancelled' },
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
        emptyTitle="No loss or destruction entries"
        emptyMessage="Record damaged, lost, expired, or unusable items for approval and controlled write-off."
      />

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Record Loss & Destruction Entry"
        subtitle="Stock is adjusted only after an authorised approver approves this entry"
        size="xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={createMut.isPending} onClick={() => createMut.mutate()}>
              Submit for Approval
            </Button>
          </>
        }
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12, marginBottom: 14 }}>
          <Field label="Entry Date" required><Input type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} /></Field>
          <Field label="Loss Category" required><Select value={entryType} onChange={(e) => setEntryType(e.target.value)} options={LOSS_TYPE_OPTIONS} /></Field>
          <Field label="Department"><Select value={departmentId ?? ''} onChange={(e) => setDepartmentId(e.target.value ? Number(e.target.value) : null)} options={departments} placeholder="Select department…" /></Field>
          <Field label="Responsible Person"><Input value={responsiblePerson} onChange={(e) => setResponsiblePerson(e.target.value)} placeholder="Employee / custodian name" /></Field>
          <Field label="Primary Reason" required span="full"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why was this material damaged, lost, or expired?" /></Field>
          <Field label="Remarks" span="full"><Textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={2} placeholder="Optional remarks" /></Field>
        </div>

        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <strong style={{ fontSize: 'var(--text-sm)' }}>Affected Items</strong>
          <Button
            size="sm" variant="secondary" icon={<Plus size={13} />}
            onClick={() => setDraftLines((prev) => [...prev, { itemId: null, itemCode: '', itemDescription: '', uomCode: '', liveStockQty: '0', qty: '', estimatedValue: '0', rackId: '', reason: '' }])}
          >
            Add Item Row
          </Button>
        </div>

        <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
          <table className="table table-compact">
            <thead>
              <tr>
                <th style={{ minWidth: 250 }}>Item</th>
                <th className="right" style={{ width: 95 }}>Live Stock</th>
                <th style={{ width: 140 }}>Rack (optional)</th>
                <th style={{ width: 110 }}>Qty</th>
                <th style={{ width: 110 }}>Est. Value</th>
                <th>Line Note</th>
                <th style={{ width: 42 }} />
              </tr>
            </thead>
            <tbody>
              {draftLines.map((l, idx) => (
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
                          itemDescription: itm?.item_description ?? '',
                          uomCode: itm?.uom_code ?? '',
                          liveStockQty: String(itm?.live_stock_qty ?? '0'),
                        })));
                      }}
                    />
                  </td>
                  <td className="right num cell-muted">{l.itemId ? `${qty(l.liveStockQty)} ${text(l.uomCode)}`.trim() : '—'}</td>
                  <td>
                    <Select
                      className="input-sm" value={l.rackId}
                      onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, rackId: e.target.value } : x)))}
                      options={rackOptions} placeholder="Auto"
                    />
                  </td>
                  <td>
                    <Input numeric type="number" step="0.0001" min="0" value={l.qty}
                           onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: e.target.value } : x)))} />
                  </td>
                  <td>
                    <Input numeric type="number" step="0.01" min="0" value={l.estimatedValue}
                           onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, estimatedValue: e.target.value } : x)))} />
                  </td>
                  <td>
                    <Input value={l.reason}
                           onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, reason: e.target.value } : x)))} placeholder="Optional" />
                  </td>
                  <td>
                    {draftLines.length > 1 && (
                      <Button variant="ghost" size="sm" onClick={() => setDraftLines((prev) => prev.filter((_, i) => i !== idx))}>
                        <Trash2 size={13} />
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Modal>

      <Drawer
        open={detailId !== null}
        onClose={() => setDetailId(null)}
        title={detail.data?.loss_no ?? 'Loss & Destruction Entry'}
        subtitle={detail.data ? `${detail.data.loss_type} · ${formatDate(detail.data.entry_date)}` : undefined}
        wide
      >
        {detail.isLoading || !detail.data ? (
          <LoadingBlock />
        ) : (
          <>
            <div className="row" style={{ gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
              <StatusBadge status={detail.data.status} />
              <span className="chip">{detail.data.stock_deducted ? 'Stock Adjusted' : 'Stock Untouched'}</span>
              <div className="spacer" />
              {can('loss_destruction.approve') && (detail.data.status === 'PENDING_APPROVAL' || detail.data.status === 'DRAFT') && (
                <>
                  <Button size="sm" variant="primary" icon={<CheckCircle2 size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'approve', row: detail.data! }); }}>
                    Approve & Deduct Stock
                  </Button>
                  <Button size="sm" variant="danger" icon={<XCircle size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'reject', row: detail.data! }); }}>
                    Reject
                  </Button>
                </>
              )}
              {can('loss_destruction.approve') && detail.data.status === 'APPROVED' && (
                <Button size="sm" variant="danger" icon={<Ban size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'cancel', row: detail.data! }); }}>
                  Cancel & Reverse Stock
                </Button>
              )}
              {can('loss_destruction.print') && (
                <>
                  <Button size="sm" variant="secondary" icon={<Printer size={13} />} onClick={() => void openPrintPreview(detail.data!)}>Print</Button>
                  <Button size="sm" variant="secondary" icon={<Download size={13} />} onClick={() => void download(`/loss-destruction/${detail.data!.id}/pdf`, `${detail.data!.loss_no}.pdf`)}>PDF</Button>
                </>
              )}
            </div>

            <div style={{ marginBottom: 16 }}><DetailGrid cols={2}>
              <DetailItem label="Loss Category">{detail.data.loss_type}</DetailItem>
              <DetailItem label="Department">{text(detail.data.department_name)}</DetailItem>
              <DetailItem label="Responsible Person">{text(detail.data.responsible_person)}</DetailItem>
              <DetailItem label="Created By">{text(detail.data.created_by_name)} ({formatDateTime(detail.data.created_at)})</DetailItem>
              <div style={{ gridColumn: '1 / -1' }}>
                <DetailItem label="Reason">{text(detail.data.reason)}</DetailItem>
              </div>
              {detail.data.approved_by_name && (
                <DetailItem label="Approved By">{detail.data.approved_by_name} {detail.data.approved_at ? `(${formatDateTime(detail.data.approved_at)})` : ''}</DetailItem>
              )}
              {detail.data.rejected_by_name && (
                <DetailItem label="Rejected By">{detail.data.rejected_by_name} {detail.data.rejection_reason ? `· ${detail.data.rejection_reason}` : ''}</DetailItem>
              )}
            </DetailGrid></div>

            <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Item</th>
                    <th>Rack</th>
                    <th className="right">Loss Qty</th>
                    <th>UOM</th>
                    <th className="right">Est. Value</th>
                    <th className="right">Live Stock</th>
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
                      <td className="mono cell-muted">{text(l.rack_code)}</td>
                      <td className="right num cell-strong">{qty(l.qty)}</td>
                      <td>{text(l.uom_code)}</td>
                      <td className="right num">{money(l.estimated_value)}</td>
                      <td className="right num cell-muted">{qty(l.live_stock_qty)}</td>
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
          confirmAct?.kind === 'approve' ? `Approve ${confirmAct.row.loss_no} & Deduct Stock?`
            : confirmAct?.kind === 'reject' ? `Reject ${confirmAct?.row.loss_no}?`
            : `Cancel ${confirmAct?.row.loss_no} & Reverse Stock?`
        }
        confirmLabel={confirmAct?.kind === 'approve' ? 'Approve & Deduct Stock' : confirmAct?.kind === 'reject' ? 'Reject Entry' : 'Cancel & Reverse'}
        variant={confirmAct?.kind === 'approve' ? 'primary' : 'danger'}
        requireReason={false}
        reasonLabel="Notes / Reason (optional)"
        reasonValue={actReason}
        onReasonChange={setActReason}
        message={
          confirmAct?.kind === 'approve'
            ? 'Approving will permanently record this write-off in the stock ledger and deduct the approved quantities from Live Stock.'
            : confirmAct?.kind === 'reject'
              ? 'Rejecting closes this request without changing any stock quantities.'
              : 'Cancelling reverses the previously deducted stock back to Store Live Stock.'
        }
      />

      <Modal
        open={previewHtml !== null}
        onClose={() => setPreviewHtml(null)}
        title={`Loss & Destruction Report — ${previewTitle}`}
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
