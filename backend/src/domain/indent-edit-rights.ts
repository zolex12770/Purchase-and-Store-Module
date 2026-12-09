/**
 * Who may edit a saved indent (owner, 2026-12-04, "Indent edit permissions — strict approval control").
 *
 *   Case A  Once an indent is created, ONLY a Super Admin edits it (items, codes, descriptions,
 *           quantities, units, Indent Type, header fields). An approved indent a Super Admin
 *           edits goes back for approval (routes.ts resets the decision), unless a purchase
 *           order already draws on it (Case B).
 *   Case B  A purchase order draws on it: an HOD/Admin first unapproves the PO (back to draft,
 *           POST /purchase-orders/:id/unapprove), then unapproves the indent; only then may an
 *           HOD/Admin edit it, and it is approved again through the normal workflow.
 *
 * "HOD/Admin" is the existing indent approval right (resolveIndentAuthority: the department's HOD,
 * a Purchase HOD, or a Super Admin), not a new rule. The server enforces this on every save
 * (PUT /indents/:id); GET /indents/:id sends the same answer (viewer_edit_block) for the buttons.
 */
import { txQuery, txQueryOne, type Queryable } from '../db/index.js';
import { resolveIndentAuthority, type IndentActor, type IndentAuthority } from './indent-approval.js';

export interface IndentEditState {
  id: number;
  indent_no: string;
  status: string;
  department_id: number | null;
  created_by: number | null;
  /** Set when the indent was closed by hand (an automatic close on completion leaves it null). */
  closed_by?: number | null;
  /** Raised by / requested for: such a user may amend but not approve what the amendment changes. */
  requested_by_user_id?: number | null;
  requester_user_id?: number | null;
}

/**
 * Owner 5-Dec-2026 (Part 2, "allow editing after approval"): an APPROVED indent, or one CLOSED
 * automatically because every line was ordered, may be AMENDED by a user who holds indent.adjust
 * AND the indent's approval authority. The approval stands: only the lines the amendment changes
 * are decided again (by the amender when they may approve, else they go back to the HOD queue).
 */
export interface IndentAmendRight {
  authority: IndentAuthority;
  /** The amender may approve what they change (not the raiser/requester, unless a Super Admin). */
  selfDecides: boolean;
}

/** The purchase orders (not cancelled) drawing on an indent: issued ones, and drafts. */
export async function indentPurchaseOrders(q: Queryable, indentId: number): Promise<{ issued: string[]; draft: string[] }> {
  const rows = await txQuery<{ po_no: string; status: string }>(
    q,
    `SELECT DISTINCT poh.po_no, poh.status
       FROM po_indent_sources pis
       JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
       JOIN purchase_order_headers poh ON poh.id = pol.po_id
      WHERE pis.indent_id = $1 AND poh.status <> 'CANCELLED'
      ORDER BY poh.po_no`,
    [indentId],
  );
  return {
    issued: rows.filter((r) => r.status !== 'DRAFT').map((r) => r.po_no),
    draft: rows.filter((r) => r.status === 'DRAFT').map((r) => r.po_no),
  };
}

export interface IndentEditDecision {
  /** Why the actor may not edit, or null. */
  blocked: string | null;
  /** A Super Admin editing an APPROVED indent with no purchase order on it: the save resets the approval. */
  resetsApproval: boolean;
  /** The save is an amendment of an approved indent (owner 5-Dec-2026); null for an ordinary edit. */
  amend?: IndentAmendRight | null;
}

const FINAL = new Set(['REJECTED', 'CANCELLED', 'CLOSED']);

/** An approved indent, or one closed automatically on completion (closed_by stays empty), may be amended. */
export function isAmendableIndentStatus(status: string, closedBy: number | null | undefined): boolean {
  return status === 'APPROVED' || (status === 'CLOSED' && closedBy == null);
}

export async function indentEditDecision(
  q: Queryable, actor: IndentActor, indent: IndentEditState,
  /** mayAdjust: the actor holds indent.adjust (a Super Admin holds every right). */
  opts: { mayAdjust?: boolean } = {},
): Promise<IndentEditDecision> {
  const no = indent.indent_no;
  const refuse = (blocked: string): IndentEditDecision => ({ blocked, resetsApproval: false, amend: null });
  if (indent.created_by == null) {
    return refuse(`Indent ${no} was imported from the business sheet and cannot be edited here. Its HOD approves or rejects its lines on the Indent Pending for PO screen.`);
  }
  if (opts.mayAdjust && isAmendableIndentStatus(indent.status, indent.closed_by)) {
    const auth = await resolveIndentAuthority(q, actor, indent.department_id);
    if (!auth.authority) {
      return refuse(`Indent ${no} is ${indent.status === 'CLOSED' ? 'closed (fully ordered)' : 'approved'}; only its department's HOD, a Purchase HOD or a Super Admin can amend it. ${auth.blockedReason ?? ''}`.trim());
    }
    const raised = indent.requested_by_user_id === actor.id || indent.requester_user_id === actor.id;
    return { blocked: null, resetsApproval: false, amend: { authority: auth.authority, selfDecides: actor.isSuperAdmin || !raised } };
  }
  if (opts.mayAdjust && indent.status === 'CLOSED') {
    return refuse(`Indent ${no} was closed by hand. Reopen it first (Reopen on the indent), then it can be amended.`);
  }
  if (FINAL.has(indent.status)) {
    return refuse(`Indent ${no} is ${indent.status.toLowerCase()} and can no longer be edited.`);
  }
  const pos = indent.status === 'APPROVED' ? await indentPurchaseOrders(q, indent.id) : { issued: [], draft: [] };
  const onPo = [...pos.issued, ...pos.draft];
  const sequence = pos.issued.length > 0
    ? `First an HOD/Admin unapproves purchase order${pos.issued.length > 1 ? 's' : ''} ${pos.issued.join(', ')}, then unapproves this indent; then it can be edited.`
    : 'An HOD/Admin unapproves it first; then it can be edited.';

  if (actor.isSuperAdmin) {
    if (indent.status !== 'APPROVED') return { blocked: null, resetsApproval: false };
    if (onPo.length === 0) return { blocked: null, resetsApproval: true };
    return refuse(`Indent ${no} is approved and purchase order${onPo.length > 1 ? 's' : ''} ${onPo.join(', ')} already draw${onPo.length > 1 ? '' : 's'} on it. ${sequence}`);
  }

  if (indent.status === 'APPROVED') {
    return refuse(`Indent ${no} is approved. ${sequence}`);
  }
  // Case B: an HOD/Admin edits only an indent whose approval (or rejection) was reversed back to draft.
  const last = indent.status === 'DRAFT'
    ? await txQueryOne<{ action: string }>(
      q, 'SELECT action FROM indent_approvals WHERE indent_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1', [indent.id],
    )
    : null;
  const reversed = last?.action === 'UNAPPROVE' || last?.action === 'REOPEN';
  if (!reversed) {
    return refuse(`Once an indent is created, only a Super Admin can edit it. An HOD/Admin can edit indent ${no} only after unapproving it.`);
  }
  const authority = await resolveIndentAuthority(q, actor, indent.department_id);
  if (!authority.authority) {
    return refuse(`Indent ${no} was unapproved for correction; only its HOD, a Purchase HOD or a Super Admin can edit it. ${authority.blockedReason ?? ''}`.trim());
  }
  return { blocked: null, resetsApproval: false };
}
