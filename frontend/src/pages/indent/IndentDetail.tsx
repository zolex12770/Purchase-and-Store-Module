/**
 * Purchase Indent — document view (SRS §10, §14).
 *
 * Header, lines with live balances, approval history, and the purchase orders the
 * indent produced — the drill-down §14 requires from a document to what it became.
 */
import { useMemo, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, Pencil, Send, CheckCircle2, XCircle, Ban,
  ShoppingCart, RotateCcw, Trash2, History, Lock, LockOpen,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { ItemHistoryModal, ItemHistoryButton } from '../../components/ItemHistoryModal';
import { DocumentSoftCopyModal } from '../../components/DocumentSoftCopyModal'; // p2-docs
import { DocumentActionBar, EmbeddedDocumentPreview } from '../../components/DocumentActionBar';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader, PrintHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, CardHeader, StatusBadge, Badge, ConfirmDialog, DetailItem, DetailGrid, LoadingBlock, ErrorState, ProgressBar,
  Modal, Field, Input, Textarea, Banner, Segmented,
} from '../../components/ui';
import { ORDER_STATUS_LABEL, APPROVAL_EVIDENCE_LABEL, approvedQtyError } from '../../lib/indentLines';
import { StatTile } from '../../components/KpiCard';
import { SpecCell } from '../../components/SpecModal';
import { money, qty, formatDate, formatDateTime, count, text, statusLabel } from '../../lib/format';
import { withFy, indentPendingLinesHref } from '../../lib/financialYear';
import { FyBadge } from '../../components/FyBadge';
import { WorkflowTracker } from '../../components/WorkflowTracker';
import { indentReceiptPoIds, indentStages } from '../../lib/workflowStages';
import { useWorkflowReceipts } from '../../lib/useWorkflowReceipts';
import { UrsDialog } from '../../components/UrsDialog';
import {
  createUrs, emptyUrs, emptyUrsLabels, lineNeedsUrs, useNewItemsCheck, type UrsInput, type UrsView,
} from '../../lib/urs';

interface IndentLine {
  indent_line_id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name?: string;
  item_description: string;
  item_specification: string;
  indent_qty: string;
  ordered_qty: string;
  pending_qty: string;
  live_stock_qty?: string | number | null;
  pending_grn_qty?: string | number | null;
  estimated_rate: string | null;
  estimated_value: string;
  uom_code: string | null;
  department_name: string | null;
  cost_centre_name: string | null;
  line_status: string;
  is_eligible_for_po: boolean;
  required_by_date: string | null;
  remarks: string;
  /* p3-flow (migration 067): line HOD approval, Pending PO Qty, line close. */
  approval_state?: string;
  approved_qty?: string;
  pending_po_qty?: string;
  awaiting_approval_qty?: string;
  order_status?: string;
  approval_evidence?: string | null;
  line_complete?: boolean;
  approval_reason?: string | null;
  approval_decided_at?: string | null;
  approval_decided_by_name?: string | null;
  approval_authority?: string | null;
  is_closed?: boolean;
  closed_reason?: string | null;
  closed_at?: string | null;
  closed_by_name?: string | null;
  /* Migration 148: the machine the line is for, whether its item is new (needs a URS) and its URS. */
  machine_id?: number | string | null;
  machine_no?: string | null;
  machine_department_name?: string | null;
  department_id?: number | null;
  is_new_item?: boolean;
  urs?: UrsView | null;
  urs_applies?: boolean;
  /** The line's own HOD decision (approval_state also says REJECTED for every line of a rejected indent). */
  line_approval_status?: string | null;
  line_source?: string | null;
  trigger_available_stock?: string | number | null;
  trigger_reorder_level?: string | number | null;
  trigger_max_stock?: string | number | null;
  trigger_pipeline_qty?: string | number | null;
  trigger_reason?: string | null;
}

interface IndentDoc {
  id: number;
  indent_no: string;
  /** p8: the indent's financial year ('2026-27'): numbers restart every 1 April. */
  financial_year?: string | null;
  indent_date: string;
  indent_time: string;
  status: string;
  indent_type_name: string | null;
  department_id?: number | null;
  department_name: string | null;
  cost_centre_name: string | null;
  suggested_supplier_name: string | null;
  requested_by_name: string | null;
  requested_by_code: string | null;
  approved_by_name: string | null;
  rejected_by_name: string | null;
  approved_at: string | null;
  rejected_at: string | null;
  submitted_at: string | null;
  rejection_reason: string | null;
  required_by_date: string | null;
  remarks: string;
  line_count: number;
  total_indent_qty: string;
  total_ordered_qty: string;
  total_pending_qty: string;
  total_estimated_value: string;
  eligible_line_count: number;
  /* p3-flow: Requested By (RequesterSelect) and the line approval summary. */
  requester_user_id?: number | null;
  requester_name?: string | null;
  requester_display?: string | null;
  /** Who raised it in the ERP (the URS rights of its raiser, migration 148). */
  created_by?: number | string | null;
  requested_by_user_id?: number | string | null;
  pending_hod_line_count?: number;
  approved_line_count?: number;
  rejected_line_count?: number;
  open_line_count?: number;
  total_approved_qty?: string;
  total_pending_po_qty?: string;
  approval_state?: string | null;
  /** When the server sends it: may the viewer decide this indent's lines (their department / a Purchase HOD). */
  viewer_may_decide?: boolean;
  /** Owner 2026-12-04: why this viewer may not edit the indent (null: may edit), and whether saving resets an approval. */
  viewer_edit_block?: string | null;
  viewer_edit_resets_approval?: boolean;
  /** Owner 5-Dec-2026: 'AMEND' when the viewer may amend this approved indent (indent.adjust), with a reason. */
  viewer_edit_mode?: 'AMEND' | 'EDIT';
  /** Purchase orders drawing on it: issued ones block its unapproval; drafts do not. */
  issued_po_nos?: string[];
  draft_po_nos?: string[];
  indent_source?: 'MANUAL' | 'AUTO_REORDER' | string | null;
  auto_trigger_event?: string | null;
  auto_generated_at?: string | null;
  lines: IndentLine[];
  approvals: { id: number; action: string; reason: string | null; from_status: string; to_status: string; created_at: string; actor_name: string | null; actor_code: string | null }[];
  /** p3-flow (migration 067): every line-level act - HOD approve / reject, marked pending, short-close, reopen. */
  lineApprovals?: { id: number; indent_line_id: number; action: string; from_state: string | null; to_state: string | null; qty: string | null; reason: string | null; authority: string | null; source: string; run_id: string | null; created_at: string; actor_name: string | null }[];
  linkedPurchaseOrders: { po_id: number; po_no: string; financial_year?: string | null; po_date: string; status: string; total_amount: string; supplier_name: string }[];
}

type ActionKind = 'submit' | 'approve' | 'reject' | 'unapprove' | 'cancel' | 'reopen' | 'delete' | 'short-close' | 'reopen-closed';

/** One line's decision or close (p3-flow): approve / reject by the HOD, short-close / reopen with a reason. */
type LineActionKind = 'approve' | 'reject' | 'short-close' | 'reopen';

export default function IndentDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { can, canAny, user, isSuperAdmin } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();

  const [action, setAction] = useState<ActionKind | null>(null);
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  // p2-docs: preview, print, PDF and Excel of the soft copy (components/DocumentSoftCopyModal).
  const [previewOpen, setPreviewOpen] = useState(false);
  const [docView, setDocView] = useState<'details' | 'print'>('details');

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['indent', id],
    queryFn: () => api.get<IndentDoc>(`/indents/${id}`),
  });

  const run = useMutation({
    mutationFn: (kind: ActionKind) =>
      kind === 'delete'
        ? api.del<{ message: string }>(`/indents/${id}`)
        : api.post<{ message: string }>(`/indents/${id}/${kind}`, { reason: reason || undefined }),
    onSuccess: (res, kind) => {
      toast.success('Indent updated', res.message);
      setAction(null); setReason('');
      void qc.invalidateQueries({ queryKey: ['indents'] });
      void qc.invalidateQueries({ queryKey: ['indent', id] });
      if (kind === 'delete') navigate('/indents');
    },
    onError: (err) => toast.fromError(err),
  });

  /* p3-flow: one line's HOD decision or close, each with the reason the server requires. */
  const [lineAction, setLineAction] = useState<{ line: IndentLine; kind: LineActionKind } | null>(null);
  const [lineQty, setLineQty] = useState('');
  const [lineReason, setLineReason] = useState('');
  const [lineError, setLineError] = useState<string | null>(null);
  const openLineAction = (line: IndentLine, kind: LineActionKind) => {
    setLineAction({ line, kind });
    setLineQty(String(Number(line.indent_qty)));
    setLineReason('');
    setLineError(null);
  };
  const runLine = useMutation({
    mutationFn: ({ line, kind }: { line: IndentLine; kind: LineActionKind }) => {
      if (kind === 'approve') {
        const v = lineQty.trim();
        return api.post<{ message: string }>('/indents/lines/approve', {
          lines: [Number(v) === Number(line.indent_qty) ? { indentLineId: line.indent_line_id } : { indentLineId: line.indent_line_id, approvedQty: v }],
          remarks: lineReason.trim() || undefined,
        });
      }
      if (kind === 'reject') {
        return api.post<{ message: string }>('/indents/lines/reject', { indentLineIds: [line.indent_line_id], reason: lineReason.trim() });
      }
      return api.post<{ message: string }>(`/indents/${id}/lines/${line.indent_line_id}/${kind}`, { reason: lineReason.trim() });
    },
    onSuccess: (res) => {
      toast.success('Indent line updated', res.message);
      setLineAction(null); setLineReason(''); setLineError(null);
      void qc.invalidateQueries({ queryKey: ['indents'] });
      void qc.invalidateQueries({ queryKey: ['indent', id] });
      void qc.invalidateQueries({ queryKey: ['indent-pending-lines'] });
      void qc.invalidateQueries({ queryKey: ['indents-eligible-lines'] });
    },
    onError: (err) => {
      setLineError(err instanceof Error ? err.message : 'The change could not be saved.');
      toast.fromError(err);
    },
  });

  /* URS (migration 148): which items are new while the URS is switched on (asked as the form asks), and
     a URS filled here for a line that has none. */
  const newItems = useNewItemsCheck(data?.lines.map((l) => Number(l.item_id)) ?? [], { indentId: Number(id) }, data != null);
  const [ursFor, setUrsFor] = useState<IndentLine | null>(null);
  const [ursError, setUrsError] = useState<Error | null>(null);
  const openUrs = (line: IndentLine) => { setUrsError(null); setUrsFor(line); };
  const fillUrs = useMutation({
    mutationFn: ({ line, input }: { line: IndentLine; input: UrsInput }) => createUrs({ indentLineId: Number(line.indent_line_id) }, input),
    onSuccess: (view) => {
      toast.success('URS saved', `${view.ursNo} · ${view.itemCode}`);
      setUrsFor(null);
      setUrsError(null);
      void qc.invalidateQueries({ queryKey: ['indent', id] });
    },
    onError: (err) => {
      setUrsError(err instanceof Error ? err : new Error('The URS could not be saved.'));
      // Someone filled it meanwhile: show theirs.
      if (err instanceof ApiError && err.status === 409) void qc.invalidateQueries({ queryKey: ['indent', id] });
    },
  });

  // p9: where the indent stands in the purchase process (display only). Its QC and stock steps
  // need the posted GRNs of its orders: one GRN-list request, sent once something was received.
  const workflowReceipts = useWorkflowReceipts(data ? indentReceiptPoIds(data) : []);
  const workflowStages = useMemo(() => (data ? indentStages(data, workflowReceipts) : []), [data, workflowReceipts]);

  if (isLoading) return <LoadingBlock label="Loading indent…" />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  if (!data) return null;

  const isDraft = data.status === 'DRAFT';
  const isPending = data.status === 'PENDING_APPROVAL';
  const isApproved = data.status === 'APPROVED';
  // Server-side rule (indent/routes.ts): a Super Admin MAY approve their own
  // indent; every other approver may not. Mirror that exactly here — this is
  // a UX convenience only, never the actual authorization boundary, which the
  // server re-checks on every request regardless.
  const ownIndent = data.requested_by_code === user?.employeeId;
  const blockedBySelfApproval = ownIndent && !isSuperAdmin;
  // Mirrors the server-side guard (indent/routes.ts): an APPROVED indent
  // cannot be unapproved once any of its quantity has actually been drawn
  // into a purchase order — reverse the PO first, not the indent.
  // Owner 2026-12-04: only ISSUED purchase orders block the unapproval (unapprove those first);
  // one unapproved back to draft does not.
  const issuedPoNos = data.issued_po_nos ?? [];
  const hasBeenOrdered = data.issued_po_nos ? issuedPoNos.length > 0 : Number(data.total_ordered_qty) > 0;
  const editBlock = data.viewer_edit_block ?? null;

  const orderedPct = Number(data.total_indent_qty) > 0
    ? (Number(data.total_ordered_qty) / Number(data.total_indent_qty)) * 100
    : 0;

  // p3-flow: line decisions follow the server's authority (department HOD / Purchase HOD); the
  // buttons are a convenience, the server answers 403 / 422 with its reason otherwise.
  const mayDecideLines = data.viewer_may_decide !== false;
  const mayClose = can('indent.approve') || can('po.approve');
  const isClosed = data.status === 'CLOSED';
  const pendingHodLines = data.pending_hod_line_count ?? data.lines.filter((l) => l.approval_state === 'PENDING_HOD').length;
  const requesterShown = data.requester_display ?? data.requester_name ?? data.requested_by_name;
  // URS rights, as the server decides them (urs/service.ts mayEditIndentUrs): the indent and purchase roles on
  // any indent not cancelled; its raiser or requester while it is a draft or awaiting approval.
  const ownsIndent = user != null && [data.created_by, data.requested_by_user_id, data.requester_user_id]
    .some((v) => v != null && Number(v) === user.id);
  const mayFillUrs = data.status !== 'CANCELLED' && (isSuperAdmin
    || canAny('indent.edit', 'indent.adjust', 'indent.approve', 'po.create', 'po.edit')
    || (can('indent.create') && ownsIndent && (isDraft || isPending)));
  // A new item without its URS (Maintenance department only; a line the HOD rejected needs none; nothing on cancelled).
  // The line's own decision, as the server's rule reads it: a whole indent sent back still needs them to resubmit.
  const lineRejected = (l: IndentLine) =>
    (l.line_approval_status !== undefined ? l.line_approval_status : l.approval_state) === 'REJECTED';
  const lineUrsApplies = (l: IndentLine) =>
    l.urs_applies ?? lineNeedsUrs(l, newItems.data);
  const ursMissing = data.status === 'CANCELLED' ? []
    : data.lines.filter((l) => !lineRejected(l) && lineUrsApplies(l) && lineNeedsUrs(l, newItems.data));

  return (
    <>
      <PrintHeader title={`Purchase Indent ${withFy(data.indent_no, data.financial_year)}`} />

      <PageHeader
        title={
          <span className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
            {withFy(data.indent_no, data.financial_year)}
            <StatusBadge status={data.status} />
          </span>
        }
        subtitle={`Raised ${formatDate(data.indent_date)} by ${text(data.requested_by_name)} · ${count(data.line_count)} line(s)`}
        breadcrumbs={[
          { label: 'Purchase Indent', to: '/indents' },
          { label: 'Data', to: '/indents' },
          { label: data.indent_no },
        ]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/indents')}>Back</Button>
            <DocumentActionBar kind="indent" id={Number(id)} docNo={data.indent_no} onOpenPreview={() => setPreviewOpen(true)} />

            {/* Owner 2026-12-04: once created only a Super Admin edits an indent; an HOD/Admin only after
                unapproving it (and the purchase orders on it). The server decides (viewer_edit_block). */}
            {/* Owner 5-Dec-2026: an approved indent (or one closed because everything is ordered) is AMENDED
                by an indent.adjust holder with the authority: lines added, removed or changed, with a reason. */}
            {(isDraft || isPending || isApproved || isClosed) && (can('indent.edit') || can('indent.approve') || can('indent.adjust') || isSuperAdmin) && (
              editBlock == null
                ? <Button variant="secondary" size="sm" icon={<Pencil size={13} />} onClick={() => navigate(`/indents/${id}/edit`)}
                          title={data.viewer_edit_mode === 'AMEND'
                            ? 'Amend this approved indent: add, remove or change lines, with a reason (recorded with the old and new values)'
                            : data.viewer_edit_resets_approval ? 'Saving sends this approved indent back for approval' : undefined}>
                    {data.viewer_edit_mode === 'AMEND' ? 'Amend' : 'Edit'}
                  </Button>
                : <Button variant="secondary" size="sm" icon={<Pencil size={13} />} disabled title={editBlock}>{isApproved || isClosed ? 'Amend' : 'Edit'}</Button>
            )}
            {isDraft && can('indent.create') && (
              <Button variant="primary" size="sm" icon={<Send size={13} />} onClick={() => setAction('submit')}>Submit</Button>
            )}
            {isDraft && can('indent.delete') && (
              <Button variant="ghost" size="sm" icon={<Trash2 size={13} />} onClick={() => setAction('delete')}>Delete</Button>
            )}

            {isPending && can('indent.approve') && (
              <Button
                variant="success" size="sm" icon={<CheckCircle2 size={13} />}
                onClick={() => setAction('approve')}
                disabled={blockedBySelfApproval}
                title={blockedBySelfApproval ? 'You cannot approve an indent you raised yourself' : undefined}
              >
                Approve
              </Button>
            )}
            {isPending && can('indent.reject') && (
              <Button variant="danger" size="sm" icon={<XCircle size={13} />} onClick={() => { setReason(''); setAction('reject'); }}>
                Reject
              </Button>
            )}

            {data.status === 'REJECTED' && can('indent.edit') && (
              <Button variant="secondary" size="sm" icon={<RotateCcw size={13} />} onClick={() => setAction('reopen')}>
                Reopen as draft
              </Button>
            )}

            {isApproved && data.eligible_line_count > 0 && can('po.create') && (
              <Button
                variant="primary" size="sm" icon={<ShoppingCart size={13} />}
                onClick={() => navigate(`/purchase-orders/new?indentId=${data.id}`)}
              >
                Create purchase order
              </Button>
            )}
            {isApproved && can('indent.approve') && (
              <Button
                variant="danger" size="sm" icon={<RotateCcw size={13} />}
                onClick={() => { setReason(''); setAction('unapprove'); }}
                disabled={hasBeenOrdered}
                title={hasBeenOrdered
                  ? `Unapprove purchase order ${issuedPoNos.join(', ') || 'drawing on it'} first, then this indent`
                  : undefined}
              >
                Unapprove
              </Button>
            )}
            {(isDraft || isApproved) && can('indent.edit') && (
              <Button variant="ghost" size="sm" icon={<Ban size={13} />} onClick={() => { setReason(''); setAction('cancel'); }}>
                Cancel
              </Button>
            )}
            {isApproved && mayClose && (data.open_line_count ?? 1) > 0 && (
              <Button variant="ghost" size="sm" icon={<Lock size={13} />} onClick={() => { setReason(''); setAction('short-close'); }}
                      title="Close every line that is not complete; their pending quantity is released">
                Short-close indent
              </Button>
            )}
            {isClosed && mayClose && (
              <Button variant="secondary" size="sm" icon={<LockOpen size={13} />} onClick={() => { setReason(''); setAction('reopen-closed'); }}>
                Reopen closed indent
              </Button>
            )}
          </>
        }
      />

      <WorkflowTracker title="Purchase process" stages={workflowStages} status={<StatusBadge status={data.status} />} />

      {data.status === 'REJECTED' && data.rejection_reason && (
        <div
          role="alert"
          style={{
            padding: 'var(--sp-4)', marginBottom: 'var(--sp-4)',
            background: 'var(--danger-50)', border: '1px solid var(--danger-100)',
            borderLeft: '3px solid var(--danger-500)', borderRadius: 'var(--radius-sm)',
          }}
        >
          <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--danger-700)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
            Rejected by {text(data.rejected_by_name)} · {formatDateTime(data.rejected_at)}
          </div>
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--ink-800)', marginTop: 5 }}>{data.rejection_reason}</div>
        </div>
      )}

      {/* p3-flow: lines still awaiting their HOD cannot be ordered (owner rule 1). */}
      {pendingHodLines > 0 && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Banner
            tone="warning"
            action={
              <Button variant="secondary" size="sm" onClick={() => navigate(indentPendingLinesHref(data.id))}>
                Open in HOD queue
              </Button>
            }
          >
            <strong>{count(pendingHodLines)} line(s) awaiting HOD approval.</strong>{' '}
            They cannot be put on a purchase order until an authorised HOD of {text(data.department_name)} (or a Purchase HOD) approves them.
            {data.approved_line_count != null && <> Approved: {count(data.approved_line_count)}</>}
            {data.rejected_line_count ? <> · Rejected: {count(data.rejected_line_count)}</> : null}
          </Banner>
        </div>
      )}

      {/* URS (migration 148): a draft with new items goes for approval only with their URS. */}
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
              this indent is submitted:
            </strong>{' '}
            {ursMissing.map((l) => `line ${l.line_no} (${l.item_code})`).join(', ')}.
          </Banner>
        </div>
      )}

      {/* ── View Switcher ─────────────────────────────────────────────────── */}
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)', gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
        <Segmented
          ariaLabel="Purchase indent view mode"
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
          kind="indent" id={Number(id)} docNo={data.indent_no}
          // Machines and URS print on the indent too: a change to either shows at once.
          refreshKey={`${data.status}|${data.line_count}|${data.total_approved_qty ?? ''}|${data.lines.map((l) => `${l.machine_no ?? ''}:${l.urs?.id ?? ''}:${String(l.urs?.updatedAt ?? '')}`).join(',')}`}
        />
      ) : (
        <>
      {/* ── Summary ───────────────────────────────────────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
        <StatTile label="Indent quantity" value={qty(data.total_indent_qty)} />
        {data.total_approved_qty !== undefined && (
          <StatTile label="HOD-approved" value={qty(data.total_approved_qty)} tone="success" />
        )}
        <StatTile label="Ordered" value={qty(data.total_ordered_qty)} tone="info" />
        {data.total_pending_po_qty !== undefined ? (
          <StatTile
            label="Pending PO (approved)"
            value={qty(data.total_pending_po_qty)}
            tone={Number(data.total_pending_po_qty) > 0 ? 'warning' : 'success'}
          />
        ) : (
          <StatTile
            label="Pending PO"
            value={qty(data.total_pending_qty)}
            tone={Number(data.total_pending_qty) > 0 ? 'warning' : 'success'}
          />
        )}
        <StatTile label="Lines eligible for PO" value={count(data.eligible_line_count)} tone={data.eligible_line_count > 0 ? 'info' : 'default'} />
      </div>

      {Number(data.total_ordered_qty) > 0 && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <CardBody style={{ padding: 'var(--sp-4)' }}>
            <div className="row" style={{ gap: 'var(--sp-3)', marginBottom: 8 }}>
              <span style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--ink-700)' }}>Conversion to purchase orders</span>
              <div className="spacer" />
              <span className="num" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                {qty(data.total_ordered_qty)} of {qty(data.total_indent_qty)} ordered
              </span>
            </div>
            <ProgressBar value={orderedPct} tone={orderedPct >= 100 ? 'success' : 'progress'} />
          </CardBody>
        </Card>
      )}

      {/* ── Header details ────────────────────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader title="Indent header" />
        <CardBody>
          <DetailGrid cols={4}>
            <DetailItem label="Indent no." mono>{data.indent_no}</DetailItem>
            <DetailItem label="Date">{formatDate(data.indent_date)}</DetailItem>
            <DetailItem label="Expected date">{data.required_by_date ? formatDate(data.required_by_date) : '—'}</DetailItem>
            <DetailItem label="Time" mono>{text(data.indent_time)}</DetailItem>
            <DetailItem label="Indent type">{text(data.indent_type_name)}</DetailItem>
            <DetailItem label="Source">
              {data.indent_source === 'AUTO_REORDER'
                ? <Badge tone="info">AUTO REORDER INDENT</Badge>
                : <Badge tone="neutral">MANUAL INDENT</Badge>}
              {data.auto_trigger_event && (
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                  Trigger: {data.auto_trigger_event}
                </div>
              )}
            </DetailItem>
            <DetailItem label="Department">{text(data.department_name)}</DetailItem>
            <DetailItem label="Cost centre">{text(data.cost_centre_name)}</DetailItem>
            <DetailItem label="Requested by">
              {text(requesterShown)}
              {!data.requester_name && data.requested_by_code && <span className="cell-muted"> · {data.requested_by_code}</span>}
            </DetailItem>
            {/* p3-flow: the person who raised it in the ERP, kept as it was stored. */}
            <DetailItem label="Raised by">
              {text(data.requested_by_name)}
              {data.requested_by_code && <span className="cell-muted"> · {data.requested_by_code}</span>}
            </DetailItem>
            {data.approval_state && (
              <DetailItem label="HOD approval"><StatusBadge status={data.approval_state} /></DetailItem>
            )}
            <DetailItem label="Submitted">{data.submitted_at ? formatDateTime(data.submitted_at) : '—'}</DetailItem>
            <DetailItem label="Approved by">{text(data.approved_by_name)}</DetailItem>
            <DetailItem label="Approved at">{data.approved_at ? formatDateTime(data.approved_at) : '—'}</DetailItem>
            {data.remarks && <DetailItem label="Remark">{data.remarks}</DetailItem>}
          </DetailGrid>
        </CardBody>
      </Card>

      {/* ── Lines ─────────────────────────────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader
          title="Item lines"
          subtitle="Pending PO is the HOD-approved quantity less what valid purchase orders already hold"
        />
        <CardBody flush>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 40 }}>#</th>
                  <th>Item Code</th>
                  <th>Item Description</th>
                  <th>Machine No.</th>
                  <th>URS</th>
                  <th className="right">Indent Qty</th>
                  <th className="center">UOM</th>
                  <th className="right">Live Stock</th>
                  <th className="right">Pending GRN</th>
                  <th className="right">Approved</th>
                  <th className="right">Ordered</th>
                  <th className="right">Pending PO</th>
                  <th className="center">HOD Approval</th>
                  <th className="center">Line Status</th>
                  <th className="right" style={{ width: 120 }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => (
                  <tr key={l.indent_line_id} className="clickable" onClick={() => navigate(`/masters/items/${l.item_id}`)}>
                    <td className="cell-muted num">{l.line_no}</td>
                    <td className="cell-code">
                      <div className="row" style={{ gap: 4 }}>{l.item_code}<ItemHistoryButton onOpen={() => setHistoryItemId(l.item_id)} /></div>
                    </td>
                    <td style={{ minWidth: 200, maxWidth: 340 }}>
                      {l.item_name && l.item_name.trim() && l.item_name.trim().toLowerCase() !== l.item_description.trim().toLowerCase() && (
                        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 500 }}>{l.item_name}</div>
                      )}
                      <div className="cell-strong cell-wrap">{l.item_description}</div>
                      <SpecCell spec={l.item_specification} itemCode={l.item_code} itemName={l.item_name ?? l.item_description} />
                      {l.remarks && (
                        <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--ink-700)', fontStyle: 'italic', marginTop: 2 }}>
                          Remark: {l.remarks}
                        </div>
                      )}
                      <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                        {[l.department_name, l.cost_centre_name].filter(Boolean).join(' · ')}
                      </div>
                      {l.line_source === 'AUTO_REORDER' && l.trigger_reorder_level != null && (
                        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--info-700, var(--ink-700))', marginTop: 2 }}>
                          Auto Reorder: Avail {qty(l.trigger_available_stock ?? 0)} ≤ ROL {qty(l.trigger_reorder_level)}
                          {l.trigger_max_stock != null && Number(l.trigger_max_stock) > 0 ? ` · Max ${qty(l.trigger_max_stock)}` : ''}
                          {l.trigger_pipeline_qty != null && Number(l.trigger_pipeline_qty) > 0 ? ` · Pipeline ${qty(l.trigger_pipeline_qty)}` : ''}
                        </div>
                      )}
                    </td>
                    <td className="cell-muted" title={l.machine_department_name ?? undefined}>{l.machine_no || '—'}</td>
                    {/* The URS: its number opens it; a new item without one says so (the row itself opens the item). */}
                    <td onClick={(e) => e.stopPropagation()}>
                      {l.urs ? (
                        <Link className="chip" to={`/urs/${l.urs.id}`} title="Open the URS">{l.urs.ursNo}</Link>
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
                    <td className="right num cell-strong">{qty(l.indent_qty)}</td>
                    <td className="center"><Badge tone="neutral" plain>{l.uom_code ?? '—'}</Badge></td>
                    <td className="right num cell-muted">{l.live_stock_qty != null ? qty(l.live_stock_qty) : '—'}</td>
                    <td className="right num" style={{ color: Number(l.pending_grn_qty ?? 0) > 0 ? 'var(--info-700, var(--ink-700))' : 'var(--text-faint)', fontWeight: Number(l.pending_grn_qty ?? 0) > 0 ? 600 : 400 }}>
                      {l.pending_grn_qty != null ? qty(l.pending_grn_qty) : '—'}
                    </td>
                    <td className="right num">{l.approved_qty !== undefined ? qty(l.approved_qty) : '—'}</td>
                    <td className="right num">{qty(l.ordered_qty)}</td>
                    {(() => {
                      const pending = l.pending_po_qty ?? l.pending_qty;
                      return (
                        <td className="right num" style={{ color: Number(pending) > 0 ? 'var(--warning-600)' : 'var(--text-faint)', fontWeight: 600 }}>
                          {qty(pending)}
                        </td>
                      );
                    })()}
                    <td className="center">
                      {l.approval_state ? (
                        <div
                          title={[
                            l.approval_evidence ? APPROVAL_EVIDENCE_LABEL[l.approval_evidence] ?? l.approval_evidence : null,
                            l.approval_decided_by_name ? `By ${l.approval_decided_by_name}${l.approval_decided_at ? ` · ${formatDateTime(l.approval_decided_at)}` : ''}` : null,
                            l.approval_reason ? `Reason: ${l.approval_reason}` : null,
                          ].filter(Boolean).join('\n') || undefined}
                        >
                          <StatusBadge status={l.approval_state} />
                          {l.approval_state === 'REJECTED' && l.approval_reason && (
                            <div className="cell-wrap" style={{ fontSize: 'var(--text-2xs)', color: 'var(--danger-600)', maxWidth: 160 }}>{l.approval_reason}</div>
                          )}
                          {l.approval_evidence === 'UNVERIFIED_IMPORT' && (
                            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>No approval evidence</div>
                          )}
                        </div>
                      ) : '—'}
                    </td>
                    <td className="center">
                      {l.order_status
                        ? <StatusBadge status={l.order_status} label={ORDER_STATUS_LABEL[l.order_status as keyof typeof ORDER_STATUS_LABEL]} />
                        : <StatusBadge status={l.line_status} />}
                      {l.is_closed && (
                        <div title={[l.closed_reason, l.closed_by_name ? `By ${l.closed_by_name}` : null, l.closed_at ? formatDateTime(l.closed_at) : null].filter(Boolean).join(' · ') || undefined}>
                          <Badge tone="closed" plain>Line closed</Badge>
                        </div>
                      )}
                    </td>
                    <td className="right" onClick={(e) => e.stopPropagation()}>
                      <div className="row" style={{ gap: 2, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                        {l.approval_state === 'PENDING_HOD' && !l.is_closed && mayDecideLines && can('indent.approve') && (
                          <Button variant="ghost" size="sm" title="Approve this line" onClick={() => openLineAction(l, 'approve')}>
                            <CheckCircle2 size={14} style={{ color: 'var(--success-600)' }} />
                          </Button>
                        )}
                        {l.approval_state === 'PENDING_HOD' && !l.is_closed && mayDecideLines && can('indent.reject') && (
                          <Button variant="ghost" size="sm" title="Reject this line" onClick={() => openLineAction(l, 'reject')}>
                            <XCircle size={14} style={{ color: 'var(--danger-600)' }} />
                          </Button>
                        )}
                        {!l.is_closed && l.line_complete !== true && mayClose && ['APPROVED', 'CLOSED'].includes(data.status) && (
                          <Button variant="ghost" size="sm" title="Short-close this line (its pending quantity is released)" onClick={() => openLineAction(l, 'short-close')}>
                            <Lock size={13} />
                          </Button>
                        )}
                        {l.is_closed && mayClose && (
                          <Button variant="ghost" size="sm" title="Reopen this line" onClick={() => openLineAction(l, 'reopen')}>
                            <LockOpen size={13} />
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={5}>Total</td>
                  <td className="right num">{qty(data.total_indent_qty)}</td>
                  <td />
                  <td />
                  <td />
                  <td className="right num">{data.total_approved_qty !== undefined ? qty(data.total_approved_qty) : '—'}</td>
                  <td className="right num">{qty(data.total_ordered_qty)}</td>
                  <td className="right num">{qty(data.total_pending_po_qty ?? data.total_pending_qty)}</td>
                  <td />
                  <td />
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        </CardBody>
      </Card>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(400px, 100%), 1fr))', gap: 'var(--sp-4)' }}>
        {/* ── Linked POs ──────────────────────────────────────────────────── */}
        <Card>
          <CardHeader icon={<ShoppingCart size={15} />} title="Purchase orders from this indent"
                      subtitle={data.linkedPurchaseOrders.length === 0 ? 'None raised yet' : `${data.linkedPurchaseOrders.length} order(s)`} />
          <CardBody flush>
            {data.linkedPurchaseOrders.length === 0 ? (
              <div style={{ padding: 'var(--sp-6)', textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                {isApproved
                  ? 'This indent is approved and ready to be converted into a purchase order.'
                  : 'Purchase orders will appear here once the indent is approved and ordered.'}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table table-compact">
                  <thead><tr><th>PO No</th><th>Date</th><th>Supplier</th><th className="center">Status</th><th className="right">Value</th></tr></thead>
                  <tbody>
                    {data.linkedPurchaseOrders.map((p) => (
                      <tr key={p.po_id} className="clickable" onClick={() => navigate(`/purchase-orders/${p.po_id}`)}>
                        <td className="cell-code">
                          {p.po_no}{' '}
                          {p.financial_year && p.financial_year !== data.financial_year && <FyBadge fy={p.financial_year} />}
                        </td>
                        <td>{formatDate(p.po_date)}</td>
                        <td className="cell-wrap" style={{ minWidth: 130, maxWidth: 220 }}>{p.supplier_name}</td>
                        <td className="center"><StatusBadge status={p.status} /></td>
                        <td className="right num cell-strong">{money(p.total_amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>

        {/* ── Approval history ────────────────────────────────────────────── */}
        <Card>
          <CardHeader icon={<History size={15} />} title="Approval history" subtitle="Every state change, with its actor and reason" />
          <CardBody>
            {data.approvals.length === 0 ? (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-sm)', padding: 'var(--sp-4)' }}>
                {(data.lineApprovals?.length ?? 0) > 0
                  ? 'No document-level decision yet; the line decisions are listed below.'
                  : 'No workflow events yet — this indent is still a draft.'}
              </div>
            ) : (
              <div className="stack" style={{ gap: 0 }}>
                {data.approvals.map((a, i) => (
                  <div key={a.id} className="row" style={{ gap: 'var(--sp-3)', alignItems: 'flex-start', paddingBottom: i === data.approvals.length - 1 ? 0 : 'var(--sp-4)' }}>
                    <div className="stack" style={{ alignItems: 'center', alignSelf: 'stretch' }}>
                      <span
                        style={{
                          width: 26, height: 26, borderRadius: '50%', flexShrink: 0,
                          display: 'grid', placeItems: 'center',
                          background: a.action === 'APPROVE' ? 'var(--success-50)'
                            : a.action === 'REJECT' ? 'var(--danger-50)'
                            : a.action === 'CANCEL' ? 'var(--danger-50)' : 'var(--info-50)',
                          color: a.action === 'APPROVE' ? 'var(--success-600)'
                            : a.action === 'REJECT' || a.action === 'CANCEL' ? 'var(--danger-600)' : 'var(--info-600)',
                          border: '1px solid var(--border)',
                        }}
                      >
                        {a.action === 'APPROVE' ? <CheckCircle2 size={13} />
                          : a.action === 'REJECT' ? <XCircle size={13} />
                          : a.action === 'CANCEL' ? <Ban size={13} />
                          : a.action === 'REOPEN' ? <RotateCcw size={13} /> : <Send size={13} />}
                      </span>
                      {i < data.approvals.length - 1 && (
                        <span style={{ width: 1, flex: 1, background: 'var(--border)', marginTop: 4 }} />
                      )}
                    </div>
                    <div className="grow" style={{ minWidth: 0, paddingTop: 2 }}>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600, color: 'var(--ink-800)' }}>
                          {statusLabel(a.action)}
                        </span>
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
                          {statusLabel(a.from_status)} → {statusLabel(a.to_status)}
                        </span>
                      </div>
                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 1 }}>
                        {text(a.actor_name)}{a.actor_code ? ` · ${a.actor_code}` : ''} · {formatDateTime(a.created_at)}
                      </div>
                      {a.reason && (
                        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--ink-700)', marginTop: 4, padding: '6px 9px', background: 'var(--bg-inset)', borderRadius: 'var(--radius-xs)', border: '1px solid var(--border-subtle)' }}>
                          {a.reason}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {(data.lineApprovals?.length ?? 0) > 0 && (
              <div style={{ marginTop: 'var(--sp-4)', borderTop: '1px solid var(--border-subtle)', paddingTop: 'var(--sp-3)' }}>
                <div style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--ink-700)', marginBottom: 6 }}>Line decisions</div>
                <div className="stack" style={{ gap: 6 }}>
                  {data.lineApprovals!.map((a) => {
                    const ln = data.lines.find((l) => Number(l.indent_line_id) === Number(a.indent_line_id));
                    return (
                      <div key={a.id} style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                        <span style={{ fontWeight: 600, color: 'var(--ink-800)' }}>
                          Line {ln ? ln.line_no : '?'} · {a.action === 'MARK_PENDING' ? 'Marked pending HOD approval' : statusLabel(a.action)}
                        </span>
                        {a.from_state || a.to_state ? <> · {statusLabel(a.from_state ?? '')} → {statusLabel(a.to_state ?? '')}</> : null}
                        {a.qty != null ? <> · qty {a.qty}</> : null}
                        {' · '}{text(a.actor_name ?? (a.source === 'GOOGLE_SYNC' ? 'Sheet import' : a.source === 'CORRECTION' ? 'Admin correction' : null))} · {formatDateTime(a.created_at)}
                        {a.run_id ? <> · run {a.run_id}</> : null}
                        {a.reason && <div style={{ color: 'var(--ink-700)', marginTop: 2 }}>{a.reason}</div>}
                      </div>
                    );
                  })}
                </div>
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
        onConfirm={() => action && run.mutate(action)}
        loading={run.isPending}
        title={
          action === 'submit' ? 'Submit for approval?'
            : action === 'approve' ? 'Approve this indent?'
            : action === 'reject' ? 'Reject this indent?'
            : action === 'unapprove' ? 'Unapprove this indent?'
            : action === 'cancel' ? 'Cancel this indent?'
            : action === 'reopen' ? 'Reopen as draft?'
            : action === 'short-close' ? 'Short-close this indent?'
            : action === 'reopen-closed' ? 'Reopen this closed indent?'
            : 'Delete this draft?'
        }
        confirmLabel={
          action === 'submit' ? 'Submit'
            : action === 'approve' ? 'Approve'
            : action === 'reject' ? 'Reject'
            : action === 'unapprove' ? 'Unapprove'
            : action === 'cancel' ? 'Cancel indent'
            : action === 'reopen' ? 'Reopen'
            : action === 'short-close' ? 'Short-close'
            : action === 'reopen-closed' ? 'Reopen'
            : 'Delete'
        }
        variant={action === 'approve' ? 'success' : action === 'submit' || action === 'reopen' || action === 'unapprove' || action === 'reopen-closed' ? 'primary' : 'danger'}
        requireReason={action === 'reject' || action === 'cancel' || action === 'short-close' || action === 'reopen-closed' || action === 'unapprove'}
        reasonLabel={action === 'reject' ? 'Rejection reason' : action === 'short-close' ? 'Short-close reason' : action === 'reopen-closed' ? 'Reopen reason' : action === 'unapprove' ? 'Unapprove reason' : 'Cancellation reason'}
        reasonValue={reason}
        onReasonChange={setReason}
        message={
          action === 'submit' ? <>Indent <strong>{data.indent_no}</strong> will go to the Purchase Head and can no longer be edited.</>
            : action === 'approve' ? <>Its {count(data.line_count)} line(s) become available for purchase orders.</>
            : action === 'reject' ? <>The indent is permanently rejected. The reason is recorded on the document and in the audit trail.</>
            : action === 'unapprove' ? <>The indent returns directly to <strong>Draft</strong>, not rejected. An HOD/Admin can then correct it, and it is approved again as normal. The reason is recorded in its history.</>
            : action === 'cancel' ? <>An indent already converted into a purchase order cannot be cancelled.</>
            : action === 'reopen' ? <>The indent returns to draft so it can be corrected and resubmitted.</>
            : action === 'short-close' ? <>Every line of <strong>{data.indent_no}</strong> that is not complete is closed and its pending quantity is no longer offered for purchase orders. Lines already ordered keep their orders.</>
            : action === 'reopen-closed' ? <>The indent is open again for its remaining approved quantity. Lines that were short-closed stay closed until they are reopened one by one.</>
            : <>Draft <strong>{data.indent_no}</strong> will be permanently deleted.</>
        }
      />

      {/* p3-flow: one line's HOD decision or close. */}
      <Modal
        open={lineAction !== null}
        onClose={() => { setLineAction(null); setLineError(null); }}
        busy={runLine.isPending}
        size="sm"
        title={
          lineAction?.kind === 'approve' ? 'Approve this line?'
            : lineAction?.kind === 'reject' ? 'Reject this line?'
            : lineAction?.kind === 'short-close' ? 'Short-close this line?'
            : 'Reopen this line?'
        }
        subtitle={lineAction ? `${data.indent_no} · line ${lineAction.line.line_no} · ${lineAction.line.item_code}` : undefined}
        footer={lineAction && (() => {
          const needsReason = lineAction.kind !== 'approve';
          const qtyError = lineAction.kind === 'approve' ? approvedQtyError(lineQty, lineAction.line.indent_qty) : null;
          return (
            <>
              <Button variant="secondary" onClick={() => setLineAction(null)} disabled={runLine.isPending}>Cancel</Button>
              <Button
                variant={lineAction.kind === 'approve' ? 'success' : lineAction.kind === 'reopen' ? 'primary' : 'danger'}
                loading={runLine.isPending}
                disabled={(needsReason && !lineReason.trim()) || Boolean(qtyError)}
                onClick={() => runLine.mutate(lineAction)}
              >
                {lineAction.kind === 'approve' ? 'Approve' : lineAction.kind === 'reject' ? 'Reject' : lineAction.kind === 'short-close' ? 'Short-close' : 'Reopen'}
              </Button>
            </>
          );
        })()}
      >
        {lineAction && (
          <div className="stack" style={{ gap: 'var(--sp-3)' }}>
            {lineError && <Banner tone="danger">{lineError}</Banner>}
            <div style={{ fontSize: 'var(--fs-14)', color: 'var(--text-2)' }}>
              {lineAction.kind === 'approve' && <>Indent quantity {qty(lineAction.line.indent_qty)}; already ordered {qty(lineAction.line.ordered_qty)}. The approved quantity can be ordered.</>}
              {lineAction.kind === 'reject' && <>The line will not be offered for purchase orders. The reason is recorded on the line and in the audit trail.</>}
              {lineAction.kind === 'short-close' && <>Pending PO {qty(lineAction.line.pending_po_qty ?? lineAction.line.pending_qty)} will no longer be offered for purchase orders. What is already ordered stays on its orders.</>}
              {lineAction.kind === 'reopen' && <>The line's remaining approved quantity becomes pending for a purchase order again.</>}
            </div>
            {lineAction.kind === 'approve' && (
              <Field label="Approved quantity" required error={approvedQtyError(lineQty, lineAction.line.indent_qty) ?? undefined}
                     hint="Defaults to the indent quantity; enter less to approve part of the line">
                <Input numeric value={lineQty} onChange={(e) => setLineQty(e.target.value)} autoFocus />
              </Field>
            )}
            <Field
              label={lineAction.kind === 'approve' ? 'Remarks' : lineAction.kind === 'reject' ? 'Rejection reason' : lineAction.kind === 'short-close' ? 'Short-close reason' : 'Reopen reason'}
              required={lineAction.kind !== 'approve'}
              hint="Recorded in the audit trail"
            >
              <Textarea rows={3} value={lineReason} onChange={(e) => setLineReason(e.target.value)} maxLength={1000} />
            </Field>
          </div>
        )}
      </Modal>

      <DocumentSoftCopyModal kind="indent" id={Number(id)} docNo={data.indent_no} open={previewOpen} onClose={() => setPreviewOpen(false)} />
      <ItemHistoryModal itemId={historyItemId} context="indent" onClose={() => setHistoryItemId(null)} />

      {/* A URS for a line that has none, saved at once (POST /urs). It takes the line's machine. */}
      <UrsDialog
        key={ursFor?.indent_line_id ?? 'closed'}
        open={ursFor != null}
        onClose={() => { if (!fillUrs.isPending) { setUrsFor(null); setUrsError(null); } }}
        value={ursFor ? { ...emptyUrs(), machineId: ursFor.machine_id != null ? Number(ursFor.machine_id) : null } : null}
        labels={ursFor ? { ...emptyUrsLabels(), machineNo: ursFor.machine_no ?? null } : null}
        machineLocked={ursFor?.machine_id != null ? 'The machine of this indent line. To change it, edit the indent.' : null}
        itemLabel={ursFor ? `${data.indent_no}, line ${ursFor.line_no}: ${ursFor.item_code} · ${ursFor.item_description}` : undefined}
        saving={fillUrs.isPending}
        error={ursError?.message ?? null}
        fieldErrors={ursError instanceof ApiError ? ursError.fieldErrors : null}
        onSave={(input) => { if (ursFor) fillUrs.mutate({ line: ursFor, input }); }}
      />
    </>
  );
}
