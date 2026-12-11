import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Download, Printer, CheckCircle2, Send, Ban, Trash2, Eye } from 'lucide-react';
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
  Button, Card, CardBody, Modal, Drawer, Field, Input, Select, Textarea,
  Checkbox, StatusBadge, ConfirmDialog, DetailGrid, DetailItem, LoadingBlock,
} from '../../components/ui';
import { qty, count, formatDate, formatDateTime, text, today } from '../../lib/format';

interface NrgpRow {
  id: number;
  nrgp_no: string;
  financial_year: string;
  nrgp_date: string;
  nrgp_time: string;
  party_name: string;
  party_contact: string;
  department_name: string;
  vehicle_no: string;
  reason: string;
  status: string;
  deduct_stock: boolean;
  stock_deducted: boolean;
  line_count: number;
  total_qty: string;
  created_by_name: string | null;
  approved_by_name: string | null;
}

interface NrgpLine {
  id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  uom_code: string | null;
  qty: string;
  live_stock_qty: string;
  rack_code?: string | null;
  remarks: string;
}

interface NrgpDetail extends NrgpRow {
  party_address: string;
  remarks: string;
  approval_notes: string;
  issued_by_name: string | null;
  issued_at: string | null;
  approved_at: string | null;
  cancelled_by_name: string | null;
  cancelled_at: string | null;
  cancel_reason: string;
  created_at: string;
  lines: NrgpLine[];
}

interface DraftLine {
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
  uomCode: string;
  liveStockQty: string;
  qty: string;
  remarks: string;
}

const STATUS_FILTERS = [
  { value: '', label: 'All statuses' },
  { value: 'PENDING_APPROVAL', label: 'Pending Approval' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'ISSUED', label: 'Issued' },
  { value: 'DRAFT', label: 'Draft' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

export default function NrgpPage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();
  const { options: departments } = useLookupOptions('DEPARTMENT');

  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [createOpen, setCreateOpen] = useState(false);
  const [partyName, setPartyName] = useState('');
  const [partyContact, setPartyContact] = useState('');
  const [partyAddress, setPartyAddress] = useState('');
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const [vehicleNo, setVehicleNo] = useState('');
  const [nrgpDate, setNrgpDate] = useState(() => today());
  const [reason, setReason] = useState('');
  const [remarks, setRemarks] = useState('');
  const [deductStock, setDeductStock] = useState(true);
  const [draftLines, setDraftLines] = useState<DraftLine[]>([
    { itemId: null, itemCode: '', itemDescription: '', uomCode: '', liveStockQty: '0', qty: '', remarks: '' },
  ]);

  const [detailId, setDetailId] = useState<number | null>(null);
  const [confirmAct, setConfirmAct] = useState<{ kind: 'approve' | 'issue' | 'cancel'; row: NrgpRow } | null>(null);
  const [actReason, setActReason] = useState('');
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewTitle, setPreviewTitle] = useState('');

  const query = qs({ page, pageSize, search: search || undefined, status: status || undefined });

  const list = useQuery({
    queryKey: ['nrgp', query],
    queryFn: () => api.getWithMeta<NrgpRow[], PageMeta & { summary?: Record<string, string> }>(`/nrgp${query}`),
  });

  const detail = useQuery({
    queryKey: ['nrgp', 'detail', detailId],
    queryFn: () => api.get<NrgpDetail>(`/nrgp/${detailId}`),
    enabled: detailId !== null,
  });

  const createMut = useMutation({
    mutationFn: () => {
      const validLines = draftLines.filter((l) => l.itemId && Number(l.qty) > 0);
      if (!partyName.trim()) throw new Error('Party / recipient name is required.');
      if (validLines.length === 0) throw new Error('Add at least one item with positive quantity.');
      return api.post<NrgpDetail>('/nrgp', {
        nrgpDate,
        partyName: partyName.trim(),
        partyContact: partyContact.trim(),
        partyAddress: partyAddress.trim(),
        departmentId,
        vehicleNo: vehicleNo.trim(),
        reason: reason.trim(),
        remarks: remarks.trim(),
        deductStock,
        submit: true,
        lines: validLines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty), remarks: l.remarks.trim() })),
      });
    },
    onSuccess: (created) => {
      toast.success(`Created ${created.nrgp_no}`, 'Non-Returnable Gate Pass recorded.');
      setCreateOpen(false);
      setPartyName(''); setPartyContact(''); setPartyAddress(''); setVehicleNo('');
      setReason(''); setRemarks(''); setDepartmentId(null);
      setDraftLines([{ itemId: null, itemCode: '', itemDescription: '', uomCode: '', liveStockQty: '0', qty: '', remarks: '' }]);
      void qc.invalidateQueries({ queryKey: ['nrgp'] });
    },
    onError: (e) => toast.fromError(e, 'Could not create NRGP'),
  });

  const actMut = useMutation({
    mutationFn: ({ kind, id, note }: { kind: 'approve' | 'issue' | 'cancel'; id: number; note: string }) =>
      api.post<NrgpDetail>(`/nrgp/${id}/${kind}`, { reason: note }),
    onSuccess: (res, vars) => {
      toast.success(
        vars.kind === 'approve' ? `Approved ${res.nrgp_no}` : vars.kind === 'issue' ? `Issued ${res.nrgp_no}` : `Cancelled ${res.nrgp_no}`,
      );
      setConfirmAct(null);
      setActReason('');
      void qc.invalidateQueries({ queryKey: ['nrgp'] });
      void qc.invalidateQueries({ queryKey: ['items'] });
    },
    onError: (e) => toast.fromError(e, 'NRGP action failed'),
  });

  const openPrintPreview = async (row: NrgpRow) => {
    try {
      const html = await fetchHtml(`/nrgp/${row.id}/print-view`);
      setPreviewTitle(row.nrgp_no);
      setPreviewHtml(html);
    } catch (e) {
      toast.fromError(e, 'Could not open NRGP preview');
    }
  };

  const summary = list.data?.meta.summary;

  const columns: Column<NrgpRow>[] = [
    { key: 'no', header: 'NRGP No', render: (r) => <span className="cell-code">{r.nrgp_no}</span> },
    { key: 'date', header: 'Date', render: (r) => formatDate(r.nrgp_date) },
    { key: 'party', header: 'Party / Recipient', render: (r) => <span className="cell-strong">{r.party_name}</span> },
    { key: 'dept', header: 'Department', render: (r) => text(r.department_name) },
    { key: 'vehicle', header: 'Vehicle No.', render: (r) => <span className="mono">{text(r.vehicle_no)}</span> },
    { key: 'items', header: 'Items', align: 'right', render: (r) => <span className="num">{count(r.line_count)}</span> },
    { key: 'qty', header: 'Total Qty', align: 'right', render: (r) => <span className="num cell-strong">{qty(r.total_qty)}</span> },
    { key: 'status', header: 'Status', align: 'center', render: (r) => <StatusBadge status={r.status} /> },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '130px',
      render: (r) => (
        <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" size="sm" title="View" onClick={() => setDetailId(r.id)}><Eye size={13} /></Button>
          {can('nrgp.print') && (
            <Button variant="ghost" size="sm" title="Print / PDF" onClick={() => void openPrintPreview(r)}><Printer size={13} /></Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <>
      <PageHeader
        title="Non-Returnable Gate Pass (NRGP)"
        subtitle="Manage non-returnable outward material gate passes, approvals, and stock issue history"
        breadcrumbs={[{ label: 'Inventory & Stock', to: '/inventory' }, { label: 'NRGP' }]}
        actions={
          <>
            {can('nrgp.export') && (
              <Button
                variant="secondary" size="sm" icon={<Download size={13} />}
                onClick={() => void download(`/nrgp/export${query}`, 'nrgp-register.xlsx')}
              >
                Export Excel
              </Button>
            )}
            {can('nrgp.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => setCreateOpen(true)}>
                Create NRGP
              </Button>
            )}
          </>
        }
      />

      {summary && (
        <StatGrid min={170} style={{ marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Total Gate Passes" value={count(Number(summary.total_cnt ?? 0))} />
          <StatTile label="Pending Approval" value={count(Number(summary.pending_cnt ?? 0))} tone="warning" />
          <StatTile label="Approved" value={count(Number(summary.approved_cnt ?? 0))} tone="info" />
          <StatTile label="Issued" value={count(Number(summary.issued_cnt ?? 0))} tone="success" />
          <StatTile label="Cancelled" value={count(Number(summary.cancelled_cnt ?? 0))} tone="danger" />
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
              placeholder="Search NRGP no, party, item, vehicle…"
            />
            <Select
              className="input-sm"
              style={{ width: 190 }}
              value={status}
              onChange={(e) => { setStatus(e.target.value); setPage(1); }}
              options={STATUS_FILTERS}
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
        emptyTitle="No gate passes recorded"
        emptyMessage="Create a Non-Returnable Gate Pass to track non-returnable outward material."
      />

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create Non-Returnable Gate Pass (NRGP)"
        size="xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={createMut.isPending} onClick={() => createMut.mutate()}>
              Save Gate Pass
            </Button>
          </>
        }
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12, marginBottom: 14 }}>
          <Field label="Gate Pass Date" required>
            <Input type="date" value={nrgpDate} onChange={(e) => setNrgpDate(e.target.value)} />
          </Field>
          <Field label="Party / Recipient Name" required>
            <Input value={partyName} onChange={(e) => setPartyName(e.target.value)} placeholder="Vendor / party / person" />
          </Field>
          <Field label="Contact / Phone">
            <Input value={partyContact} onChange={(e) => setPartyContact(e.target.value)} placeholder="Phone or email" />
          </Field>
          <Field label="Department">
            <Select
              value={departmentId ?? ''}
              onChange={(e) => setDepartmentId(e.target.value ? Number(e.target.value) : null)}
              options={departments}
              placeholder="Select department…"
            />
          </Field>
          <Field label="Vehicle No.">
            <Input value={vehicleNo} onChange={(e) => setVehicleNo(e.target.value)} placeholder="e.g. GJ-01-XX-1234" />
          </Field>
          <Field label="Reason / Purpose">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Non-returnable outward reason" />
          </Field>
          <Field label="Party Address" span="full">
            <Input value={partyAddress} onChange={(e) => setPartyAddress(e.target.value)} placeholder="Destination address" />
          </Field>
          <Field label="Remarks" span="full">
            <Textarea value={remarks} onChange={(e) => setRemarks(e.target.value)} rows={2} placeholder="Optional gate pass notes" />
          </Field>
          <div className="field-span-full">
            <Checkbox
              label="Deduct store stock when this NRGP is issued"
              checked={deductStock}
              onChange={setDeductStock}
            />
          </div>
        </div>

        <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <strong style={{ fontSize: 'var(--text-sm)' }}>Gate Pass Items</strong>
          <Button
            size="sm" variant="secondary" icon={<Plus size={13} />}
            onClick={() => setDraftLines((prev) => [...prev, { itemId: null, itemCode: '', itemDescription: '', uomCode: '', liveStockQty: '0', qty: '', remarks: '' }])}
          >
            Add Row
          </Button>
        </div>

        <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
          <table className="table table-compact">
            <thead>
              <tr>
                <th style={{ minWidth: 260 }}>Item</th>
                <th className="right" style={{ width: 100 }}>Live Stock</th>
                <th style={{ width: 120 }}>Qty</th>
                <th style={{ width: 70 }}>UOM</th>
                <th>Line Remark</th>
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
                  <td className="right num cell-muted">{l.itemId ? qty(l.liveStockQty) : '—'}</td>
                  <td>
                    <Input
                      numeric type="number" step="0.0001" min="0"
                      value={l.qty}
                      onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: e.target.value } : x)))}
                      placeholder="0"
                    />
                  </td>
                  <td className="center cell-muted">{text(l.uomCode)}</td>
                  <td>
                    <Input
                      value={l.remarks}
                      onChange={(e) => setDraftLines((prev) => prev.map((x, i) => (i === idx ? { ...x, remarks: e.target.value } : x)))}
                      placeholder="Optional"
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
              ))}
            </tbody>
          </table>
        </div>
      </Modal>

      <Drawer
        open={detailId !== null}
        onClose={() => setDetailId(null)}
        title={detail.data?.nrgp_no ?? 'NRGP Details'}
        subtitle={detail.data ? `${detail.data.party_name} · ${formatDate(detail.data.nrgp_date)}` : undefined}
        wide
      >
        {detail.isLoading || !detail.data ? (
          <LoadingBlock />
        ) : (
          <>
            <div className="row" style={{ gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
              <StatusBadge status={detail.data.status} />
              {detail.data.stock_deducted && <span className="chip">Stock Deducted</span>}
              <div className="spacer" />
              {can('nrgp.approve') && (detail.data.status === 'PENDING_APPROVAL' || detail.data.status === 'DRAFT') && (
                <Button size="sm" variant="secondary" icon={<CheckCircle2 size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'approve', row: detail.data! }); }}>
                  Approve
                </Button>
              )}
              {can('nrgp.approve') && (detail.data.status === 'APPROVED' || detail.data.status === 'PENDING_APPROVAL') && (
                <Button size="sm" variant="primary" icon={<Send size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'issue', row: detail.data! }); }}>
                  Issue Gate Pass
                </Button>
              )}
              {can('nrgp.approve') && detail.data.status !== 'CANCELLED' && (
                <Button size="sm" variant="danger" icon={<Ban size={13} />} onClick={() => { setActReason(''); setConfirmAct({ kind: 'cancel', row: detail.data! }); }}>
                  Cancel
                </Button>
              )}
              {can('nrgp.print') && (
                <>
                  <Button size="sm" variant="secondary" icon={<Printer size={13} />} onClick={() => void openPrintPreview(detail.data!)}>Print</Button>
                  <Button size="sm" variant="secondary" icon={<Download size={13} />} onClick={() => void download(`/nrgp/${detail.data!.id}/pdf`, `${detail.data!.nrgp_no}.pdf`)}>PDF</Button>
                </>
              )}
            </div>

            <div style={{ marginBottom: 16 }}><DetailGrid cols={2}>
              <DetailItem label="Party / Recipient">{detail.data.party_name}</DetailItem>
              <DetailItem label="Department">{text(detail.data.department_name)}</DetailItem>
              <DetailItem label="Contact">{text(detail.data.party_contact)}</DetailItem>
              <DetailItem label="Vehicle No.">{text(detail.data.vehicle_no)}</DetailItem>
              <DetailItem label="Reason">{text(detail.data.reason)}</DetailItem>
              <DetailItem label="Created By">{text(detail.data.created_by_name)} ({formatDateTime(detail.data.created_at)})</DetailItem>
              {detail.data.approved_by_name && (
                <DetailItem label="Approved By">{detail.data.approved_by_name} {detail.data.approved_at ? `(${formatDateTime(detail.data.approved_at)})` : ''}</DetailItem>
              )}
              {detail.data.issued_by_name && (
                <DetailItem label="Issued By">{detail.data.issued_by_name} {detail.data.issued_at ? `(${formatDateTime(detail.data.issued_at)})` : ''}</DetailItem>
              )}
              {detail.data.cancel_reason && (
                <div style={{ gridColumn: '1 / -1' }}>
                  <DetailItem label="Cancel Reason">{detail.data.cancel_reason}</DetailItem>
                </div>
              )}
            </DetailGrid></div>

            <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Item</th>
                    <th className="right">Qty</th>
                    <th>UOM</th>
                    <th className="right">Live Stock</th>
                    <th>Remarks</th>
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
                      <td className="right num cell-strong">{qty(l.qty)}</td>
                      <td>{text(l.uom_code)}</td>
                      <td className="right num cell-muted">{qty(l.live_stock_qty)}</td>
                      <td className="cell-muted">{text(l.remarks)}</td>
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
          confirmAct?.kind === 'approve' ? `Approve ${confirmAct.row.nrgp_no}?`
            : confirmAct?.kind === 'issue' ? `Issue ${confirmAct?.row.nrgp_no}?`
            : `Cancel ${confirmAct?.row.nrgp_no}?`
        }
        confirmLabel={confirmAct?.kind === 'approve' ? 'Approve' : confirmAct?.kind === 'issue' ? 'Issue Gate Pass' : 'Cancel NRGP'}
        variant={confirmAct?.kind === 'cancel' ? 'danger' : 'primary'}
        requireReason={false}
        reasonLabel="Notes / Reason (optional)"
        reasonValue={actReason}
        onReasonChange={setActReason}
        message={
          confirmAct?.kind === 'issue'
            ? (confirmAct.row.deduct_stock ? 'Issuing this gate pass will deduct the listed quantities from Store Live Stock and Rack allocations.' : 'Marks this NRGP as issued without changing store stock.')
            : confirmAct?.kind === 'cancel'
              ? 'Cancelling a gate pass reverses any deducted stock back to Store Live Stock.'
              : 'Approves this gate pass so Store can issue the material.'
        }
      />

      <Modal
        open={previewHtml !== null}
        onClose={() => setPreviewHtml(null)}
        title={`NRGP Print Preview — ${previewTitle}`}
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
