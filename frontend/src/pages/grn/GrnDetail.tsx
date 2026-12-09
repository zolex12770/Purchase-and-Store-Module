/**
 * GRN — document view (SRS §12; GRN module reconstruction).
 *
 * Handles all three shapes a GRN can now have: single-PO (the old common
 * case), multi-PO (several purchase orders combined into one receipt, each
 * line still tracing its own PO), and Direct (no purchase order at all).
 *
 * Opened straight from Receive Material (or right after posting here), it is
 * step 4 of the owner's four, Print/View: the step bar, what was saved, and
 * Print / PDF / Labels within reach.
 */
import { useEffect, useMemo, useState } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Pencil, Send, Ban, Trash2, ShoppingCart, Tag } from 'lucide-react';
import { api } from '../../lib/api';
import { ItemHistoryModal, ItemHistoryButton } from '../../components/ItemHistoryModal';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal'; // p2-docs
import { DocumentActionBar, EmbeddedDocumentPreview } from '../../components/DocumentActionBar';
import { useSubmitOnce, useSubmitGuard, isOutcomeUnknown } from '../../lib/submission';
import { statusMeta } from '../../lib/status';
import { grnSavedStep } from '../../lib/grnPick';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader, PrintHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, CardHeader, StatusBadge, Badge, ConfirmDialog,
  DetailItem, DetailGrid, LoadingBlock, ErrorState, Segmented,
} from '../../components/ui';
import { StatTile } from '../../components/KpiCard';
import { HelpStrip, StepBar } from '../../components/simple';
import { money, qty, formatDate, formatDateTime, count, text } from '../../lib/format';
import { withFy } from '../../lib/financialYear';
import { qcBadgeLabel, lineQc, hasLots, savedNote, type JustSaved } from '../../lib/grnQc';
import { refreshAfterGrnChange } from '../../lib/grnRefresh';
import { excessLinesFromError, withExcess, type ExcessConfirmation, type ExcessLine } from '../../lib/excessQty';
import { ExcessConfirmDialog } from '../../components/ExcessConfirmDialog';
import { WorkflowTracker } from '../../components/WorkflowTracker';
import { grnStages } from '../../lib/workflowStages';

interface GrnLine {
  id: number;
  line_no: number;
  po_line_id: number | null;
  item_id: number;
  item_code: string;
  item_name?: string;
  item_description: string;
  item_specification: string | null;
  indent_no: string | null;
  /** p11 (owner, 2026-12-04): the source indent(s) with FY when it differs, their dates and quantity, the PO date. */
  indent_refs?: string | null;
  indent_dates?: string | null;
  indent_qty?: string | null;
  po_date?: string | null;
  po_no: string | null;
  grn_qty: string;
  invoice_qty: string | null;
  rate: string;
  discount_pct?: string;
  gst_pct?: string;
  base_amount?: string;
  gst_amount?: string;
  amount: string;
  uom_code: string | null;
  accepted_qty: string | null;
  rejected_qty: string | null;
  receipt_location: string | null;
  batch_no: string | null;
  package_count: string | null;
  packing_type: string | null;
  expiry_date: string | null;
  label_count: string | null;
  label_qty: string | null;
  remarks: string;
  /** Owner 5-Dec-2026: a line removed by an amendment (kept with quantity 0, migration 147). */
  voided_at?: string | null;
  void_reason?: string | null;
  voided_by_name?: string | null;
  po_qty: string | null;
  received_qty: string | null;
  pending_grn_qty: string | null;
  po_line_no: number | null;
  mln_no: string | null;
  mln_sr_no: number | null;
  /** The line's quality inspection; null when its item needs none (backend GET /grn/:id). */
  qc_inspection_status: string | null;
  /** p3-items: the line's QC Required, the item's Item Master setting now, and a waiver. */
  qc_required?: boolean;
  item_qc_required?: boolean;
  qc_override_reason?: string | null;
  qc_override_by_name?: string | null;
  /** The indent's Requested By (PO lines). */
  requested_by_name?: string | null;
  /** The PO line's receipt status (v_po_line_balance) and why it was closed. */
  po_line_status?: string | null;
  po_line_is_closed?: boolean | null;
  po_line_closed_reason?: string | null;
}

interface GrnDoc {
  id: number;
  grn_no: string;
  /** p8: the GRN's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  grn_date: string;
  grn_time: string;
  status: string;
  /** NOT_APPLICABLE, or the least advanced status of its inspections (backend domain/qc.ts). */
  qc_status: string;
  mode: 'PO' | 'DIRECT';
  poNumbers: string[];
  invoice_no: string;
  invoice_date: string | null;
  challan_no: string;
  challan_date: string | null;
  vehicle_no: string;
  transporter_name: string;
  driver_name: string;
  lr_no: string;
  lr_date: string | null;
  remarks: string;
  posted_at: string | null;
  cancel_reason: string | null;
  po_id: number | null;
  po_no: string | null;
  po_date: string | null;
  po_status: string | null;
  po_type_name: string | null;
  grn_type_name: string | null;
  supplier_name: string;
  supplier_code: string;
  supplier_address: string;
  supplier_gst: string;
  supplier_city: string;
  supplier_state: string;
  received_by_name: string | null;
  requester_name?: string | null;
  requester_employee_name?: string | null;
  posted_by_name: string | null;
  created_by_name: string | null;
  lines: GrnLine[];
}

type ActionKind = 'post' | 'cancel' | 'delete';

/**
 * One screen per GRN: going from one GRN straight to another starts afresh. The router
 * keeps the same component for /grn/:id, so the first GRN's unanswered post (and its
 * submission key) would otherwise have been sent for the second.
 */
export default function GrnDetail() {
  const { id } = useParams();
  return <GrnDetailView key={id} />;
}

function GrnDetailView() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  // Set only when arriving straight from the GRN form. Taken from the router state
  // once, and the state is cleared, so the note neither comes back on a refresh nor
  // outlives a post or cancel made on this screen afterwards (2026-10-17 E2E run, S3-D1).
  const [justSaved, setJustSaved] = useState<JustSaved | null>(
    () => (location.state as { justSaved?: JustSaved } | null)?.justSaved ?? null,
  );
  useEffect(() => {
    if ((location.state as { justSaved?: string } | null)?.justSaved) {
      navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
    }
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { can } = useAuth();
  // Closing / reopening the rest of a PO line for receipt (po.approve, docs/CLOSE_LOGIC_GRN.md).
  const [receiptAction, setReceiptAction] = useState<{ kind: 'close' | 'reopen'; line: GrnLine } | null>(null);
  const [receiptReason, setReceiptReason] = useState('');
  const receiptMutation = useMutation({
    mutationFn: (a: { kind: 'close' | 'reopen'; poLineId: number; reason: string }) =>
      api.post<{ message: string }>(`/grn/po-lines/${a.poLineId}/${a.kind === 'close' ? 'close-receipt' : 'reopen-receipt'}`, { reason: a.reason }),
    onSuccess: (res, a) => {
      toast.success(a.kind === 'close' ? 'Closed for receipt' : 'Open for receipt again', res.message);
      setReceiptAction(null); setReceiptReason('');
      void refreshAfterGrnChange(qc);
      void refetch();
    },
    onError: (err) => toast.fromError(err),
  });
  const toast = useToast();
  const qc = useQueryClient();

  const [action, setAction] = useState<ActionKind | null>(null);
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  // p2-docs: preview, print, PDF and Excel of the soft copy (components/DocumentSoftCopyModal).
  const [previewOpen, setPreviewOpen] = useState(false);
  const [docView, setDocView] = useState<'details' | 'print'>('details');
  const [reason, setReason] = useState('');
  // A post or cancel whose answer never came: said inside the dialog, beside the button
  // to press again, as on Receive Material (a toast stays until closed and can cover it).
  const [noAnswer, setNoAnswer] = useState<string | null>(null);
  const failed = (fallback: string) => (err: unknown) => {
    if (isOutcomeUnknown(err)) setNoAnswer(err instanceof Error ? err.message : 'No answer came back from the server.');
    else toast.fromError(err, fallback);
  };

  const { data: rawData, isLoading, error, refetch } = useQuery({
    queryKey: ['grn-doc', id],
    queryFn: () => api.get<GrnDoc>(`/grn/${id}`),
  });
  // Lines removed by an amendment (migration 147) are listed apart below the table and count nowhere.
  const data = useMemo(
    () => (rawData ? { ...rawData, lines: rawData.lines.filter((l) => l.voided_at == null) } : rawData),
    [rawData],
  );
  const removedLines = useMemo(() => (rawData?.lines ?? []).filter((l) => l.voided_at != null), [rawData]);

  const done = (res: { message: string }, kind: ActionKind) => {
    toast.success(kind === 'post' ? 'GRN posted' : kind === 'cancel' ? 'GRN cancelled' : 'Draft deleted', res.message);
    setAction(null); setReason(''); setNoAnswer(null);
    // Posted here: the GRN is done, so the screen shows step 4, Print/View, as after the form.
    setJustSaved(kind === 'post' ? 'posted' : null);
    // The PO screen, the QC queue and the lists too: a post or a cancel moves them all.
    void refreshAfterGrnChange(qc);
    if (kind === 'delete') navigate('/grn');
  };
  // Post and cancel move stock: each is sent once, and a press after a lost answer gets
  // the first answer ("posted") instead of "already posted" (core/idempotency.ts).
  // Owner rule 3-Dec-2026: posting a draft whose lines exceed what their PO has outstanding needs the
  // excess confirmed with a reason; the server's 409 opens the confirmation, and the post goes again.
  const [excessAsk, setExcessAsk] = useState<ExcessLine[] | null>(null);
  const postFailed = failed('The GRN was not posted');
  const postGrn = useSubmitOnce({
    formId: `grn-post-${id}`,
    send: (payload: Partial<ExcessConfirmation>, key) => api.post<{ message: string }>(`/grn/${id}/post`, payload, { idempotencyKey: key }),
    onSuccess: (res) => done(res, 'post'),
    onError: (err) => {
      const excess = excessLinesFromError(err);
      if (excess) { setExcessAsk(excess); return; }
      postFailed(err);
    },
  });
  const cancelGrn = useSubmitOnce({
    formId: `grn-cancel-${id}`,
    send: (payload: { reason: string }, key) => api.post<{ message: string }>(`/grn/${id}/cancel`, payload, { idempotencyKey: key }),
    onSuccess: (res) => done(res, 'cancel'),
    onError: failed('The GRN was not cancelled'),
  });
  // Deleting a draft moves nothing; the guard only stops a double click sending it twice.
  const deleteGuard = useSubmitGuard();
  const deleteDraft = useMutation({
    mutationFn: () => api.del<{ message: string }>(`/grn/${id}`),
    onSuccess: (res) => done(res, 'delete'),
    onError: (err) => toast.fromError(err),
    onSettled: () => deleteGuard.finish(),
  });
  const busy = postGrn.isPending || cancelGrn.isPending || deleteDraft.isPending;
  const confirm = () => {
    if (action === 'post') postGrn.submit({});
    else if (action === 'cancel') cancelGrn.submit({ reason: reason.trim() });
    else if (action === 'delete' && deleteGuard.start()) deleteDraft.mutate();
  };

  // p9: where the receipt stands in the purchase process (display only), from this GRN alone.
  const workflowStages = useMemo(() => (data ? grnStages(data) : []), [data]);

  if (isLoading) return <LoadingBlock label="Loading GRN…" />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!data) return null;

  const isDraft = data.status === 'DRAFT';
  const isPosted = data.status === 'POSTED';
  const isDirect = data.mode === 'DIRECT';
  const isMultiPo = data.poNumbers.length > 1;
  const qcLabel = qcBadgeLabel(data.qc_status);
  // Some line was inspected: the table says, line by line, what QC holds or decided.
  const inspected = data.lines.some((l) => lineQc(l).kind !== 'none');
  const heldLines = data.lines.filter((l) => lineQc(l).kind === 'held').length;
  const note = justSaved
    ? savedNote({ justSaved, grnNo: data.grn_no, status: data.status, lines: data.lines, canPost: can('grn.approve') })
    : null;

  const totalQty = data.lines.reduce((s, l) => s + Number(l.grn_qty), 0);
  const totalInvoiceQty = data.lines.reduce((s, l) => s + Number(l.invoice_qty ?? 0), 0);
  const totalValue = data.lines.reduce((s, l) => s + Number(l.amount), 0);

  return (
    <>
      <PrintHeader title={`Goods Receipt Note ${withFy(data.grn_no, data.financial_year)}`} />

      <PageHeader
        title={
          <span className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
            {withFy(data.grn_no, data.financial_year)}
            <StatusBadge status={data.status} />
            {qcLabel && <StatusBadge status={data.qc_status} label={qcLabel} />}
            {isDirect && <Badge tone="info" plain>Direct GRN</Badge>}
            {isMultiPo && <Badge tone="info" plain>{data.poNumbers.length} POs</Badge>}
          </span>
        }
        subtitle={
          isDirect
            ? `${data.supplier_name} · received ${formatDate(data.grn_date)} · direct receipt (no PO)`
            : `${data.supplier_name} · received ${formatDate(data.grn_date)} against ${data.poNumbers.join(', ') || '—'}`
        }
        breadcrumbs={[{ label: 'GRN', to: '/grn' }, { label: 'Data', to: '/grn' }, { label: data.grn_no }]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/grn')}>Back</Button>
            <DocumentActionBar kind="grn" id={Number(id)} docNo={data.grn_no} onOpenPreview={() => setPreviewOpen(true)} />
            {/* A line held for QC gets its lot only when QC passes it: with no lot
                yet there is no label to print. */}
            {isPosted && hasLots(data.lines) && (
              <Button variant="secondary" size="sm" icon={<Tag size={13} />}
                      onClick={() => navigate(`/grn/labels?grnId=${id}`)}>
                Print Labels
              </Button>
            )}

            {((isDraft && can('grn.edit')) || (isPosted && (can('grn.edit') || can('grn.adjust')))) && (
              <Button variant="secondary" size="sm" icon={<Pencil size={13} />} onClick={() => navigate(`/grn/${id}/edit`)}
                      title={isPosted ? 'Amend this posted GRN: correct quantities and details, add or remove lines, with a reason' : undefined}>
                {isPosted ? 'Amend' : 'Edit'}
              </Button>
            )}
            {isDraft && can('grn.approve') && (
              <Button variant="primary" size="sm" icon={<Send size={13} />} onClick={() => setAction('post')}>Post GRN</Button>
            )}
            {isDraft && can('grn.delete') && (
              <Button variant="ghost" size="sm" icon={<Trash2 size={13} />} onClick={() => setAction('delete')}>Delete</Button>
            )}
            {isPosted && can('grn.approve') && (
              <Button variant="ghost" size="sm" icon={<Ban size={13} />} onClick={() => { setReason(''); setAction('cancel'); }}>
                Cancel receipt
              </Button>
            )}
          </>
        }
      />

      {/* Arriving straight from Receive Material: say what was saved, under which
          number, where the material is now and what the next step is. Lines held for
          quality inspection are not in stock: the note said they were. */}
      {note && (
        <div className="no-print">
          <div style={{ marginBottom: 'var(--sp-3)' }}>
            <StepBar current={grnSavedStep(data.status)} />
          </div>
          <HelpStrip tone="success">
            <strong>{note.title}</strong>{' '}{note.text}
            {data.status !== 'DRAFT' && (
              <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap', marginTop: 'var(--sp-2)' }}>
                <DocumentActionBar kind="grn" id={Number(id)} docNo={data.grn_no} onOpenPreview={() => setPreviewOpen(true)} primaryPrint />
                {isPosted && hasLots(data.lines) && (
                  <Button variant="secondary" icon={<Tag size={15} />} onClick={() => navigate(`/grn/labels?grnId=${id}`)}>
                    Print Labels
                  </Button>
                )}
              </div>
            )}
          </HelpStrip>
        </div>
      )}

      <WorkflowTracker title="Purchase process" stages={workflowStages} status={<StatusBadge status={data.status} />} />

      {!note && isPosted && heldLines > 0 && (
        <HelpStrip>
          <strong>{count(heldLines)} of {count(data.lines.length)} line(s) are held for quality inspection.</strong>{' '}
          They are not in stock and have no lot number yet: they go into stock when QC passes them.
        </HelpStrip>
      )}

      {isDraft && (
        <div
          style={{
            padding: 'var(--sp-3) var(--sp-4)', marginBottom: 'var(--sp-4)',
            background: 'var(--warning-50)', border: '1px solid var(--warning-100)',
            borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-sm)', color: 'var(--warning-700)',
          }}
        >
          This GRN is a <strong>draft</strong>. {isDirect ? 'Nothing changes' : 'No purchase order balance changes'} until it is posted.
        </div>
      )}

      {data.cancel_reason && (
        <div
          style={{
            padding: 'var(--sp-4)', marginBottom: 'var(--sp-4)',
            background: 'var(--danger-50)', border: '1px solid var(--danger-100)',
            borderLeft: '3px solid var(--danger-500)', borderRadius: 'var(--radius-sm)',
          }}
        >
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--danger-700)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Receipt cancelled
          </div>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-800)', marginTop: 5 }}>{data.cancel_reason}</div>
        </div>
      )}

      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)', gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
        <Segmented
          ariaLabel="GRN view mode"
          size="sm"
          value={docView}
          onChange={(v) => setDocView(v as 'details' | 'print')}
          options={[
            { value: 'details', label: 'ERP Details' },
            { value: 'print', label: 'Official Print Format' },
          ]}
        />
      </div>

      {docView === 'print' ? (
        <EmbeddedDocumentPreview kind="grn" id={Number(id)} docNo={data.grn_no} refreshKey={`${data.status}|${data.qc_status ?? ''}|${data.lines.length}`} />
      ) : (
        <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
        <StatTile label="Lines received" value={count(data.lines.length)} />
        <StatTile label="Total quantity" value={qty(totalQty)} tone="success" />
        <StatTile label="Invoice quantity" value={qty(totalInvoiceQty)} />
        <StatTile label="Receipt value" value={money(totalValue)} />
        {!isDirect && (
          <StatTile
            label={isMultiPo ? 'Purchase orders' : 'Purchase order'}
            value={isMultiPo ? String(data.poNumbers.length) : (data.po_no ?? '—')}
            sub={isMultiPo ? data.poNumbers.join(', ') : data.po_status ? `PO status: ${statusMeta(data.po_status).label}` : undefined}
            onClick={!isMultiPo && data.po_id ? () => navigate(`/purchase-orders/${data.po_id}`) : undefined}
          />
        )}
      </div>

      {/* min(): a 400 px column is wider than a phone, and the page scrolled sideways at 390 px. */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))', gap: 'var(--sp-4)', marginBottom: 'var(--sp-4)' }}>
        <Card>
          <CardHeader title="Receipt details" />
          <CardBody>
            <DetailGrid cols={3}>
              <DetailItem label="GRN no." mono>{data.grn_no}</DetailItem>
              <DetailItem label="Receipt date">{formatDate(data.grn_date)}</DetailItem>
              <DetailItem label="GRN type">{text(data.grn_type_name)}</DetailItem>
              <DetailItem label="Invoice no." mono>{text(data.invoice_no)}</DetailItem>
              <DetailItem label="Invoice date">{data.invoice_date ? formatDate(data.invoice_date) : '—'}</DetailItem>
              <DetailItem label="Challan no." mono>{text(data.challan_no)}</DetailItem>
              <DetailItem label="Transporter">{text(data.transporter_name)}</DetailItem>
              <DetailItem label="Vehicle no.">{text(data.vehicle_no)}</DetailItem>
              <DetailItem label="Driver">{text(data.driver_name)}</DetailItem>
              <DetailItem label="L.R. no. / date">{text(data.lr_no)}{data.lr_date ? ` · ${formatDate(data.lr_date)}` : ''}</DetailItem>
              <DetailItem label="Received by">{text(data.received_by_name)}</DetailItem>
              <DetailItem label="Requested by">{text(data.requester_name || data.requester_employee_name)}</DetailItem>
              <DetailItem label="Posted by">{text(data.posted_by_name)}</DetailItem>
              <DetailItem label="Posted at">{data.posted_at ? formatDateTime(data.posted_at) : '—'}</DetailItem>
              {data.remarks && <DetailItem label="Remarks">{data.remarks}</DetailItem>}
            </DetailGrid>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            icon={<ShoppingCart size={15} />}
            title={isDirect ? 'Supplier' : 'Purchase order & supplier'}
            actions={!isMultiPo && !isDirect && data.po_id
              ? <Button variant="ghost" size="sm" onClick={() => navigate(`/purchase-orders/${data.po_id}`)}>Open PO</Button>
              : undefined}
          />
          <CardBody>
            <DetailGrid cols={2}>
              {!isDirect && (
                <>
                  <DetailItem label={isMultiPo ? 'PO no(s).' : 'PO no.'} mono>{isMultiPo ? data.poNumbers.join(', ') : text(data.po_no)}</DetailItem>
                  <DetailItem label="Indent type">{text(data.po_type_name)}</DetailItem>
                  {!isMultiPo && <DetailItem label="PO status">{data.po_status ? <StatusBadge status={data.po_status} /> : '—'}</DetailItem>}
                </>
              )}
              <DetailItem label="Supplier">{data.supplier_name}</DetailItem>
              <DetailItem label="Supplier code" mono>{data.supplier_code}</DetailItem>
              <DetailItem label="GST no." mono>{text(data.supplier_gst)}</DetailItem>
              <DetailItem label="Location">{text([data.supplier_city, data.supplier_state].filter(Boolean).join(', '))}</DetailItem>
            </DetailGrid>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Received lines"
          subtitle={isDirect ? 'Direct receipt — no purchase order balance is affected' : 'PO balances shown alongside are the current position, after this receipt if it is posted'}
        />
        <CardBody flush>
          <div className="table-wrap" style={{ maxHeight: '68vh' }}>
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 40 }}>#</th>
                  {!isDirect && <th>Indent / PO</th>}
                  {!isDirect && <th>Indent Date</th>}
                  {!isDirect && <th className="right">Indent Qty</th>}
                  {!isDirect && <th>PO Date</th>}
                  {!isDirect && <th className="right">PO Qty</th>}
                  <th>Item</th>
                  <th>MLN No.</th>
                  <th className="right">Invoice Qty</th>
                  <th className="right">GRN Qty</th>
                  <th className="center">UOM</th>
                  <th className="right">Rate (as per PO)</th>
                  <th className="right">GST</th>
                  <th className="right">Value</th>
                  <th>Batch / Location</th>
                  {inspected && <th>Quality</th>}
                  {!isDirect && <th className="right">Pending GRN Qty</th>}
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => {
                  const q = lineQc(l);
                  return (
                  <tr key={l.id} className="clickable" onClick={() => navigate(`/masters/items/${l.item_id}`)}>
                    <td className="cell-muted num">{l.line_no}</td>
                    {!isDirect && (
                      <td style={{ fontSize: 'var(--text-2xs)' }}>
                        <div className="cell-muted">Indent: {l.indent_refs || l.indent_no || '—'}</div>
                        <div className="cell-code">{text(l.po_no)}</div>
                      </td>
                    )}
                    {!isDirect && <td className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{l.indent_dates || '—'}</td>}
                    {!isDirect && <td className="right num">{l.indent_qty != null ? qty(l.indent_qty) : '—'}</td>}
                    {!isDirect && <td className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{l.po_date ? formatDate(l.po_date) : '—'}</td>}
                    {!isDirect && <td className="right num">{l.po_qty != null ? qty(l.po_qty) : '—'}</td>}
                    <td style={{ maxWidth: 300 }}>
                      <div className="cell-code row" style={{ gap: 4 }}>{l.item_code}<ItemHistoryButton onOpen={() => setHistoryItemId(l.item_id)} /></div>
                      {l.item_name && l.item_name.trim() && l.item_name.trim().toLowerCase() !== l.item_description.trim().toLowerCase() && (
                        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 500 }}>{l.item_name}</div>
                      )}
                      <div className="cell-wrap cell-strong">{l.item_description}</div>
                      {l.item_specification && (
                        <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
                          {l.item_specification}
                        </div>
                      )}
                      {l.remarks && (
                        <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--ink-700)', fontStyle: 'italic', marginTop: 2 }}>
                          Remark: {l.remarks}
                        </div>
                      )}
                      {l.requested_by_name && (
                        <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>Requested by: {l.requested_by_name}</div>
                      )}
                      <div style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }} className="cell-muted">
                        QC Required: {l.qc_required ? 'Yes' : 'No'} · Item Master: {l.item_qc_required ? 'QC Required' : 'no QC'}
                      </div>
                      {l.qc_override_reason && (
                        <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--warning-700)', marginTop: 2 }}>
                          QC waived{l.qc_override_by_name ? ` by ${l.qc_override_by_name}` : ''}: {l.qc_override_reason}
                        </div>
                      )}
                    </td>
                    <td>
                      {l.mln_no ? (
                        <span className="cell-code" title={`MLN — Material Lot Number (Sr. ${l.mln_sr_no ?? '—'})`}>{l.mln_no}</span>
                      ) : (
                        <span className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
                          {isDraft ? 'Assigned on post' : q.kind === 'held' ? 'Assigned when QC passes' : '—'}
                        </span>
                      )}
                    </td>
                    <td className="right num cell-muted">{l.invoice_qty ? qty(l.invoice_qty) : '—'}</td>
                    <td className="right num cell-strong" style={{ color: 'var(--success-600)' }}>{qty(l.grn_qty)}</td>
                    <td className="center"><Badge tone="neutral" plain>{l.uom_code ?? '—'}</Badge></td>
                    <td className="right num cell-muted">
                      <div>{money(l.rate, 4)}</div>
                      {Number(l.discount_pct ?? 0) > 0 && (
                        <div style={{ fontSize: 'var(--text-2xs)' }}>after {Number(l.discount_pct)}% disc</div>
                      )}
                    </td>
                    <td className="right num cell-muted">{l.po_line_id != null ? `${Number(l.gst_pct ?? 0)}%` : '—'}</td>
                    <td className="right num cell-strong">
                      <div>{money(l.amount)}</div>
                      {Number(l.gst_pct ?? 0) > 0 && (
                        <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', fontWeight: 400 }}>incl. {Number(l.gst_pct)}% GST</div>
                      )}
                    </td>
                    <td style={{ fontSize: 'var(--text-2xs)' }} className="cell-muted">
                      {[l.batch_no, l.receipt_location].filter(Boolean).join(' · ') || '—'}
                    </td>
                    {inspected && (
                      <td style={{ fontSize: 'var(--text-2xs)' }}>
                        {q.kind === 'held' ? (
                          <>
                            <StatusBadge status={q.status} label={qcBadgeLabel(q.status) ?? undefined} />
                            <div className="cell-muted" style={{ marginTop: 2 }}>Held: not in stock</div>
                          </>
                        ) : q.kind === 'decided' ? (
                          <>
                            <StatusBadge status={q.status} label={qcBadgeLabel(q.status) ?? undefined} />
                            <div className="num" style={{ marginTop: 2 }}>
                              Accepted {qty(q.accepted)} · Rejected {qty(q.rejected)}
                            </div>
                          </>
                        ) : q.kind === 'closed' ? (
                          <span className="cell-muted">Inspection closed, nothing released</span>
                        ) : (
                          <span className="cell-muted">Not inspected</span>
                        )}
                      </td>
                    )}
                    {!isDirect && (
                      <td className="right num" style={{ color: Number(l.pending_grn_qty ?? 0) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
                        {l.po_line_is_closed ? (
                          <span title={l.po_line_closed_reason ?? undefined}>Closed{l.po_line_closed_reason ? `: ${l.po_line_closed_reason}` : ''}</span>
                        ) : l.pending_grn_qty ? qty(l.pending_grn_qty) : '—'}
                        {l.po_line_id != null && can('po.approve') && isPosted && (l.po_line_is_closed || Number(l.pending_grn_qty ?? 0) > 0) && (
                          <div style={{ marginTop: 4 }}>
                            <Button size="sm" variant="ghost"
                                    title={l.po_line_is_closed ? 'Open the rest of this PO line for receipt again' : 'The supplier will not deliver the rest: close it for receipt'}
                                    onClick={(e) => { e.stopPropagation(); setReceiptReason(''); setReceiptAction({ kind: l.po_line_is_closed ? 'reopen' : 'close', line: l }); }}>
                              {l.po_line_is_closed ? 'Reopen' : 'Close rest'}
                            </Button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={isDirect ? 3 : 8}>Total</td>
                  <td className="right num">{qty(totalInvoiceQty)}</td>
                  <td className="right num">{qty(totalQty)}</td>
                  <td />
                  <td />
                  <td />
                  <td className="right num" style={{ fontSize: 'var(--text-md)' }}>{money(totalValue)}</td>
                  <td colSpan={(isDirect ? 1 : 2) + (inspected ? 1 : 0)} />
                </tr>
              </tfoot>
            </table>
          </div>
          {removedLines.length > 0 && (
            <div style={{ padding: 'var(--sp-3) var(--sp-4)', borderTop: '1px solid var(--border)' }}>
              <div style={{ fontWeight: 600, fontSize: 'var(--text-sm)', marginBottom: 4 }}>Lines removed by an amendment</div>
              {removedLines.map((l) => (
                <div key={l.id} className="cell-muted" style={{ fontSize: 'var(--text-xs)', marginBottom: 2 }}>
                  <span style={{ textDecoration: 'line-through' }}>Line {l.line_no} · <span className="cell-code">{l.item_code}</span> {l.item_description}</span>
                  {l.mln_no ? ` · lot ${l.mln_no} (now 0)` : ''}
                  {' '}· removed {l.voided_at ? formatDateTime(l.voided_at) : ''}{l.voided_by_name ? ` by ${l.voided_by_name}` : ''}
                  {l.void_reason ? `: ${l.void_reason}` : ''}
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>
        </>
      )}

      <ConfirmDialog
        open={receiptAction !== null}
        onClose={() => { if (!receiptMutation.isPending) { setReceiptAction(null); setReceiptReason(''); } }}
        onConfirm={() => {
          if (receiptAction?.line.po_line_id != null) {
            receiptMutation.mutate({ kind: receiptAction.kind, poLineId: receiptAction.line.po_line_id, reason: receiptReason.trim() });
          }
        }}
        loading={receiptMutation.isPending}
        title={receiptAction?.kind === 'reopen' ? 'Reopen this PO line for receipt?' : 'Close the rest of this PO line?'}
        confirmLabel={receiptAction?.kind === 'reopen' ? 'Reopen' : 'Close rest'}
        variant={receiptAction?.kind === 'reopen' ? 'primary' : 'danger'}
        requireReason
        reasonLabel={receiptAction?.kind === 'reopen' ? 'Reason for reopening' : 'Reason for closing the rest'}
        reasonValue={receiptReason}
        onReasonChange={setReceiptReason}
        message={receiptAction ? (
          receiptAction.kind === 'reopen'
            ? <>{receiptAction.line.item_code} on PO <strong>{receiptAction.line.po_no}</strong> will be open for receipt again: what was not received becomes pending.</>
            : <>{qty(receiptAction.line.pending_grn_qty ?? '0')} of {receiptAction.line.item_code} still pending on PO <strong>{receiptAction.line.po_no}</strong> will not be received.
                The PO is completed once every line is received in full or closed.</>
        ) : null}
      />
      <ConfirmDialog
        open={action !== null}
        onClose={() => { if (!busy) { setAction(null); setReason(''); setNoAnswer(null); } }}
        onConfirm={confirm}
        loading={busy}
        title={
          action === 'post' ? 'Post this goods receipt?'
            : action === 'cancel' ? 'Cancel this goods receipt?'
            : 'Delete this draft?'
        }
        confirmLabel={action === 'post' ? 'Post GRN' : action === 'cancel' ? 'Cancel receipt' : 'Delete'}
        variant={action === 'post' ? 'primary' : 'danger'}
        requireReason={action === 'cancel'}
        reasonLabel="Reason for reversal"
        reasonValue={reason}
        onReasonChange={setReason}
        message={<>
          {action === 'post' ? (
            <>
              <strong>{qty(totalQty)}</strong> units will be recorded{isDirect ? '' : (
                <> against {isMultiPo ? `${data.poNumbers.length} purchase orders` : <strong>{data.po_no}</strong>} and its outstanding balance will update immediately</>
              )}.
              Quantities are re-validated at this moment against the live outstanding balance.
            </>
          ) : action === 'cancel' ? (
            <>
              {isDirect
                ? 'This direct receipt will be marked cancelled. It is retained with its reason for audit.'
                : "The received quantities return to the purchase order's outstanding balance, and PO status is recomputed. The receipt is retained with its reason for audit."}
            </>
          ) : (
            <>Draft <strong>{data.grn_no}</strong> will be permanently deleted.</>
          )}
          {noAnswer && (
            <div role="alert" style={{ marginTop: 'var(--sp-3)' }}>
              <HelpStrip tone="warning">
                <strong>We do not know yet if it was saved.</strong> {noAnswer}
              </HelpStrip>
            </div>
          )}
        </>}
      />
      <DocumentSoftCopyModal kind="grn" id={Number(id)} docNo={data.grn_no} open={previewOpen} onClose={() => setPreviewOpen(false)} />
      <ExcessConfirmDialog
        open={excessAsk !== null}
        kind="GRN"
        lines={excessAsk ?? []}
        busy={postGrn.isPending}
        onClose={() => { if (!postGrn.isPending) setExcessAsk(null); }}
        onConfirm={(reason) => {
          setExcessAsk(null);
          postGrn.submit(withExcess({}, { excessConfirmed: true, excessReason: reason }));
        }}
      />

      <ItemHistoryModal itemId={historyItemId} context="grn" onClose={() => setHistoryItemId(null)} />
    </>
  );
}
