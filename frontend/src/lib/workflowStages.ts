/**
 * The purchase and material-issue workflows as an ordered list of stages, for the tracker on
 * the indent, PO, GRN and requisition screens (components/WorkflowTracker.tsx).
 *
 *   Purchase:        Purchase Indent → HOD Approval → Pending for PO → Purchase Order →
 *                    Goods Receipt (GRN) → Quality Control → Stock Inward
 *   Material issue:  Requisition → HOD Approval → Store Issue → Stock Updated → Completed
 *
 * Each builder reads only what its screen already loads (GET /indents/:id,
 * /purchase-orders/:id, /grn/:id, /requisitions/:id). The indent and PO payloads do not carry
 * the QC status of their receipts, so those two screens pass the posted GRNs of their purchase
 * orders (one GRN-list request, lib/useWorkflowReceipts.ts, sent only once something has been
 * received); until it is known the two stages say so instead of guessing.
 *
 * A stage's state is decided from what waits at it now:
 *   current  an action is due here. More than one stage can be current on a document that is
 *            part-way: lines still with the HOD while the approved ones wait for a PO;
 *   done     it has been passed and nothing waits at it (a detail says "so far" when more of
 *            the document is still on its way to it);
 *   pending  nothing has reached it yet;
 *   stopped  the flow ended here: rejected, cancelled, closed short, failed QC;
 *   skipped  it does not apply (a Direct PO has no indent; no item needs QC), and so does
 *            every stage after a stop.
 * Display only: what a user may do is decided by the screens and the server, never here.
 */
import { formatDate, statusLabel } from './format';

export type StageState = 'done' | 'current' | 'pending' | 'skipped' | 'stopped';

export interface WorkflowStage {
  key: string;
  label: string;
  state: StageState;
  /** Who acts at this stage, or who acted: a person, a department or a team. */
  owner?: string;
  /** What happened, or what is awaited, in plain words. */
  detail?: string;
  /** A more exact word for the state than the tracker's default ('Rejected', 'Not needed'). */
  stateLabel?: string;
  /** The route of another document this stage opens. */
  to?: string;
  /** That document's name, for the link's accessible name and tooltip ('PO P/00123'). */
  toLabel?: string;
}

export const STAGE_LABEL = {
  indent: 'Purchase Indent',
  hod: 'HOD Approval',
  'pending-po': 'Pending for PO',
  po: 'Purchase Order',
  grn: 'Goods Receipt (GRN)',
  qc: 'Quality Control',
  stock: 'Stock Inward',
  requisition: 'Requisition',
  'store-issue': 'Store Issue',
  'stock-updated': 'Stock Updated',
  completed: 'Completed',
} as const;
export type StageKey = keyof typeof STAGE_LABEL;

/** A posted GRN of the screen's purchase orders, as the GRN list returns it (GET /grn). */
export interface ReceiptQc {
  id: number;
  grn_no: string;
  grn_date?: string | null;
  status: string;
  /** NOT_APPLICABLE, or the least advanced status of its inspections (backend domain/qc.ts). */
  qc_status?: string | null;
}

/**
 * What the indent and PO screens know of their receipts' QC: the posted GRNs; null while they
 * are being fetched; undefined when they cannot be (no right to view GRNs, the request failed).
 */
export type Receipts = readonly ReceiptQc[] | null | undefined;

/* ── Helpers ─────────────────────────────────────────────────────────────── */

type StageExtra = Partial<Record<'owner' | 'detail' | 'stateLabel' | 'to' | 'toLabel', string | null>>;

/** One stage; empty extras are left out, so the tracker never shows a blank line. */
function st(key: StageKey, state: StageState, extra: StageExtra = {}): WorkflowStage {
  const stage: WorkflowStage = { key, label: STAGE_LABEL[key], state };
  for (const [name, value] of Object.entries(extra) as [keyof StageExtra, string | null | undefined][]) {
    if (value != null && String(value).trim() !== '') stage[name] = value;
  }
  return stage;
}

/** A stage after a stop no longer applies: it is skipped, without its waiting words. */
function finish(stages: WorkflowStage[]): WorkflowStage[] {
  const stop = stages.findIndex((s) => s.state === 'stopped');
  if (stop < 0) return stages;
  return stages.map((s, i) => (i > stop && (s.state === 'pending' || s.state === 'current')
    ? { key: s.key, label: s.label, state: 'skipped' as const }
    : s));
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
/** "1 line", "3 lines". */
const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;
/** "2 of 5 lines". */
const ofLines = (k: number, n: number): string => `${k} of ${many(n, 'line')}`;
/** "A", "A, B", "A, B and 3 more". */
function listOf(items: readonly string[], max = 2): string {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`;
}
/** The distinct non-blank values of comma-joined texts ("Z/1, Z/2" from a string_agg). */
function distinct(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.flatMap((v) => (v ?? '').split(',')).map((v) => v.trim()).filter(Boolean))];
}

const OPEN_QC: readonly string[] = ['PENDING_QC', 'QC_IN_PROGRESS', 'ON_HOLD'];
const PASSED_QC: readonly string[] = ['QC_PASSED', 'ACCEPTED_WITH_DEVIATION'];
const isQcOpen = (status: string | null | undefined): boolean => OPEN_QC.includes(status ?? '');
const QC_WAITING: Record<string, string> = {
  PENDING_QC: 'waiting for QC',
  QC_IN_PROGRESS: 'under QC testing',
  ON_HOLD: 'on QC hold',
};

/** Purchase order statuses under which something may have been received. */
const RECEIVED_PO: readonly string[] = ['PARTIALLY_RECEIVED', 'COMPLETED', 'SHORT_CLOSED'];

const grnLink = (g: { id: number; grn_no: string }): StageExtra => ({ to: `/grn/${g.id}`, toLabel: `GRN ${g.grn_no}` });
const poLink = (id: number | string, no: string): StageExtra => ({ to: `/purchase-orders/${id}`, toLabel: `PO ${no}` });

/** Newest first: by date, then by id. */
function latestFirst<T extends { id: number; grn_date?: string | null }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => String(b.grn_date ?? '').localeCompare(String(a.grn_date ?? '')) || num(b.id) - num(a.id));
}

/**
 * The status a cancelled document was cancelled from: its history's last move to CANCELLED,
 * else what its dates say. An issued requisition counts as approved (it was).
 */
function cancelledFrom(
  history: readonly { from_status?: string | null; to_status?: string | null }[] | undefined,
  fallback: { approved: boolean; submitted: boolean },
): string {
  const entry = [...(history ?? [])].reverse().find((a) => a.to_status === 'CANCELLED' && a.from_status);
  const from = entry?.from_status ?? (fallback.approved ? 'APPROVED' : fallback.submitted ? 'PENDING_APPROVAL' : 'DRAFT');
  return ['PARTIALLY_ISSUED', 'FULLY_ISSUED', 'CLOSED'].includes(from) ? 'APPROVED' : from;
}

/**
 * Quality Control and Stock Inward from the posted GRNs of the screen's purchase orders.
 * `received`: the screen's own data says something has been received; `soFar`: more is still
 * expected, so a done stage says "so far".
 */
function receiptQcStages(receipts: Receipts, received: boolean, soFar: boolean): [WorkflowStage, WorkflowStage] {
  if (!received) {
    return [st('qc', 'pending', { owner: 'Quality Control' }), st('stock', 'pending', { owner: 'Store' })];
  }
  if (receipts === null) {
    return [st('qc', 'pending', { stateLabel: 'Checking…' }), st('stock', 'pending', { stateLabel: 'Checking…' })];
  }
  if (receipts === undefined) {
    const unknown: StageExtra = { stateLabel: 'Not shown here', detail: 'Shown on each GRN' };
    return [st('qc', 'pending', unknown), st('stock', 'pending', unknown)];
  }
  const posted = latestFirst(receipts.filter((r) => r.status === 'POSTED'));
  if (posted.length === 0) {
    return [st('qc', 'pending', { owner: 'Quality Control' }), st('stock', 'pending', { owner: 'Store' })];
  }
  const open = posted.filter((r) => isQcOpen(r.qc_status));
  const passed = posted.filter((r) => PASSED_QC.includes(r.qc_status ?? ''));
  // A GRN reads QC_FAILED once any of its lines failed and none still waits: its other lines may
  // have passed, so a failed GRN is never taken to mean that nothing went into stock.
  const failed = posted.filter((r) => r.qc_status === 'QC_FAILED');
  // Received without inspection (in stock when posted) or passed (released by QC).
  const inStock = posted.length - open.length - failed.length;

  let qc: WorkflowStage;
  if (open.length > 0) {
    qc = st('qc', 'current', {
      owner: 'Quality Control',
      detail: open.length === 1
        ? `${open[0]!.grn_no} ${QC_WAITING[open[0]!.qc_status ?? ''] ?? 'waiting for QC'}`
        : `${many(open.length, 'GRN')} waiting for QC`,
      ...grnLink(open[0]!),
    });
  } else if (passed.length + failed.length === 0) {
    qc = st('qc', 'skipped', { stateLabel: 'Not needed', detail: 'No item received needs QC' });
  } else {
    const decided = latestFirst([...passed, ...failed]);
    qc = st('qc', 'done', {
      owner: 'Quality Control',
      detail: failed.length > 0
        ? `${many(failed.length, 'GRN')} with rejected material${passed.length > 0 ? `, ${passed.length} passed` : ''}`
        : soFar ? 'Passed so far' : 'Passed',
      ...grnLink(failed[0] ?? decided[0]!),
    });
  }

  let stock: WorkflowStage;
  if (open.length > 0) {
    stock = st('stock', 'pending', {
      owner: 'Store',
      detail: inStock > 0 ? `${many(inStock, 'GRN')} in stock, ${open.length} after QC` : 'After QC passes the material',
    });
  } else {
    stock = st('stock', 'done', {
      owner: 'Store',
      detail: failed.length > 0 ? `What QC accepted is in stock${soFar ? ' so far' : ''}`
        : soFar ? `${many(inStock, 'GRN')} in stock so far`
        : posted.length === 1 ? 'Received into stock' : `${many(inStock, 'GRN')} in stock`,
    });
  }
  return [qc, stock];
}

/* ── Purchase Indent (GET /indents/:id) ──────────────────────────────────── */

export interface IndentFlowInput {
  id: number;
  status: string;
  indent_date?: string | null;
  department_name?: string | null;
  requested_by_name?: string | null;
  requester_display?: string | null;
  requester_name?: string | null;
  approved_by_name?: string | null;
  approved_at?: string | null;
  rejected_by_name?: string | null;
  rejected_at?: string | null;
  submitted_at?: string | null;
  line_count?: number | null;
  total_ordered_qty?: string | number | null;
  eligible_line_count?: number | null;
  pending_hod_line_count?: number | null;
  approved_line_count?: number | null;
  rejected_line_count?: number | null;
  /** Sent with the header balances (v_indent_header_balance), not declared on the screen. */
  closed_line_count?: number | null;
  lines?: readonly { approval_state?: string | null; is_closed?: boolean | null }[];
  approvals?: readonly { from_status?: string | null; to_status?: string | null }[];
  linkedPurchaseOrders?: readonly { po_id: number; po_no: string; status: string; supplier_name?: string | null }[];
}

/** The indent's purchase orders that may have received something: only these are asked about (GET /grn). */
export function indentReceiptPoIds(indent: Pick<IndentFlowInput, 'linkedPurchaseOrders'>): number[] {
  return (indent.linkedPurchaseOrders ?? []).filter((p) => RECEIVED_PO.includes(p.status)).map((p) => Number(p.po_id));
}

export function indentStages(indent: IndentFlowInput, receipts?: Receipts): WorkflowStage[] {
  const status = indent.status;
  const from = status === 'CANCELLED'
    ? cancelledFrom(indent.approvals, { approved: Boolean(indent.approved_at), submitted: Boolean(indent.submitted_at) })
    : null;
  const hodOwner = indent.department_name ? `HOD of ${indent.department_name}` : 'HOD';
  const purchase = 'Purchase team';
  const total = indent.line_count ?? indent.lines?.length ?? 0;
  const pendingHod = indent.pending_hod_line_count
    ?? (indent.lines ?? []).filter((l) => l.approval_state === 'PENDING_HOD' && !l.is_closed).length;
  const decidedLines = (indent.approved_line_count ?? 0) + (indent.rejected_line_count ?? 0);
  const rejectedLines = indent.rejected_line_count ?? 0;
  const eligible = indent.eligible_line_count ?? 0;
  const ordered = num(indent.total_ordered_qty);
  const requester = indent.requester_display ?? indent.requester_name ?? indent.requested_by_name;

  // 1. Purchase Indent
  const raised = st('indent', 'done', { owner: requester, detail: indent.indent_date ? `Raised ${formatDate(indent.indent_date)}` : null });
  const s1 = status === 'DRAFT' ? st('indent', 'current', { owner: requester, detail: 'Draft: not yet submitted for approval' })
    : from === 'DRAFT' ? st('indent', 'stopped', { owner: requester, stateLabel: 'Cancelled', detail: 'Cancelled before it was submitted' })
    : raised;

  // 2. HOD Approval (line by line since migration 067; the header follows its lines)
  let s2: WorkflowStage;
  if (status === 'DRAFT') {
    s2 = st('hod', 'pending', { owner: hodOwner });
  } else if (status === 'PENDING_APPROVAL') {
    s2 = st('hod', 'current', {
      owner: hodOwner,
      detail: decidedLines > 0 && pendingHod > 0 ? `${ofLines(pendingHod, total)} waiting for HOD approval` : 'Waiting for HOD approval',
    });
  } else if (status === 'REJECTED' || from === 'REJECTED') {
    s2 = st('hod', 'stopped', {
      owner: indent.rejected_by_name ?? hodOwner, stateLabel: 'Rejected',
      detail: indent.rejected_at ? `Rejected ${formatDate(indent.rejected_at)}` : 'Rejected',
    });
  } else if (from === 'PENDING_APPROVAL') {
    s2 = st('hod', 'stopped', { owner: hodOwner, stateLabel: 'Cancelled', detail: 'Cancelled before the HOD decided' });
  } else if (from === 'DRAFT') {
    s2 = st('hod', 'skipped');
  } else if (pendingHod > 0) {
    s2 = st('hod', 'current', { owner: hodOwner, detail: `${many(pendingHod, 'line')} still waiting for HOD approval` });
  } else {
    s2 = st('hod', 'done', {
      owner: indent.approved_by_name ?? hodOwner,
      detail: [
        indent.approved_at ? `Approved ${formatDate(indent.approved_at)}` : 'Approved',
        rejectedLines > 0 ? `${many(rejectedLines, 'line')} rejected` : null,
      ].filter(Boolean).join('; '),
    });
  }

  // 3. Pending for PO: HOD-approved quantity not yet on a purchase order (is_eligible_for_po)
  let s3: WorkflowStage;
  if (from === 'APPROVED') {
    s3 = st('pending-po', 'stopped', { owner: purchase, stateLabel: 'Cancelled', detail: 'Cancelled before it was ordered' });
  } else if (eligible > 0) {
    s3 = st('pending-po', 'current', { owner: purchase, detail: `${many(eligible, 'line')} ready for a purchase order` });
  } else if (ordered > 0) {
    const closed = indent.closed_line_count ?? 0;
    s3 = st('pending-po', 'done', {
      owner: purchase,
      detail: closed > 0 ? `Ordered; ${many(closed, 'line')} short-closed` : 'All approved quantity ordered',
    });
  } else if (status === 'CLOSED') {
    s3 = st('pending-po', 'stopped', { owner: purchase, stateLabel: 'Closed', detail: 'Closed without a purchase order' });
  } else {
    s3 = st('pending-po', 'pending', { owner: purchase });
  }

  // 4. Purchase Order: the drill-down list GET /indents/:id returns (newest first)
  const pos = indent.linkedPurchaseOrders ?? [];
  const live = pos.filter((p) => p.status !== 'CANCELLED');
  const drafts = live.filter((p) => p.status === 'DRAFT');
  const issued = live.filter((p) => p.status !== 'DRAFT');
  let s4: WorkflowStage;
  if (drafts.length > 0) {
    s4 = st('po', 'current', {
      owner: purchase,
      detail: drafts.length === 1 ? `${drafts[0]!.po_no} is a draft: waiting to be issued` : `${many(drafts.length, 'draft PO')} waiting to be issued`,
      ...poLink(drafts[0]!.po_id, drafts[0]!.po_no),
    });
  } else if (issued.length > 0) {
    s4 = st('po', 'done', {
      owner: purchase,
      detail: issued.length === 1 ? [issued[0]!.po_no, issued[0]!.supplier_name].filter(Boolean).join(' · ') : `${issued.length} purchase orders`,
      ...poLink(issued[0]!.po_id, issued[0]!.po_no),
    });
  } else {
    s4 = st('po', 'pending', {
      owner: purchase,
      detail: pos.length === 0 ? null : pos.length === 1 ? `${pos[0]!.po_no} was cancelled` : `${pos.length} purchase orders were cancelled`,
    });
  }

  // 5. Goods Receipt, from the status of each purchase order
  const awaiting = issued.filter((p) => p.status === 'OPEN' || p.status === 'PARTIALLY_RECEIVED');
  const someReceived = issued.some((p) => RECEIVED_PO.includes(p.status));
  const posted = Array.isArray(receipts) ? latestFirst(receipts.filter((r) => r.status === 'POSTED')) : [];
  const latestGrn = posted[0] ? grnLink(posted[0]) : {};
  let s5: WorkflowStage;
  if (issued.length === 0) {
    s5 = st('grn', 'pending', { owner: 'Store' });
  } else if (awaiting.length > 0) {
    const suppliers = distinct(awaiting.map((p) => p.supplier_name));
    const finished = issued.length - awaiting.length;
    s5 = st('grn', 'current', {
      owner: 'Store',
      detail: !someReceived ? `Waiting for material from ${suppliers.length === 1 ? suppliers[0] : 'the suppliers'}`
        : finished > 0 ? `${finished} of ${issued.length} purchase orders received`
        : 'Partly received',
      ...latestGrn,
    });
  } else if (issued.every((p) => p.status === 'SHORT_CLOSED') && Array.isArray(receipts) && posted.length === 0) {
    s5 = st('grn', 'stopped', { owner: 'Store', stateLabel: 'Short-closed', detail: 'Closed before any material was received' });
  } else {
    s5 = st('grn', 'done', {
      owner: 'Store',
      detail: issued.some((p) => p.status === 'SHORT_CLOSED') ? 'Received; the rest was short-closed' : 'All ordered material received',
      ...latestGrn,
    });
  }

  // 6, 7. Quality Control and Stock Inward
  const [s6, s7] = receiptQcStages(receipts, someReceived, awaiting.length > 0);
  return finish([s1, s2, s3, s4, s5, s6, s7]);
}

/* ── Purchase Order (GET /purchase-orders/:id) ───────────────────────────── */

export interface PoFlowInput {
  id: number;
  status: string;
  supplier_name?: string | null;
  requester_name?: string | null;
  created_by_name?: string | null;
  issued_by_name?: string | null;
  issued_at?: string | null;
  line_count?: number | null;
  total_received_qty?: string | number | null;
  lines?: readonly { po_qty: string | number; received_qty: string | number; is_closed?: boolean | null }[];
  grns?: readonly { id: number; grn_no: string; grn_date?: string | null; status: string }[];
  sourceIndents?: readonly { indentId: number; indentNo: string }[];
  /** INDENT or DIRECT: the screen's "From Indent" / "Direct PO" badge (sourceModeLabel). */
  source_mode?: string | null;
}

/** The PO itself once a receipt against it is posted: only then is the GRN list asked about it. */
export function poReceiptPoIds(po: Pick<PoFlowInput, 'id' | 'grns'>): number[] {
  return (po.grns ?? []).some((g) => g.status === 'POSTED') ? [Number(po.id)] : [];
}

export function poStages(po: PoFlowInput, receipts?: Receipts): WorkflowStage[] {
  const status = po.status;
  const indents = po.sourceIndents ?? [];
  const purchase = 'Purchase team';

  // 1-3. Indent, HOD approval, Pending for PO: behind this order, or not used (Direct PO). The
  // same rule as the screen's badge: an INDENT order whose indent links are missing (an
  // imported one) still came from an approved indent, it just cannot be opened from here.
  const fromIndent = indents.length > 0 || (po.source_mode ?? '').toUpperCase() === 'INDENT';
  let s1: WorkflowStage; let s2: WorkflowStage; let s3: WorkflowStage;
  if (!fromIndent) {
    s1 = st('indent', 'skipped', { stateLabel: 'Not used', detail: 'Direct PO: made without an indent' });
    s2 = st('hod', 'skipped');
    s3 = st('pending-po', 'skipped');
  } else if (indents.length === 0) {
    s1 = st('indent', 'done', { owner: po.requester_name, detail: 'From an indent (no link on record)' });
    s2 = st('hod', 'done', { owner: 'HOD' });
    s3 = st('pending-po', 'done', { owner: purchase, detail: 'Ordered on this PO' });
  } else {
    const first = indents[0]!;
    s1 = st('indent', 'done', {
      owner: po.requester_name,
      detail: indents.length === 1 ? first.indentNo : `${indents.length} indents: ${listOf(indents.map((i) => i.indentNo))}`,
      to: `/indents/${first.indentId}`, toLabel: `indent ${first.indentNo}`,
    });
    s2 = st('hod', 'done', { owner: 'HOD' });
    s3 = st('pending-po', 'done', { owner: purchase, detail: 'Ordered on this PO' });
  }

  // 4. Purchase Order (this document)
  const s4 = status === 'DRAFT' ? st('po', 'current', { owner: po.created_by_name ?? purchase, detail: 'Draft: waiting to be issued to the supplier' })
    : status === 'CANCELLED' ? st('po', 'stopped', { owner: po.created_by_name, stateLabel: 'Cancelled', detail: po.issued_at ? 'Cancelled after it was issued' : 'Cancelled before it was issued' })
    : st('po', 'done', {
      owner: po.issued_by_name ?? po.created_by_name ?? purchase,
      detail: po.issued_at ? `Issued ${formatDate(po.issued_at)}` : 'Issued to the supplier',
    });

  // 5. Goods Receipt: this order's lines and its GRNs (any status, newest first)
  const grns = latestFirst(po.grns ?? []);
  const draftGrn = grns.find((g) => g.status === 'DRAFT');
  const postedGrns = grns.filter((g) => g.status === 'POSTED');
  const lines = po.lines ?? [];
  const total = po.line_count ?? lines.length;
  const fullLines = lines.filter((l) => num(l.po_qty) > 0 && num(l.received_qty) >= num(l.po_qty)).length;
  const closedLines = lines.filter((l) => l.is_closed && num(l.received_qty) < num(l.po_qty)).length;
  const received = `${ofLines(fullLines, total)} received${closedLines > 0 ? `, ${closedLines} closed` : ''}`;
  const latest = postedGrns[0] ? grnLink(postedGrns[0]) : {};
  let s5: WorkflowStage;
  if (status === 'OPEN' || status === 'PARTIALLY_RECEIVED') {
    s5 = st('grn', 'current', {
      owner: 'Store',
      detail: draftGrn ? `${draftGrn.grn_no} saved as a draft: waiting to be posted`
        : status === 'OPEN' ? `Waiting for material from ${po.supplier_name || 'the supplier'}`
        : fullLines > 0 ? received : 'Part of the material received',
      ...(draftGrn ? grnLink(draftGrn) : latest),
    });
  } else if (status === 'COMPLETED') {
    s5 = st('grn', 'done', { owner: 'Store', detail: total === 1 ? 'Received in full' : `All ${total} lines received`, ...latest });
  } else if (status === 'SHORT_CLOSED') {
    s5 = num(po.total_received_qty) > 0 || postedGrns.length > 0
      ? st('grn', 'done', { owner: 'Store', stateLabel: 'Short-closed', detail: `${ofLines(fullLines, total)} received; the rest was closed`, ...latest })
      : st('grn', 'stopped', { owner: 'Store', stateLabel: 'Short-closed', detail: 'Closed before any material was received' });
  } else {
    s5 = st('grn', 'pending', { owner: 'Store' });
  }

  // 6, 7. Quality Control and Stock Inward
  const [s6, s7] = receiptQcStages(receipts, postedGrns.length > 0, status === 'OPEN' || status === 'PARTIALLY_RECEIVED');
  return finish([s1, s2, s3, s4, s5, s6, s7]);
}

/* ── GRN (GET /grn/:id) ──────────────────────────────────────────────────── */

export interface GrnFlowInput {
  id: number;
  status: string;
  qc_status?: string | null;
  mode?: string | null;
  poNumbers?: readonly string[];
  /** One entry per purchase order of its lines (sent by GET /grn/:id, not declared on the screen). */
  purchaseOrders?: readonly { id: number; poNo: string }[];
  po_id?: number | null;
  po_no?: string | null;
  po_status?: string | null;
  grn_date?: string | null;
  posted_at?: string | null;
  received_by_name?: string | null;
  posted_by_name?: string | null;
  cancelled_by_name?: string | null;
  requester_name?: string | null;
  lines?: readonly {
    indent_no?: string | null;
    requested_by_name?: string | null;
    qc_inspection_status?: string | null;
    qc_required?: boolean | null;
    accepted_qty?: string | number | null;
    mln_no?: string | null;
  }[];
}

export function grnStages(grn: GrnFlowInput): WorkflowStage[] {
  const status = grn.status;
  const lines = grn.lines ?? [];
  const total = lines.length;
  const orders = grn.purchaseOrders ?? [];
  const poNos = grn.poNumbers?.length ? [...grn.poNumbers] : orders.length ? orders.map((p) => p.poNo) : grn.po_no ? [grn.po_no] : [];
  const direct = grn.mode ? grn.mode === 'DIRECT' : poNos.length === 0 && !grn.po_id;
  const indentNos = distinct(lines.map((l) => l.indent_no));
  const noIndent = direct || indentNos.length === 0;
  const requester = grn.requester_name || distinct(lines.map((l) => l.requested_by_name))[0];

  // 1-3. Indent, HOD approval, Pending for PO. The lines name their indents but carry no id: no link.
  let s1: WorkflowStage; let s2: WorkflowStage; let s3: WorkflowStage;
  if (noIndent) {
    // A PO's lines name no indent for a Direct PO, and also for an imported order whose indent
    // links are missing: this screen cannot tell the two apart, so it does not say which.
    s1 = st('indent', 'skipped', direct
      ? { stateLabel: 'Not used', detail: 'Direct GRN: no indent or purchase order' }
      : { stateLabel: 'Not linked', detail: 'No indent is linked to its PO lines' });
    s2 = st('hod', 'skipped');
    s3 = st('pending-po', 'skipped');
  } else {
    s1 = st('indent', 'done', { owner: requester, detail: indentNos.length === 1 ? indentNos[0] : `${indentNos.length} indents: ${listOf(indentNos)}` });
    s2 = st('hod', 'done', { owner: 'HOD' });
    s3 = st('pending-po', 'done', { owner: 'Purchase team' });
  }

  // 4. Purchase Order
  let s4: WorkflowStage;
  if (direct) {
    s4 = st('po', 'skipped');
  } else {
    const poId = orders.length > 0 ? orders[0]!.id : grn.po_id;
    const poNo = orders.length > 0 ? orders[0]!.poNo : grn.po_no ?? poNos[0] ?? '';
    s4 = st('po', 'done', {
      owner: 'Purchase team',
      detail: poNos.length > 1
        ? `${poNos.length} purchase orders: ${listOf(poNos)}`
        : [poNos[0], grn.po_status ? statusLabel(grn.po_status) : null].filter(Boolean).join(' · '),
      ...(poId != null ? poLink(poId, poNo) : {}),
    });
  }

  // 5. Goods Receipt (this document)
  const s5 = status === 'DRAFT' ? st('grn', 'current', { owner: grn.received_by_name ?? 'Store', detail: 'Draft: waiting to be posted' })
    : status === 'CANCELLED' ? st('grn', 'stopped', { owner: grn.cancelled_by_name, stateLabel: 'Cancelled', detail: 'Receipt cancelled' })
    : st('grn', 'done', {
      owner: grn.posted_by_name ?? grn.received_by_name ?? 'Store',
      detail: grn.posted_at ? `Posted ${formatDate(grn.posted_at)}` : grn.grn_date ? `Received ${formatDate(grn.grn_date)}` : null,
    });

  // 6, 7. Quality Control and Stock Inward, line by line (lib/grnQc.ts lineQc): a line held for
  // inspection is out of stock until QC passes it; a line not inspected went in when posted.
  const qcOf = (l: (typeof lines)[number]): 'none' | 'held' | 'passed' | 'deviation' | 'failed' | 'closed' => {
    const s = l.qc_inspection_status ?? null;
    if (!s) return 'none';
    if (isQcOpen(s)) return 'held';
    if (s === 'QC_PASSED') return 'passed';
    if (s === 'ACCEPTED_WITH_DEVIATION') return 'deviation';
    if (s === 'QC_FAILED') return 'failed';
    return 'closed';
  };
  const kinds = lines.map(qcOf);
  const countOf = (...k: string[]) => kinds.filter((x) => k.includes(x)).length;
  const held = countOf('held');
  const passed = countOf('passed', 'deviation');
  const failed = countOf('failed');
  const inStock = lines.filter((l, i) => kinds[i] === 'none' || ((kinds[i] === 'passed' || kinds[i] === 'deviation') && num(l.accepted_qty) > 0)).length;

  let s6: WorkflowStage; let s7: WorkflowStage;
  if (status === 'DRAFT') {
    const needQc = lines.filter((l) => l.qc_required).length;
    s6 = needQc > 0
      ? st('qc', 'pending', { owner: 'Quality Control', detail: `${ofLines(needQc, total)} need QC after posting` })
      : st('qc', 'skipped', { stateLabel: 'Not needed', detail: 'No item on this GRN needs QC' });
    s7 = st('stock', 'pending', { owner: 'Store', detail: 'When the GRN is posted' });
  } else if (status !== 'POSTED') {
    s6 = st('qc', 'skipped');
    s7 = st('stock', 'skipped');
  } else {
    if (held > 0 || (passed + failed === 0 && isQcOpen(grn.qc_status))) {
      const onHold = lines.filter((l) => l.qc_inspection_status === 'ON_HOLD').length;
      s6 = st('qc', 'current', {
        owner: 'Quality Control',
        detail: held > 0 && held < total ? `${ofLines(held, total)} waiting for QC`
          : onHold > 0 && onHold === held ? 'On QC hold'
          : 'Waiting for QC inspection',
      });
    } else if (passed + failed === 0) {
      s6 = st('qc', 'skipped', { stateLabel: 'Not needed', detail: 'No item on this GRN needs QC' });
    } else if (inStock === 0) {
      s6 = st('qc', 'stopped', {
        owner: 'Quality Control', stateLabel: 'Failed',
        detail: failed === total ? 'QC failed: material rejected' : `${ofLines(failed, total)} failed QC`,
      });
    } else {
      s6 = st('qc', 'done', {
        owner: 'Quality Control',
        detail: failed > 0 ? `${passed} passed, ${failed} failed` : countOf('deviation') > 0 ? 'Passed with deviation' : 'QC passed',
      });
    }
    if (held > 0 || s6.state === 'current') {
      s7 = st('stock', 'pending', {
        owner: 'Store',
        detail: inStock > 0 ? `${ofLines(inStock, total)} in stock, the rest after QC` : 'After QC passes the material',
      });
    } else if (inStock === 0) {
      s7 = st('stock', 'skipped', { stateLabel: 'Nothing accepted' });
    } else {
      s7 = st('stock', 'done', {
        owner: 'Store',
        detail: inStock < total ? `${ofLines(inStock, total)} in stock`
          : lines.some((l) => l.mln_no) ? 'In stock with lot numbers (MLN)' : 'Received into stock',
      });
    }
  }
  return finish([s1, s2, s3, s4, s5, s6, s7]);
}

/* ── Requisition (GET /requisitions/:id) ─────────────────────────────────── */

export interface RequisitionFlowInput {
  status: string;
  /** PENDING, NO_HOD, RETURNED, APPROVED or REJECTED (v_requisition_header_balance). */
  hod_status?: string | null;
  requisition_date?: string | null;
  employee_name?: string | null;
  department_name?: string | null;
  hod_name?: string | null;
  hod_decided_by_name?: string | null;
  hod_decided_at?: string | null;
  submitted_at?: string | null;
  lines?: readonly {
    requested_qty: string | number;
    issued_qty: string | number;
    line_status?: string | null;
    short_closed_at?: string | null;
  }[];
  issues?: readonly { status: string }[];
  approvals?: readonly { from_status?: string | null; to_status?: string | null }[];
}

export function requisitionStages(req: RequisitionFlowInput): WorkflowStage[] {
  const status = req.status;
  const from = status === 'CANCELLED'
    ? cancelledFrom(req.approvals, { approved: req.hod_status === 'APPROVED', submitted: Boolean(req.submitted_at) })
    : null;
  const requester = req.employee_name;
  const hodOwner = req.hod_name ?? (req.department_name ? `HOD of ${req.department_name}` : 'HOD');
  const lines = req.lines ?? [];
  const total = lines.length;
  const issuedLines = lines.filter((l) => (l.line_status
    ? l.line_status === 'FULLY_ISSUED'
    : num(l.requested_qty) > 0 && num(l.issued_qty) >= num(l.requested_qty))).length;
  const shortClosed = lines.filter((l) => Boolean(l.short_closed_at)).length;
  // A reversed slip gave its stock back: it no longer counts.
  const slips = (req.issues ?? []).filter((i) => i.status === 'POSTED').length;

  // 1. Requisition
  const s1 = status === 'DRAFT' ? st('requisition', 'current', { owner: requester, detail: 'Draft: not yet submitted to the HOD' })
    : status === 'RETURNED' ? st('requisition', 'current', { owner: requester, stateLabel: 'Needs attention', detail: 'Returned for correction: edit and resubmit' })
    : from === 'DRAFT' || from === 'RETURNED' ? st('requisition', 'stopped', { owner: requester, stateLabel: 'Cancelled', detail: 'Cancelled before approval' })
    : st('requisition', 'done', { owner: requester, detail: req.requisition_date ? `Raised ${formatDate(req.requisition_date)}` : null });

  // 2. HOD Approval
  let s2: WorkflowStage;
  if (status === 'DRAFT') {
    s2 = st('hod', 'pending', { owner: hodOwner });
  } else if (status === 'RETURNED') {
    s2 = st('hod', 'pending', { owner: hodOwner, detail: `Returned by ${req.hod_decided_by_name ?? 'the HOD'}: waiting for resubmission` });
  } else if (status === 'PENDING_APPROVAL') {
    s2 = st('hod', 'current', {
      owner: hodOwner,
      detail: req.hod_status === 'NO_HOD' ? 'Waiting for approval: the department has no HOD set' : 'Waiting for HOD approval',
    });
  } else if (status === 'REJECTED' || from === 'REJECTED') {
    s2 = st('hod', 'stopped', {
      owner: req.hod_decided_by_name ?? hodOwner, stateLabel: 'Rejected',
      detail: req.hod_decided_at ? `Rejected ${formatDate(req.hod_decided_at)}` : 'Rejected',
    });
  } else if (from === 'PENDING_APPROVAL') {
    s2 = st('hod', 'stopped', { owner: hodOwner, stateLabel: 'Cancelled', detail: 'Cancelled before the HOD decided' });
  } else if (from === 'DRAFT' || from === 'RETURNED') {
    s2 = st('hod', 'skipped');
  } else {
    s2 = st('hod', 'done', {
      owner: req.hod_decided_by_name ?? hodOwner,
      detail: req.hod_decided_at ? `Approved ${formatDate(req.hod_decided_at)}` : 'Approved',
    });
  }

  // 3. Store Issue
  let s3: WorkflowStage;
  if (status === 'APPROVED') {
    s3 = st('store-issue', 'current', { owner: 'Store', detail: 'Waiting for the store to issue material' });
  } else if (status === 'PARTIALLY_ISSUED') {
    s3 = st('store-issue', 'current', { owner: 'Store', detail: issuedLines > 0 ? `${ofLines(issuedLines, total)} issued` : 'Part of the material issued' });
  } else if (status === 'FULLY_ISSUED') {
    s3 = st('store-issue', 'done', { owner: 'Store', detail: total === 1 ? 'Issued in full' : `All ${total} lines issued` });
  } else if (status === 'CLOSED') {
    s3 = st('store-issue', 'done', {
      owner: 'Store', stateLabel: shortClosed > 0 ? 'Short-closed' : null,
      detail: shortClosed > 0 ? `${ofLines(issuedLines, total)} issued; ${many(shortClosed, 'line')} short-closed` : 'Issued',
    });
  } else if (from === 'APPROVED') {
    s3 = st('store-issue', 'stopped', { owner: 'Store', stateLabel: 'Cancelled', detail: 'Cancelled before any issue' });
  } else {
    s3 = st('store-issue', 'pending', { owner: 'Store' });
  }

  // 4. Stock Updated: each posted issue slip takes its material out of stock at once.
  const s4 = slips === 0 ? st('stock-updated', 'pending', { owner: 'Store' })
    : st('stock-updated', 'done', {
      owner: 'Store',
      detail: `${many(slips, 'issue slip')} posted to stock${status === 'PARTIALLY_ISSUED' || status === 'APPROVED' ? ' so far' : ''}`,
    });

  // 5. Completed
  const s5 = status === 'FULLY_ISSUED' ? st('completed', 'done', { detail: 'Everything asked for has been issued' })
    : status === 'CLOSED' ? st('completed', 'done', { stateLabel: 'Closed', detail: 'Closed: the rest is no longer needed' })
    : st('completed', 'pending');

  return finish([s1, s2, s3, s4, s5]);
}
