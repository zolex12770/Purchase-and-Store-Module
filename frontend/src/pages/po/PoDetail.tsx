/**
 * Purchase Order — document view (SRS §11, §14).
 *
 * Every line answers "where did this quantity come from?" by showing its source
 * indent lines, and "where did it go?" by listing the goods receipts against it —
 * the full drill-down chain §14 requires.
 */
import { useMemo, useState } from 'react';
import { Link, useParams, useNavigate, useLocation } from 'react-router-dom';
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query';
import {
  ArrowLeft, Pencil, Send, Ban, Truck, Trash2, Lock, GitMerge, FileText, AlertTriangle, ArrowRight,
  LockOpen, RotateCcw,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { ItemHistoryModal, ItemHistoryButton } from '../../components/ItemHistoryModal';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal'; // p2-docs
import { DocumentActionBar, EmbeddedDocumentPreview } from '../../components/DocumentActionBar';
import { UrsDialog } from '../../components/UrsDialog';
import {
  createUrs, emptyUrs, emptyUrsLabels, lineNeedsUrs, useNewItemsCheck, type UrsInput, type UrsView,
} from '../../lib/urs';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import {
  Banner, Button, Card, CardBody, CardHeader, StatusBadge, Badge, ConfirmDialog, DetailItem, DetailGrid, LoadingBlock, ErrorState, ProgressBar, Segmented,
} from '../../components/ui';
import { StatTile } from '../../components/KpiCard';
import { SpecCell } from '../../components/SpecModal';
import { HelpStrip, StepBar } from '../../components/simple';
import { useSubmitOnce } from '../../lib/submission';
import { sourceModeLabel, type SavedPoState } from '../../lib/poFromIndent';
import { countWords } from '../../lib/pickSelection';
import { StoreReceiptBanners } from '../../components/ReceiptEvidence';
import { PoTermsCard } from '../../components/terms/PoTermsCard';
import { money, qty, formatDate, formatDateTime, count, text, percent } from '../../lib/format';
import { withFy } from '../../lib/financialYear';
import { FyBadge } from '../../components/FyBadge';
import { WorkflowTracker } from '../../components/WorkflowTracker';
import { poReceiptPoIds, poStages } from '../../lib/workflowStages';
import { useWorkflowReceipts } from '../../lib/useWorkflowReceipts';
import type { StoreReceiptAwaitingLink, StoreSheetReceipt } from '../../lib/receiptEvidence';
import { BASE_CURRENCY, foreignRateFromInr, foreignText, rateLabel, rateValue } from '../../lib/currencies';
import { vendorsFromServer, vendorsSummary } from '../../lib/poVendors';

interface PoSource {
  source_id: number;
  po_line_id: number;
  indent_id: number;
  indent_line_id: number;
  indent_no: string;
  indent_date: string;
  indent_line_no: number;
  consumed_qty: string;
  indent_qty: string;
}

interface PoLine {
  po_line_id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name?: string;
  item_description: string;
  item_specification: string;
  live_stock_qty?: string | number | null;
  po_qty: string;
  received_qty: string;
  pending_grn_qty: string;
  /** Still to be received: 0 on a short-closed, cancelled or draft order and on a closed line (migration 031). */
  open_pending_qty: string;
  gross_received_qty?: string;
  qc_accepted_qty?: string;
  qc_rejected_qty?: string;
  qc_hold_qty?: string;
  qc_pending_qty?: string;
  replacement_received_qty?: string;
  rate: string;
  discount_pct: string;
  final_rate: string;
  amount: string;
  gst_pct: string;
  gst_amount: string;
  received_amount: string;
  pending_amount: string;
  uom_code: string | null;
  line_status: string;
  delivery_date: string | null;
  remarks: string;
  sources: PoSource[];
  /* p3-flow: line short-close (v_po_line_balance.is_closed; reason on the line). */
  is_closed?: boolean;
  closed_reason?: string | null;
  /* Migration 148: the line's machine (a line from indent lines: the one machine they all are for), the
     machines of those indent lines, whether its item is new and its URS (a Direct line's own). */
  machine_id?: number | string | null;
  machine_no?: string | null;
  machine_department_id?: number | null;
  machine_department_name?: string | null;
  source_machine_nos?: string | null;
  is_new_item?: boolean;
  urs?: UrsView | null;
  urs_applies?: boolean;
  vendor1_supplier_id?: number | string | null;
  vendor1_supplier_name?: string | null;
  vendor2_supplier_id?: number | string | null;
  vendor2_supplier_name?: string | null;
  final_vendor_supplier_id?: number | string | null;
  final_vendor_supplier_name?: string | null;
}

interface PoDoc {
  id: number;
  /* p3-flow: Requested By (RequesterSelect on the PO form). */
  requester_user_id?: number | null;
  requester_name?: string | null;
  po_no: string;
  /** p8: the PO's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  po_date: string;
  po_time: string;
  status: string;
  source_mode: string;
  po_type_name: string | null;
  supplier_id: number;
  supplier_name: string;
  supplier_code: string;
  supplier_address: string;
  supplier_city: string;
  supplier_state: string;
  supplier_gst: string;
  supplier_email: string;
  supplier_mobile: string;
  supplier_contact: string;
  currency_code: string;
  currencyCode?: string;
  exchange_rate?: string | null;
  exchangeRate?: string | null;
  exchange_rate_at?: string | null;
  exchangeRateAt?: string | null;
  payment_terms: string;
  delivery_date: string | null;
  delivery_address: string;
  remarks: string;
  issued_at: string | null;
  updated_at?: string | null;
  close_reason: string | null;
  created_by_name: string | null;
  issued_by_name: string | null;
  line_count: number;
  total_po_qty: string;
  total_received_qty: string;
  total_pending_qty: string;
  gross_received_qty?: string;
  qc_accepted_qty?: string;
  qc_rejected_qty?: string;
  qc_hold_qty?: string;
  qc_pending_qty?: string;
  replacement_received_qty?: string;
  total_amount: string;
  received_amount: string;
  pending_amount: string;
  age_days: number;
  total_gst_amount: string;
  discount_mode: 'PERCENTAGE' | 'AMOUNT'; discount_value: string; discount_amount: string;
  freight_mode: 'PERCENTAGE' | 'AMOUNT'; freight_value: string; freight_amount: string;
  packing_mode: 'PERCENTAGE' | 'AMOUNT'; packing_value: string; packing_amount: string;
  insurance_mode: 'PERCENTAGE' | 'AMOUNT'; insurance_value: string; insurance_amount: string;
  grand_total: string;
  lines: PoLine[];
  grns: { id: number; grn_no: string; grn_date: string; status: string; challan_no: string; received_by_name: string | null; total_qty: string; total_amount: string }[];
  sourceIndents: { indentId: number; indentNo: string; indentDate: string; financialYear?: string | null }[];
  /** Store receipts the link repair held back that name this PO (backend receipt-evidence.ts). */
  storeReceiptsAwaitingLink?: StoreReceiptAwaitingLink[];
  /** Receipts on the store's GRN sheet that no ERP GRN holds, naming this PO. */
  storeSheetReceipts?: StoreSheetReceipt[];
  /** Sheet lines an ERP receipt posted since covers: posted under another GRN number. */
  storeSheetReceiptsPostedInErp?: StoreSheetReceipt[];
}

type ActionKind = 'issue' | 'cancel' | 'short-close' | 'delete' | 'reopen' | 'unapprove';

/** One press of Issue / Cancel / Short close / Delete: the PO is part of it, so each PO's press is its own. */
interface ActionPayload {
  poId: string;
  kind: ActionKind;
  reason?: string;
}

export default function PoDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  // Set only when arriving straight from the create screen (router state, so a
  // refresh or a link to this page does not show the 'just saved' message again).
  const saved = useLocation().state as SavedPoState | null;
  const justSaved = Boolean(saved?.justSaved);
  const othersWaiting = saved?.otherSupplierWaiting;
  const { can, canAny, isSuperAdmin } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();

  const [action, setAction] = useState<ActionKind | null>(null);
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  // p2-docs: preview, print, PDF and Excel of the soft copy (components/DocumentSoftCopyModal).
  const [previewOpen, setPreviewOpen] = useState(false);
  const [docView, setDocView] = useState<'details' | 'print'>('details');

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['purchase-order', id],
    queryFn: () => api.get<PoDoc>(`/purchase-orders/${id}`),
  });

  // Issue, cancel and short-close are sent once: a double click sends nothing the second
  // time, and pressing again after a time-out carries the same Idempotency-Key, so the
  // server answers "issued" / "cancelled" again instead of "already issued". Cancel
  // releases the indent quantity it held, so a repeat must never act twice. Delete has
  // no key (the server refuses a second delete of the same draft); it needs the guard.
  const run = useSubmitOnce({
    formId: 'po-action',
    send: (p: ActionPayload, key) => (p.kind === 'delete'
      ? api.del<{ message: string }>(`/purchase-orders/${p.poId}`)
      : api.post<{ message: string }>(`/purchase-orders/${p.poId}/${p.kind}`, { reason: p.reason }, { idempotencyKey: key })),
    onSuccess: (res, p) => {
      toast.success('Purchase order updated', res.message);
      setAction(null); setReason('');
      void qc.invalidateQueries({ queryKey: ['purchase-orders'] });
      void qc.invalidateQueries({ queryKey: ['purchase-order', p.poId] });
      void qc.invalidateQueries({ queryKey: ['indents'] });
      void qc.invalidateQueries({ queryKey: ['indents-eligible-lines'] });
      if (p.kind === 'delete') navigate('/purchase-orders');
    },
    onError: (err) => toast.fromError(err),
  });

  /* p3-flow: short-close or reopen ONE line, with the reason the server requires. */
  const [lineAction, setLineAction] = useState<{ line: PoLine; kind: 'short-close' | 'reopen' } | null>(null);
  const [lineReason, setLineReason] = useState('');
  const runLine = useMutation({
    mutationFn: ({ line, kind }: { line: PoLine; kind: 'short-close' | 'reopen' }) =>
      api.post<{ message: string }>(`/purchase-orders/${id}/lines/${line.po_line_id}/${kind}`, { reason: lineReason.trim() }),
    onSuccess: (res) => {
      toast.success('Purchase order line updated', res.message);
      setLineAction(null); setLineReason('');
      void qc.invalidateQueries({ queryKey: ['purchase-orders'] });
      void qc.invalidateQueries({ queryKey: ['purchase-order', id] });
      void qc.invalidateQueries({ queryKey: ['indents'] });
      void qc.invalidateQueries({ queryKey: ['indent-pending-lines'] });
    },
    onError: (err) => toast.fromError(err),
  });

  /* URS (migration 148): which items of the Direct lines are new while the URS is switched on (asked as the
     form asks), and a URS filled here for a Direct line that has none. A line drawn from an indent has its
     URS on the indent line. */
  const newItems = useNewItemsCheck(
    data?.lines.filter((l) => l.sources.length === 0).map((l) => Number(l.item_id)) ?? [],
    { poId: Number(id) },
    data != null,
  );
  const [ursFor, setUrsFor] = useState<PoLine | null>(null);
  const [ursError, setUrsError] = useState<Error | null>(null);
  const openUrs = (line: PoLine) => { setUrsError(null); setUrsFor(line); };
  const fillUrs = useMutation({
    mutationFn: ({ line, input }: { line: PoLine; input: UrsInput }) => createUrs({ poLineId: Number(line.po_line_id) }, input),
    onSuccess: (view) => {
      toast.success('URS saved', `${view.ursNo} · ${view.itemCode}`);
      setUrsFor(null);
      setUrsError(null);
      void qc.invalidateQueries({ queryKey: ['purchase-order', id] });
    },
    onError: (err) => {
      setUrsError(err instanceof Error ? err : new Error('The URS could not be saved.'));
      // Someone filled it meanwhile: show theirs.
      if (err instanceof ApiError && err.status === 409) void qc.invalidateQueries({ queryKey: ['purchase-order', id] });
    },
  });

  // p9: where the order stands in the purchase process (display only). Its QC and stock steps
  // need its posted GRNs' QC status: one GRN-list request, sent once a receipt is posted.
  const workflowReceipts = useWorkflowReceipts(data ? poReceiptPoIds(data) : []);
  const workflowStages = useMemo(() => (data ? poStages(data, workflowReceipts) : []), [data, workflowReceipts]);

  if (isLoading) return <LoadingBlock label="Loading purchase order…" />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!data) return null;

  const isDraft = data.status === 'DRAFT';
  const isReceivable = data.status === 'OPEN' || data.status === 'PARTIALLY_RECEIVED';
  const receivedPct = Number(data.total_po_qty) > 0
    ? (Number(data.total_received_qty) / Number(data.total_po_qty)) * 100
    : 0;
  const overdue = Boolean(
    data.delivery_date && new Date(data.delivery_date) < new Date() && Number(data.total_pending_qty) > 0,
  );
  // URS rights, as the server decides them (urs/service.ts mayEditPoUrs): the purchase-order roles, on a
  // Direct line of an order not cancelled.
  const mayFillUrs = data.status !== 'CANCELLED' && (isSuperAdmin || canAny('po.create', 'po.edit', 'po.adjust'));
  const isDirectLine = (l: PoLine) => l.sources.length === 0;
  // A Direct Maintenance line whose item is new and has no URS (nothing is asked of a cancelled order).
  const lineUrsApplies = (l: PoLine) =>
    isDirectLine(l) && (l.urs_applies ?? lineNeedsUrs(l, newItems.data));
  const ursMissing = data.status === 'CANCELLED' ? []
    : data.lines.filter((l) => lineUrsApplies(l) && lineNeedsUrs(l, newItems.data));
  const orderCurrency = data.currencyCode ?? data.currency_code ?? BASE_CURRENCY;
  const exRate = data.exchangeRate ?? data.exchange_rate ?? null;
  const hasForeign = orderCurrency !== BASE_CURRENCY && rateValue(exRate) != null;
  const fx = (inr: unknown) => (hasForeign ? foreignText(inr, orderCurrency, exRate) : '');

  return (
    <>
      <PageHeader
        title={
          <span className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
            {withFy(data.po_no, data.financial_year)}
            <StatusBadge status={data.status} />
            <Badge tone={data.source_mode === 'INDENT' ? 'info' : 'neutral'}>
              {sourceModeLabel(data.source_mode)}
            </Badge>
            {data.sourceIndents.length > 1 && (
              <Badge tone="progress">Consolidated · {data.sourceIndents.length} indents</Badge>
            )}
          </span>
        }
        subtitle={`${data.supplier_name} · ${formatDate(data.po_date)} · ${count(data.line_count)} line(s)`}
        breadcrumbs={[
          { label: 'Purchase Order', to: '/purchase-orders' },
          { label: 'Data', to: '/purchase-orders' },
          { label: data.po_no },
        ]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/purchase-orders')}>Back</Button>
            <DocumentActionBar kind="po" id={Number(id)} docNo={data.po_no} onOpenPreview={() => setPreviewOpen(true)} />

            {isDraft && can('po.edit') && (
              <Button variant="secondary" size="sm" icon={<Pencil size={13} />} onClick={() => navigate(`/purchase-orders/${id}/edit`)}>Edit</Button>
            )}
            {/* Owner 5-Dec-2026: an issued order is AMENDED with a reason: open / part-received with po.edit or po.adjust (as the server allows), completed with po.adjust. */}
            {((isReceivable && (can('po.edit') || can('po.adjust'))) || (data.status === 'COMPLETED' && can('po.adjust'))) && (
              <Button variant="secondary" size="sm" icon={<Pencil size={13} />} onClick={() => navigate(`/purchase-orders/${id}/edit`)}
                      title="Amend this issued order: add, remove or change lines, quantities and rates, with a reason (recorded with the old and new values)">
                Amend
              </Button>
            )}
            {isDraft && can('po.approve') && (
              <Button variant="primary" size="sm" icon={<Send size={13} />} onClick={() => setAction('issue')}>Issue PO</Button>
            )}
            {isDraft && can('po.delete') && (
              <Button variant="ghost" size="sm" icon={<Trash2 size={13} />} onClick={() => setAction('delete')}>Delete</Button>
            )}

            {isReceivable && can('grn.create') && (
              <Button variant="primary" size="sm" icon={<Truck size={13} />} onClick={() => navigate(`/grn/new?poId=${data.id}`)}>
                Receive Material
              </Button>
            )}
            {isReceivable && can('po.approve') && Number(data.total_pending_qty) > 0 && (
              <Button variant="secondary" size="sm" icon={<Lock size={13} />} onClick={() => { setReason(''); setAction('short-close'); }}>
                Short close
              </Button>
            )}
            {/* Owner 2026-12-04: an HOD/Admin unapproves an issued order nothing was received against,
                so the indent it draws on can be unapproved and corrected (the server checks the right). */}
            {data.status === 'OPEN' && can('po.approve') && Number(data.total_received_qty) === 0 && (
              <Button variant="ghost" size="sm" icon={<RotateCcw size={13} />} onClick={() => { setReason(''); setAction('unapprove'); }}
                      title="Back to draft, so the indent it draws on can be unapproved and corrected">
                Unapprove
              </Button>
            )}
            {(isDraft || data.status === 'OPEN') && can('po.approve') && (
              <Button variant="ghost" size="sm" icon={<Ban size={13} />} onClick={() => { setReason(''); setAction('cancel'); }}>Cancel</Button>
            )}
            {data.status === 'SHORT_CLOSED' && can('po.approve') && (
              <Button variant="secondary" size="sm" icon={<LockOpen size={13} />} onClick={() => { setReason(''); setAction('reopen'); }}>
                Reopen
              </Button>
            )}
          </>
        }
      />

      {/* Arriving straight from Create Purchase Order: step 4 of the owner's four (Print/View),
          what was saved under which number, and what the next step is. */}
      {justSaved && (
        <>
          <StepBar current={3} label="Purchase order steps" />
          <HelpStrip tone="success">
            <div>
              <strong>Saved. Purchase order number: {data.po_no}.</strong>{' '}
              {isDraft
                ? (can('po.approve')
                  ? 'It is a draft. Next step: press “Issue PO” so the store can receive material against it.'
                  : 'It is a draft. Next step: a person who can issue purchase orders must issue it.')
                : isReceivable
                  ? 'It is issued. Next step: when the material comes, the store presses “Receive Material”.'
                  : 'Nothing more is needed here.'}
            </div>
            {othersWaiting && othersWaiting.items > 0 && (
              <div style={{ marginTop: 'var(--sp-1)' }}>
                {countWords(othersWaiting.items, 'item')} for {othersWaiting.suppliers.length === 1 ? 'another supplier' : 'other suppliers'}
                {' '}({othersWaiting.suppliers.join(', ')}){othersWaiting.items === 1 ? ' is' : ' are'} still waiting.
                {' '}Make a separate purchase order for {othersWaiting.suppliers.length === 1 ? 'that supplier' : 'each supplier'}.
              </div>
            )}
            <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap', marginTop: 'var(--sp-2)' }}>
              <DocumentActionBar kind="po" id={Number(id)} docNo={data.po_no} onOpenPreview={() => setPreviewOpen(true)} primaryPrint />
              {othersWaiting && othersWaiting.items > 0 && can('po.create') && (
                <Button variant="secondary" iconRight={<ArrowRight size={16} />} onClick={() => navigate('/purchase-orders/new?from=indent')}>
                  Make the next purchase order
                </Button>
              )}
            </div>
          </HelpStrip>
        </>
      )}

      <WorkflowTracker title="Purchase process" stages={workflowStages} status={<StatusBadge status={data.status} />} />

      {data.close_reason && (
        <div
          style={{
            padding: 'var(--sp-4)', marginBottom: 'var(--sp-4)',
            background: data.status === 'CANCELLED' ? 'var(--danger-50)' : 'var(--warning-50)',
            border: `1px solid ${data.status === 'CANCELLED' ? 'var(--danger-100)' : 'var(--warning-100)'}`,
            borderLeft: `3px solid ${data.status === 'CANCELLED' ? 'var(--danger-500)' : 'var(--warning-500)'}`,
            borderRadius: 'var(--radius-sm)',
          }}
        >
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: data.status === 'CANCELLED' ? 'var(--danger-700)' : 'var(--warning-700)' }}>
            {data.status === 'CANCELLED' ? 'Cancelled' : 'Short closed'}
          </div>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-800)', marginTop: 5 }}>{data.close_reason}</div>
        </div>
      )}

      {overdue && (
        <div
          className="row"
          style={{
            gap: 9, padding: 'var(--sp-3) var(--sp-4)', marginBottom: 'var(--sp-4)',
            background: 'var(--danger-50)', border: '1px solid var(--danger-100)',
            borderRadius: 'var(--radius-sm)', color: 'var(--danger-700)', fontSize: 'var(--text-sm)',
          }}
        >
          <AlertTriangle size={16} style={{ flexShrink: 0 }} />
          <span>
            Delivery was promised for <strong>{formatDate(data.delivery_date)}</strong> and{' '}
            <strong>{qty(data.total_pending_qty)}</strong> is still outstanding.
          </span>
        </div>
      )}

      {/* Receipts the store recorded that the ERP does not count against this order yet:
          held back by the store GRN link repair, or on the store's GRN sheet only. */}
      <StoreReceiptBanners
        awaiting={data.storeReceiptsAwaitingLink ?? []}
        sheet={data.storeSheetReceipts ?? []}
        postedInErp={data.storeSheetReceiptsPostedInErp ?? []}
        poStatus={data.status}
        receiveAction={isReceivable && can('grn.create') ? (
          <Button variant="secondary" size="sm" icon={<Truck size={13} />} onClick={() => navigate(`/grn/new?poId=${data.id}`)}>
            Receive material
          </Button>
        ) : undefined}
      />

      {/* URS (migration 148): a draft whose Direct lines hold new items is issued only with their URS. */}
      {isDraft && ursMissing.length > 0 && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Banner
            tone="warning"
            action={mayFillUrs
              ? <Button variant="danger" size="sm" onClick={() => openUrs(ursMissing[0]!)}>Fill URS</Button>
              : undefined}
          >
            <strong>
              {ursMissing.length === 1 ? '1 new item needs its URS' : `${count(ursMissing.length)} new items need their URS`} before
              this order is issued:
            </strong>{' '}
            {ursMissing.map((l) => `line ${l.line_no} (${l.item_code})`).join(', ')}.
          </Banner>
        </div>
      )}

      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)', gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
        <Segmented
          ariaLabel="Purchase order view mode"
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
        <EmbeddedDocumentPreview
          kind="po" id={Number(id)} docNo={data.po_no}
          // A URS filled here does not touch the order's updated_at: its machines and URS are in the key too.
          refreshKey={`${data.status}|${data.updated_at ?? ''}|${data.lines.map((l) => `${l.machine_no ?? ''}:${l.urs?.id ?? ''}:${String(l.urs?.updatedAt ?? '')}`).join(',')}`}
        />
      ) : (
        <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
        <StatTile label="PO quantity" value={qty(data.total_po_qty)} />
        <StatTile
          label="Received (Accepted)"
          value={qty(data.total_received_qty)}
          sub={
            Number(data.qc_rejected_qty ?? 0) > 0 || Number(data.qc_hold_qty ?? 0) > 0
              ? `Gross ${qty(data.gross_received_qty ?? data.total_received_qty)} · Rej ${qty(data.qc_rejected_qty ?? 0)}${Number(data.qc_hold_qty ?? 0) > 0 ? ` · Hold ${qty(data.qc_hold_qty)}` : ''}`
              : undefined
          }
          tone="success"
        />
        <StatTile
          label="Pending GRN"
          value={qty(data.total_pending_qty)}
          sub={Number(data.replacement_received_qty ?? 0) > 0 ? `Replacement rcvd: ${qty(data.replacement_received_qty)}` : undefined}
          tone={Number(data.total_pending_qty) > 0 ? 'warning' : 'success'}
        />
        <StatTile label="Order value" value={money(data.total_amount)} sub={fx(data.total_amount) || undefined} />
        <StatTile label="Received value" value={money(data.received_amount)} sub={fx(data.received_amount) || undefined} tone="success" />
        <StatTile label="Pending value" value={money(data.pending_amount)} sub={fx(data.pending_amount) || undefined} tone={Number(data.pending_amount) > 0 ? 'warning' : 'default'} />
        <StatTile label="Grand total" value={money(data.grand_total)} sub={fx(data.grand_total) || undefined} tone="info" />
      </div>

      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardBody style={{ padding: 'var(--sp-4)' }}>
          <div className="row" style={{ gap: 'var(--sp-3)', marginBottom: 8 }}>
            <span style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--ink-700)' }}>Receipt progress</span>
            <div className="spacer" />
            <span className="num" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              {qty(data.total_received_qty)} of {qty(data.total_po_qty)} · {percent(receivedPct)}
            </span>
          </div>
          <ProgressBar value={receivedPct} tone={receivedPct >= 100 ? 'success' : receivedPct > 0 ? 'progress' : 'info'} />
        </CardBody>
      </Card>

      {/* ── Header + supplier ─────────────────────────────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))', gap: 'var(--sp-4)', marginBottom: 'var(--sp-4)' }}>
        <Card>
          <CardHeader title="Purchase order header" />
          <CardBody>
            <DetailGrid cols={3}>
              <DetailItem label="PO no." mono>{data.po_no}</DetailItem>
              <DetailItem label="Date">{formatDate(data.po_date)}</DetailItem>
              <DetailItem label="Time" mono>{text(data.po_time)}</DetailItem>
              <DetailItem label="Indent type">{text(data.po_type_name)}</DetailItem>
              <DetailItem label="Currency">
                {orderCurrency}
                {hasForeign ? ` (${rateLabel(orderCurrency, exRate)} · fixed)` : ''}
              </DetailItem>
              <DetailItem label="Payment terms">{text(data.payment_terms)}</DetailItem>
              <DetailItem label="Created by">{text(data.created_by_name)}</DetailItem>
              <DetailItem label="Requested by">{text(data.requester_name)}</DetailItem>
              <DetailItem label="Issued">{data.issued_at ? formatDateTime(data.issued_at) : 'Not issued'}</DetailItem>
              {data.remarks && <DetailItem label="Remark">{data.remarks}</DetailItem>}
            </DetailGrid>
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Supplier"
            actions={
              <Button variant="ghost" size="sm" onClick={() => navigate(`/masters/suppliers/${data.supplier_id}`)}>
                Open supplier
              </Button>
            }
          />
          <CardBody>
            <div style={{ fontSize: 'var(--text-md)', fontWeight: 600, color: 'var(--ink-900)', marginBottom: 8 }}>
              {data.supplier_name}
            </div>
            <DetailGrid cols={2}>
              <DetailItem label="Supplier code" mono>{data.supplier_code}</DetailItem>
              <DetailItem label="Contact person">{text(data.supplier_contact)}</DetailItem>
              <DetailItem label="Mobile">{text(data.supplier_mobile)}</DetailItem>
              <DetailItem label="Email">{text(data.supplier_email)}</DetailItem>
              <DetailItem label="GST no." mono>{text(data.supplier_gst)}</DetailItem>
              <DetailItem label="Location">{text([data.supplier_city, data.supplier_state].filter(Boolean).join(', '))}</DetailItem>
              <div style={{ gridColumn: '1 / -1' }}>
                <DetailItem label="Address">{text(data.supplier_address)}</DetailItem>
              </div>
            </DetailGrid>
          </CardBody>
        </Card>
      </div>

      {/* ── Lines with source traceability ────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader
          title="Purchase order lines"
          subtitle="Final rate and amount are computed by the database from quantity, rate and discount"
        />
        <CardBody flush>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 40 }}>#</th>
                  <th>Item</th>
                  <th>Machine No.</th>
                  <th>URS</th>
                  <th className="right">PO Qty</th>
                  <th className="right">Rate/pc</th>
                  <th className="right">Disc %</th>
                  <th className="right">Final Rate/pc</th>
                  <th className="right">Amount</th>
                  <th className="right">GST %</th>
                  <th className="right">GST Amt</th>
                  <th className="right">Received</th>
                  <th className="right">Pending GRN</th>
                  <th className="right">Live Stock</th>
                  <th className="center">Line Status</th>
                  {can('po.approve') && <th className="right" style={{ width: 60 }} />}
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => (
                  <tr key={l.po_line_id}>
                    <td className="cell-muted num">{l.line_no}</td>
                    <td style={{ maxWidth: 340 }}>
                      <div
                        className="cell-code"
                        style={{ cursor: 'pointer' }}
                        onClick={() => navigate(`/masters/items/${l.item_id}`)}
                      >
                        {l.item_code}
                      </div>
                      <ItemHistoryButton onOpen={() => setHistoryItemId(l.item_id)} />
                      {l.item_name && l.item_name.trim() && l.item_name.trim().toLowerCase() !== l.item_description.trim().toLowerCase() && (
                        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 500 }}>{l.item_name}</div>
                      )}
                      <div className="cell-wrap cell-strong">{l.item_description}</div>
                      <SpecCell spec={l.item_specification} itemCode={l.item_code} itemName={l.item_name ?? l.item_description} />
                      {l.remarks && (
                        <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--warning-700)', marginTop: 2 }}>
                          <strong>Note:</strong> {l.remarks}
                        </div>
                      )}
                      {(() => {
                        const vs = vendorsSummary(vendorsFromServer(l as unknown as Record<string, unknown>));
                        return vs ? (
                          <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                            <strong>Vendors:</strong> {vs}
                          </div>
                        ) : null;
                      })()}
                      {/* SRS §11.3 — where did this quantity come from? */}
                      {l.sources.length > 0 && (
                        <div className="row" style={{ gap: 5, marginTop: 5, flexWrap: 'wrap' }}>
                          <GitMerge size={11} style={{ color: 'var(--brand-500)', flexShrink: 0 }} />
                          {l.sources.map((s) => (
                            <button
                              key={s.source_id}
                              onClick={() => navigate(`/indents/${s.indent_id}`)}
                              className="chip"
                              style={{ cursor: 'pointer' }}
                              title={`Indent ${s.indent_no} line ${s.indent_line_no}: ${qty(s.consumed_qty)} of ${qty(s.indent_qty)} consumed`}
                            >
                              {s.indent_no} · L{s.indent_line_no} · {qty(s.consumed_qty)}
                            </button>
                          ))}
                        </div>
                      )}
                    </td>
                    {/* A line from indent lines has the machine they all are for, else it names theirs. */}
                    <td className="cell-muted" title={l.machine_department_name ?? undefined}>
                      {l.machine_no || l.source_machine_nos || '—'}
                    </td>
                    {/* The URS: its number opens it; a Direct line's new item without one says so. */}
                    <td>
                      {l.urs ? (
                        <Link className="chip" to={`/urs/${l.urs.id}`} title="Open the URS">{l.urs.ursNo}</Link>
                      ) : !isDirectLine(l) ? (
                        <span className="cell-muted" title="A line from an indent: its URS is on the indent line">—</span>
                      ) : ursMissing.includes(l) ? (
                        <div>
                          <Badge tone="danger">URS required</Badge>
                          {mayFillUrs && (
                            <div style={{ marginTop: 4 }}>
                              <Button variant="danger" size="xs" onClick={() => openUrs(l)}>Fill URS</Button>
                            </div>
                          )}
                        </div>
                      ) : mayFillUrs && lineUrsApplies(l) ? (
                        <Button variant="ghost" size="xs" onClick={() => openUrs(l)} title="Add a URS for this item (optional)">Add URS</Button>
                      ) : (
                        <span className="cell-muted" title={!lineUrsApplies(l) ? 'URS not required (Item Master Col V: URS Require is No)' : undefined}>—</span>
                      )}
                    </td>
                    <td className="right num cell-strong">{qty(l.po_qty)}</td>
                    <td className="right num cell-muted">
                      <div>{money(l.rate, 4)}</div>
                      {hasForeign && <div style={{ fontSize: 'var(--text-2xs)' }}>{orderCurrency} {foreignRateFromInr(String(l.rate), exRate)}</div>}
                    </td>
                    <td className="right num">{Number(l.discount_pct) > 0 ? percent(l.discount_pct, 2) : '—'}</td>
                    <td className="right num">
                      <div>{money(l.final_rate, 4)}</div>
                      {hasForeign && <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>{orderCurrency} {foreignRateFromInr(String(l.final_rate), exRate)}</div>}
                    </td>
                    <td className="right num cell-strong">
                      <div>{money(l.amount)}</div>
                      {hasForeign && <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 400 }}>{fx(l.amount)}</div>}
                    </td>
                    <td className="right num">{Number(l.gst_pct) > 0 ? percent(l.gst_pct, 2) : '—'}</td>
                    <td className="right num cell-muted">
                      <div>{money(l.gst_amount)}</div>
                      {hasForeign && <div style={{ fontSize: 'var(--text-2xs)' }}>{fx(l.gst_amount)}</div>}
                    </td>
                    <td className="right num" style={{ color: 'var(--success-600)' }}>
                      <div>{qty(l.received_qty)}</div>
                      {(Number(l.qc_rejected_qty ?? 0) > 0 || Number(l.qc_hold_qty ?? 0) > 0) && (
                        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--danger-600)' }}>
                          {Number(l.qc_rejected_qty ?? 0) > 0 ? `Rej ${qty(l.qc_rejected_qty)}` : ''}
                          {Number(l.qc_hold_qty ?? 0) > 0 ? ` Hold ${qty(l.qc_hold_qty)}` : ''}
                        </div>
                      )}
                    </td>
                    {/* What the order still expects, as the tiles and the total below count it:
                        a short-closed order's lines said 6 pending under a total of 0. */}
                    <td className="right num" style={{ color: Number(l.open_pending_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
                      {qty(l.open_pending_qty)}
                    </td>
                    <td className="right num cell-muted">
                      {l.live_stock_qty != null ? `${qty(l.live_stock_qty)} ${text(l.uom_code)}`.trim() : '—'}
                    </td>
                    <td className="center">
                      <StatusBadge status={l.line_status} />
                      {l.is_closed && l.closed_reason && (
                        <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', maxWidth: 160 }} title={l.closed_reason}>
                          {l.closed_reason}
                        </div>
                      )}
                    </td>
                    {can('po.approve') && (
                      <td className="right">
                        {!l.is_closed && isReceivable && Number(l.pending_grn_qty) > 0 && (
                          <Button variant="ghost" size="sm" title="Short-close this line (its balance will not be received)"
                                  onClick={() => { setLineReason(''); setLineAction({ line: l, kind: 'short-close' }); }}>
                            <Lock size={13} />
                          </Button>
                        )}
                        {l.is_closed && data.status !== 'CANCELLED' && (
                          <Button variant="ghost" size="sm" title="Reopen this line"
                                  onClick={() => { setLineReason(''); setLineAction({ line: l, kind: 'reopen' }); }}>
                            <LockOpen size={13} />
                          </Button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={4}>Total</td>
                  <td className="right num">{qty(data.total_po_qty)}</td>
                  <td colSpan={3} />
                  <td className="right num" style={{ fontSize: 'var(--text-md)' }}>
                    <div>{money(data.total_amount)}</div>
                    {hasForeign && <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 400 }}>{fx(data.total_amount)}</div>}
                  </td>
                  <td />
                  <td className="right num cell-strong">
                    <div>{money(data.total_gst_amount)}</div>
                    {hasForeign && <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 400 }}>{fx(data.total_gst_amount)}</div>}
                  </td>
                  <td className="right num">{qty(data.total_received_qty)}</td>
                  <td className="right num">{qty(data.total_pending_qty)}</td>
                  <td />
                  <td />
                  {can('po.approve') && <td />}
                </tr>
              </tfoot>
            </table>
          </div>
        </CardBody>
      </Card>

      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader title="Charges" subtitle="Applied on the line subtotal; GST is per line item above" />
        <CardBody>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-3)' }}>
            <DetailItem label="Subtotal">{money(data.total_amount)}</DetailItem>
            <DetailItem label="GST">{money(data.total_gst_amount)}</DetailItem>
            <DetailItem label="Discount">
              − {money(data.discount_amount)}
              {data.discount_mode === 'PERCENTAGE' && Number(data.discount_value) > 0 && ` (${percent(data.discount_value, 2)})`}
            </DetailItem>
            <DetailItem label="Freight">
              + {money(data.freight_amount)}
              {data.freight_mode === 'PERCENTAGE' && Number(data.freight_value) > 0 && ` (${percent(data.freight_value, 2)})`}
            </DetailItem>
            <DetailItem label="Packing">
              + {money(data.packing_amount)}
              {data.packing_mode === 'PERCENTAGE' && Number(data.packing_value) > 0 && ` (${percent(data.packing_value, 2)})`}
            </DetailItem>
            <DetailItem label="Insurance">
              + {money(data.insurance_amount)}
              {data.insurance_mode === 'PERCENTAGE' && Number(data.insurance_value) > 0 && ` (${percent(data.insurance_value, 2)})`}
            </DetailItem>
          </div>
          <div className="row" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--border)', paddingTop: 'var(--sp-3)' }}>
            <strong style={{ fontSize: 'var(--text-md)' }}>Grand Total</strong>
            <div className="right">
              <strong className="num" style={{ fontSize: 'var(--text-lg)' }}>{money(data.grand_total)}</strong>
              {hasForeign && (
                <div className="num cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
                  {fx(data.grand_total)} · {rateLabel(orderCurrency, exRate)}
                </div>
              )}
            </div>
          </div>
        </CardBody>
      </Card>

      {/* Its Terms & Conditions as printed, the revisions, and "Amend terms" (078). */}
      <PoTermsCard poId={data.id} poNo={data.po_no} status={data.status} />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))', gap: 'var(--sp-4)' }}>
        <Card>
          <CardHeader icon={<Truck size={15} />} title="Goods receipts"
                      subtitle={data.grns.length === 0 ? 'Nothing received yet' : `${data.grns.length} receipt(s)`} />
          <CardBody flush>
            {data.grns.length === 0 ? (
              <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                {isReceivable
                  ? 'No goods received against this order yet.'
                  : 'This order has no goods receipts.'}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead>
                    <tr><th>GRN No</th><th>Date</th><th>Challan</th><th className="center">Status</th><th className="right">Qty</th><th className="right">Value</th></tr>
                  </thead>
                  <tbody>
                    {data.grns.map((g) => (
                      <tr key={g.id} className="clickable" onClick={() => navigate(`/grn/${g.id}`)}>
                        <td className="cell-code">{g.grn_no}</td>
                        <td>{formatDate(g.grn_date)}</td>
                        <td className="cell-muted">{text(g.challan_no)}</td>
                        <td className="center"><StatusBadge status={g.status} /></td>
                        <td className="right num">{qty(g.total_qty)}</td>
                        <td className="right num cell-strong">{money(g.total_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader icon={<FileText size={15} />} title="Source indents"
                      subtitle={data.sourceIndents.length === 0 ? 'Direct PO: made without an indent' : `Made from ${countWords(data.sourceIndents.length, 'indent')}`} />
          <CardBody flush>
            {data.sourceIndents.length === 0 ? (
              <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                This is a Direct PO: it was made without an indent, so no indent quantity was used.
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead><tr><th>Indent No</th><th>Date</th><th className="right">Lines drawn</th><th className="right">Qty consumed</th></tr></thead>
                  <tbody>
                    {data.sourceIndents.map((si) => {
                      const rows = data.lines.flatMap((l) => l.sources.filter((s) => s.indent_id === si.indentId));
                      const consumed = rows.reduce((sum, s) => sum + Number(s.consumed_qty), 0);
                      return (
                        <tr key={si.indentId} className="clickable" onClick={() => navigate(`/indents/${si.indentId}`)}>
                          <td className="cell-code">
                            {si.indentNo}{' '}
                            {si.financialYear && si.financialYear !== data.financial_year && <FyBadge fy={si.financialYear} />}
                          </td>
                          <td>{formatDate(si.indentDate)}</td>
                          <td className="right num">{count(rows.length)}</td>
                          <td className="right num cell-strong">{qty(consumed)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>
      </div>
        </>
      )}

      <ConfirmDialog
        open={action !== null}
        onClose={() => { setAction(null); setReason(''); }}
        onConfirm={() => { if (action && id) run.submit({ poId: id, kind: action, reason: reason || undefined }); }}
        loading={run.isPending}
        title={
          action === 'issue' ? 'Issue this purchase order?'
            : action === 'cancel' ? 'Cancel this purchase order?'
            : action === 'short-close' ? 'Short close this purchase order?'
            : action === 'reopen' ? 'Reopen this short-closed purchase order?'
            : action === 'unapprove' ? 'Unapprove this purchase order?'
            : 'Delete this draft?'
        }
        confirmLabel={
          action === 'issue' ? 'Issue PO'
            : action === 'cancel' ? 'Cancel PO'
            : action === 'short-close' ? 'Short close'
            : action === 'reopen' ? 'Reopen'
            : action === 'unapprove' ? 'Unapprove'
            : 'Delete'
        }
        variant={action === 'issue' || action === 'reopen' || action === 'unapprove' ? 'primary' : action === 'short-close' ? 'accent' : 'danger'}
        requireReason={action === 'cancel' || action === 'short-close' || action === 'reopen' || action === 'unapprove'}
        reasonLabel={action === 'cancel' ? 'Cancellation reason' : action === 'reopen' ? 'Reopen reason' : action === 'unapprove' ? 'Unapprove reason' : 'Reason for closing short'}
        reasonValue={reason}
        onReasonChange={setReason}
        message={
          action === 'issue' ? <>PO <strong>{data.po_no}</strong> becomes open for goods receipt. After that its lines are changed only by an amendment, with a reason.</>
            : action === 'cancel' ? <>The order is cancelled and any indent quantity it reserved becomes available again. An order with goods already received cannot be cancelled — short close it instead.</>
            : action === 'short-close' ? <>The outstanding <strong>{qty(data.total_pending_qty)}</strong> will no longer be expected or counted as pending exposure. No further receipts will be accepted.</>
            : action === 'reopen' ? <>The order is open again for its remaining quantity and its status is worked out again from its receipts. Lines closed one by one stay closed until reopened.</>
            : action === 'unapprove' ? <>PO <strong>{data.po_no}</strong> goes back to <strong>Draft</strong>. Its indent can then be unapproved and corrected; issue this order again after the indent is approved again. Only an HOD/Admin can do this.</>
            : <>Draft <strong>{data.po_no}</strong> will be permanently deleted.</>
        }
      />

      {/* p3-flow: one line's short-close / reopen. */}
      <ConfirmDialog
        open={lineAction !== null}
        onClose={() => { setLineAction(null); setLineReason(''); }}
        onConfirm={() => { if (lineAction) runLine.mutate(lineAction); }}
        loading={runLine.isPending}
        title={lineAction?.kind === 'reopen' ? 'Reopen this line?' : 'Short-close this line?'}
        confirmLabel={lineAction?.kind === 'reopen' ? 'Reopen line' : 'Short-close line'}
        variant={lineAction?.kind === 'reopen' ? 'primary' : 'accent'}
        requireReason
        reasonLabel={lineAction?.kind === 'reopen' ? 'Reopen reason' : 'Reason for closing short'}
        reasonValue={lineReason}
        onReasonChange={setLineReason}
        message={lineAction ? (
          lineAction.kind === 'reopen'
            ? <>Line {lineAction.line.line_no} ({lineAction.line.item_code}) accepts receipts again for its remaining quantity.</>
            : <>Line {lineAction.line.line_no} ({lineAction.line.item_code}): the outstanding <strong>{qty(lineAction.line.pending_grn_qty)}</strong> will not be received. The other lines stay open; the order completes when every line is received or closed.</>
        ) : null}
      />

      <DocumentSoftCopyModal kind="po" id={Number(id)} docNo={data.po_no} open={previewOpen} onClose={() => setPreviewOpen(false)} />
      <ItemHistoryModal itemId={historyItemId} context="po" onClose={() => setHistoryItemId(null)} />

      {/* A URS for a Direct line that has none, saved at once (POST /urs). It takes the line's machine. */}
      <UrsDialog
        key={ursFor?.po_line_id ?? 'closed'}
        open={ursFor != null}
        onClose={() => { if (!fillUrs.isPending) { setUrsFor(null); setUrsError(null); } }}
        value={ursFor ? { ...emptyUrs(), machineId: ursFor.machine_id != null ? Number(ursFor.machine_id) : null } : null}
        labels={ursFor ? { ...emptyUrsLabels(), machineNo: ursFor.machine_no ?? null } : null}
        machineLocked={ursFor?.machine_id != null ? 'The machine of this order line. To change it, edit or amend the order.' : null}
        itemLabel={ursFor ? `${data.po_no}, line ${ursFor.line_no}: ${ursFor.item_code} · ${ursFor.item_description}` : undefined}
        saving={fillUrs.isPending}
        error={ursError?.message ?? null}
        fieldErrors={ursError instanceof ApiError ? ursError.fieldErrors : null}
        onSave={(input) => { if (ursFor) fillUrs.mutate({ line: ursFor, input }); }}
      />
    </>
  );
}
