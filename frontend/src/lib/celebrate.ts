/**
 * Success celebrations (p9, owner 4-Dec-2026): which writes earn the congratulations popup
 * (components/Celebration.tsx), and the small bus that shows one.
 *
 * Only the server's word counts. lib/api.ts tells its write-success observers of a write (any
 * method but GET) answered 2xx whose JSON was read; celebrationFor decides from what was sent
 * (method, path, body) and what came back (data). Nothing outside RULES celebrates: no draft
 * indent or requisition (only their submission), no edit, rejection, cancel, delete, reopen,
 * short-close, line-level change, label print or setting. A NEW purchase order or GRN saved as a
 * draft is the owner's "Create PO" / "Create GRN" and does celebrate. Nor does an answer that
 * reports something left undone (isPartial).
 */
import type { WriteSuccessEvent } from './api';

export interface Celebration {
  /** What happened, e.g. "Indent submitted for approval". */
  title: string;
  /** Which document, when the answer names it, e.g. "ZI/SS/1130". */
  message?: string;
}

type Data = Record<string, unknown>;
const isData = (v: unknown): v is Data => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The first non-blank text among `keys`: documents answer in snake_case, transitions in camelCase. */
function textOf(v: unknown, ...keys: string[]): string | undefined {
  if (!isData(v)) return undefined;
  for (const key of keys) {
    const s = v[key];
    if (typeof s === 'string' && s.trim() !== '') return s.trim();
  }
  return undefined;
}

const sent = (body: unknown, flag: string): boolean => isData(body) && body[flag] === true;
const answered = (data: unknown, status: string): boolean => textOf(data, 'status') === status;
const shown = (title: string, message?: string): Celebration => (message ? { title, message } : { title });

/**
 * An answer that reports work left undone: a non-empty list of what failed, was skipped or was
 * refused, a failure count above 0, or `partial: true`. Such a write never celebrates.
 */
export function isPartial(data: unknown): boolean {
  if (!isData(data)) return false;
  if (data.partial === true) return true;
  for (const key of ['failed', 'failures', 'errors', 'skipped', 'refused']) {
    const v = data[key];
    if (Array.isArray(v) && v.length > 0) return true;
  }
  for (const key of ['failed', 'failedCount']) {
    const v = data[key];
    if (v === true || ((typeof v === 'number' || typeof v === 'string') && Number(v) > 0)) return true;
  }
  return false;
}

interface Rule {
  method: 'POST' | 'PUT';
  /** The whole path after /api/v1, its query string removed. An id is a positive integer (backend idParam). */
  path: RegExp;
  /** The celebration this answer earns, or null (a draft save, an interim QC decision, nothing approved). */
  earn: (body: unknown, data: unknown) => Celebration | null;
}

const indentSubmitted = (data: unknown) => shown('Indent submitted for approval', textOf(data, 'indent_no', 'indentNo'));
const requisitionSubmitted = (data: unknown) =>
  shown('Requisition submitted for approval', textOf(data, 'requisition_no', 'requisitionNo'));
const poIssued = (data: unknown) => shown('Purchase order issued', textOf(data, 'po_no', 'poNo'));
const poCreated = (data: unknown) => shown('Purchase order created', textOf(data, 'po_no', 'poNo'));
const grnPosted = (data: unknown) => shown('Goods receipt posted', textOf(data, 'grn_no', 'grnNo'));
const grnCreated = (data: unknown) => shown('Goods receipt created', textOf(data, 'grn_no', 'grnNo'));

/** A save that submits (submit: true) and was answered PENDING_APPROVAL; a draft save sends submit: false. */
const submitted = (then: (data: unknown) => Celebration) => (body: unknown, data: unknown) =>
  (sent(body, 'submit') && answered(data, 'PENDING_APPROVAL') ? then(data) : null);

/** Final QC decisions that accept the material. QC Failed rejects it; On Hold and In Progress are not done. */
const QC_ACCEPTED = new Set(['QC_PASSED', 'ACCEPTED_WITH_DEVIATION']);

const RULES: readonly Rule[] = [
  /* Indent. The form saves a draft (submit: false; also "Save changes" on a pending indent) or
     submits (submit: true); both answer the indent document. Transitions answer
     { indentNo, from, to, message }. Line approval answers { approved: <lines>, message }. */
  { method: 'POST', path: /^\/indents$/, earn: submitted(indentSubmitted) },
  { method: 'PUT', path: /^\/indents\/\d+$/, earn: submitted(indentSubmitted) },
  { method: 'POST', path: /^\/indents\/\d+\/submit$/, earn: (_b, d) => indentSubmitted(d) },
  { method: 'POST', path: /^\/indents\/\d+\/approve$/, earn: (_b, d) => shown('Indent approved', textOf(d, 'indentNo', 'indent_no')) },
  {
    method: 'POST',
    path: /^\/indents\/lines\/approve$/,
    earn: (_b, d) => {
      const n = isData(d) ? Number(d.approved) : 0;
      return n > 0 ? shown('Indent lines approved', `${n} line${n === 1 ? '' : 's'} ready to order`) : null;
    },
  },

  /* Purchase order. A NEW order saved as a draft (issue not sent, answered DRAFT) is the owner's
     "Create PO"; saving an existing draft again (PUT) is an edit and does not celebrate. "Issue"
     sends issue: true and answers the header, OPEN: an issue the server answered otherwise did not
     happen and does not celebrate. The form offers Issue only on a draft, and the server never
     re-issues an issued order, so a PUT counts only when answered OPEN.
     /:id/issue answers { message } alone: no number to show. */
  {
    method: 'POST',
    path: /^\/purchase-orders$/,
    earn: (b, d) => (sent(b, 'issue') ? (answered(d, 'OPEN') ? poIssued(d) : null) : (answered(d, 'DRAFT') ? poCreated(d) : null)),
  },
  { method: 'PUT', path: /^\/purchase-orders\/\d+$/, earn: (b, d) => (sent(b, 'issue') && answered(d, 'OPEN') ? poIssued(d) : null) },
  { method: 'POST', path: /^\/purchase-orders\/\d+\/issue$/, earn: (_b, d) => poIssued(d) },

  /* GRN. A NEW receipt saved as a draft (post not sent, answered DRAFT) is the owner's "Create
     GRN". "Post GRN" sends post: true and answers the header, POSTED; answered otherwise, the
     posting did not happen and nothing celebrates. PUT /grn/:id never celebrates: "Save changes"
     on an already posted GRN sends post: true too, and both answer the same POSTED header, so a
     first posting cannot be told from an edit. /:id/post answers { grnNo, ..., message }. */
  {
    method: 'POST',
    path: /^\/grn$/,
    earn: (b, d) => (sent(b, 'post') ? (answered(d, 'POSTED') ? grnPosted(d) : null) : (answered(d, 'DRAFT') ? grnCreated(d) : null)),
  },
  { method: 'POST', path: /^\/grn\/\d+\/post$/, earn: (_b, d) => grnPosted(d) },

  /* QC decision: answers { status, itemCode, stockMoved, ... }. */
  {
    method: 'POST',
    path: /^\/qc\/inspections\/\d+\/decide$/,
    earn: (_b, d) => (QC_ACCEPTED.has(textOf(d, 'status') ?? '') ? shown('Quality check completed', textOf(d, 'itemCode', 'item_code')) : null),
  },

  /* Requisition. As the indent: submit: true (a draft, or a returned one resubmitted) answered
     PENDING_APPROVAL. Transitions answer { requisitionNo, from, to }; the store issue
     { requisitionNo, issueSlipNo, status, issueId }. */
  { method: 'POST', path: /^\/requisitions$/, earn: submitted(requisitionSubmitted) },
  { method: 'PUT', path: /^\/requisitions\/\d+$/, earn: submitted(requisitionSubmitted) },
  { method: 'POST', path: /^\/requisitions\/\d+\/submit$/, earn: (_b, d) => requisitionSubmitted(d) },
  {
    method: 'POST',
    path: /^\/requisitions\/\d+\/approve$/,
    earn: (_b, d) => shown('Requisition approved', textOf(d, 'requisitionNo', 'requisition_no')),
  },
  { method: 'POST', path: /^\/requisitions\/\d+\/issue$/, earn: (_b, d) => shown('Material issued', textOf(d, 'issueSlipNo', 'issue_slip_no')) },

  /* Inventory. A direct issue answers { id, issueNo, ... } (its cancel is /:id/cancel, not here).
     Auto-indent approval answers { id, itemCode, status }; the convert { indentId, indentNo, itemCode }. */
  { method: 'POST', path: /^\/inventory\/direct-issues$/, earn: (_b, d) => shown('Material issued', textOf(d, 'issueNo', 'issue_no')) },
  {
    method: 'POST',
    path: /^\/inventory\/auto-indents\/\d+\/approve$/,
    earn: (_b, d) => shown('Auto-indent approved', textOf(d, 'itemCode', 'item_code')),
  },
  {
    method: 'POST',
    path: /^\/inventory\/auto-indents\/\d+\/convert$/,
    earn: (_b, d) => shown('Indent created from auto-indent', textOf(d, 'indentNo', 'indent_no')),
  },
];

/** The celebration an accepted write earns, or null: see RULES. */
export function celebrationFor(e: WriteSuccessEvent): Celebration | null {
  const method = e.method.toUpperCase();
  if (method !== 'POST' && method !== 'PUT') return null;
  const path = e.path.split(/[?#]/, 1)[0]!.replace(/\/+$/, '');
  const rule = RULES.find((r) => r.method === method && r.path.test(path));
  if (!rule || isPartial(e.data)) return null;
  return rule.earn(e.body, e.data);
}

/* ── The bus ─────────────────────────────────────────────────────────────────── */

/** The same celebration again this soon is one (a repeated answer, a second observer). */
export const CELEBRATION_REPEAT_MS = 1500;

type CelebrationListener = (c: Celebration) => void;
const listeners = new Set<CelebrationListener>();
let last: { key: string; at: number } | null = null;

/** Shows `c` (components/Celebration.tsx replaces any one on screen); the same one again within CELEBRATION_REPEAT_MS is ignored. */
export function celebrate(c: Celebration): void {
  const key = `${c.title}\n${c.message ?? ''}`;
  const now = Date.now();
  if (last && last.key === key && now >= last.at && now - last.at < CELEBRATION_REPEAT_MS) return;
  last = { key, at: now };
  for (const fn of [...listeners]) {
    try { fn(c); } catch { /* one listener's failure never stops the others */ }
  }
}

/** Listens for celebrations; returns the unsubscribe. */
export function subscribeCelebrations(fn: CelebrationListener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
