/**
 * Document Management (p2-docs): find a document by its number and record its
 * prints. The documents themselves are served by their own modules' existing
 * endpoints (/indents/:id/print-view, /purchase-orders/:id/pdf, ...), which call
 * the send helpers below, so the Documents page and the detail pages show the
 * one same document under the one same rights:
 *
 *   preview (print-view)       <module>.view
 *   PDF, Excel, record a print <module>.view + <module>.print
 *
 * A URS (migration 148) is part of the document it belongs to: an indent URS takes the indent rights,
 * a Direct-PO URS the purchase-order rights (documentRights below).
 *
 *   GET  /documents/search?kind=indent&q=IND-12   up to 20 documents whose number contains q
 *   GET  /documents/:kind/:id/prints              the print register entry (count, first/last print)
 *   POST /documents/:kind/:id/prints              records one more copy { channel: PRINT | PDF }
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction } from '../../db/index.js';
import { asyncHandler, attachmentDisposition, idParam, sendOk } from '../../core/http.js';
import { NotFoundError, ValidationError } from '../../core/errors.js';
import { assertPermission, hasPermission } from '../../auth/middleware.js';
import { audit, auditIn, actorFrom } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import { sendPrintDocument } from '../../core/html.js';
import { DOC_KINDS, DOC_KIND_LIST, isDocKind, type DocKind } from './model.js';
import { loadDocumentModel } from './loaders.js';
import { renderDocumentHtml, renderDocumentPdf, renderDocumentXlsx } from './render.js';
import { getPrintStatus, recordPrint } from './prints.js';

/* ── The documents, as their modules' endpoints send them ─────────────────── */

export async function sendDocumentHtml(res: Response, kind: DocKind, id: number): Promise<void> {
  const model = await loadDocumentModel(kind, id);
  res.setHeader('X-Document-Print-Count', String(model.print.printCount));
  sendPrintDocument(res, renderDocumentHtml(model));
}

export async function sendDocumentPdf(req: Request, res: Response, kind: DocKind, id: number): Promise<void> {
  const model = await loadDocumentModel(kind, id);
  const pdf = await renderDocumentPdf(model);
  // Observational: the copy itself is counted by POST /documents/:kind/:id/prints once it has arrived.
  await audit({
    actor: actorFrom(req), action: 'EXPORT', entity: DOC_KINDS[kind].entity, entityId: id, entityLabel: model.docNo,
    after: { format: 'pdf', priorPrints: model.print.printCount }, message: `${DOC_KINDS[kind].label} PDF downloaded`,
  });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', attachmentDisposition(model.docNo, 'pdf'));
  res.send(pdf);
}

export async function sendDocumentXlsx(req: Request, res: Response, kind: DocKind, id: number): Promise<void> {
  const model = await loadDocumentModel(kind, id);
  const xlsx = await renderDocumentXlsx(model);
  await audit({
    actor: actorFrom(req), action: 'EXPORT', entity: DOC_KINDS[kind].entity, entityId: id, entityLabel: model.docNo,
    after: { format: 'xlsx', lines: model.lines.rows.length }, message: `${DOC_KINDS[kind].label} Excel copy downloaded`,
  });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', attachmentDisposition(model.docNo, 'xlsx'));
  res.send(xlsx);
}

/* ── Where each kind's number lives ───────────────────────────────────────── */

interface KindSql { table: string; no: string; date: string; status: string; party: string; joins: string }

const KIND_SQL: Record<DocKind, KindSql> = {
  indent: {
    table: 'purchase_indent_headers', no: 'h.indent_no', date: 'h.indent_date', status: 'h.status',
    party: 'd.name', joins: 'LEFT JOIN lookups d ON d.id = h.department_id',
  },
  po: {
    table: 'purchase_order_headers', no: 'h.po_no', date: 'h.po_date', status: 'h.status',
    party: 'sp.supplier_name', joins: 'LEFT JOIN suppliers sp ON sp.id = h.supplier_id',
  },
  grn: {
    table: 'grn_headers', no: 'h.grn_no', date: 'h.grn_date', status: 'h.status',
    party: 'sp.supplier_name', joins: 'LEFT JOIN suppliers sp ON sp.id = h.supplier_id',
  },
  requisition: {
    table: 'requisition_headers', no: 'h.requisition_no', date: 'h.requisition_date', status: 'h.status',
    party: "concat_ws(' · ', NULLIF(h.department_name, ''), NULLIF(h.employee_name, ''))", joins: '',
  },
  'issue-slip': {
    table: 'requisition_issues', no: 'h.issue_slip_no', date: 'h.issue_date', status: 'h.status',
    party: "concat_ws(' · ', r.requisition_no, NULLIF(r.department_name, ''))", joins: 'JOIN requisition_headers r ON r.id = h.requisition_id',
  },
  // A URS has no status of its own: it shows the status of the indent or Direct PO it belongs to.
  urs: {
    table: 'urs_forms', no: 'h.urs_no', date: 'h.created_at', status: 'COALESCE(ui.status, up.status)',
    party: "h.item_code || ' ' || h.item_description",
    joins: 'LEFT JOIN purchase_indent_headers ui ON ui.id = h.indent_id LEFT JOIN purchase_order_headers up ON up.id = h.po_id',
  },
};

/* ── Rights ───────────────────────────────────────────────────────────────── */

/**
 * The view and print rights of one document. A URS is part of the document it belongs to (spec "URS
 * rights"): an indent URS needs indent.view / indent.print (DOC_KINDS.urs), a Direct-PO URS needs
 * po.view / po.print. Every other kind has the rights DOC_KINDS gives it (no database read).
 */
async function documentRights(kind: DocKind, id: number): Promise<{ view: string; print: string }> {
  if (kind === 'urs') {
    const row = await queryOne<{ po_id: string | null }>('SELECT po_id FROM urs_forms WHERE id = $1', [id]);
    if (row && row.po_id != null) return { view: DOC_KINDS.po.view, print: DOC_KINDS.po.print };
  }
  return DOC_KINDS[kind];
}

/**
 * The documents of a kind the user may find, as an extra condition on the search. URS are listed
 * under the rights of their documents: indent URS with indent.view, Direct-PO URS with po.view.
 */
function searchScope(req: Request, kind: DocKind): string {
  if (kind !== 'urs') {
    assertPermission(req, DOC_KINDS[kind].view);
    return '';
  }
  const indents = hasPermission(req, DOC_KINDS.urs.view);
  const orders = hasPermission(req, DOC_KINDS.po.view);
  if (!indents && !orders) assertPermission(req, DOC_KINDS.urs.view); // refused with the usual message
  return indents && orders ? '' : indents ? 'AND h.indent_id IS NOT NULL' : 'AND h.po_id IS NOT NULL';
}

async function documentNumber(kind: DocKind, id: number): Promise<string> {
  const k = KIND_SQL[kind];
  const row = await queryOne<{ no: string }>(`SELECT ${k.no} AS no FROM ${k.table} h WHERE h.id = $1`, [id]);
  if (!row) throw NotFoundError(DOC_KINDS[kind].label);
  return row.no;
}

function kindParam(value: unknown): DocKind {
  if (!isDocKind(value)) {
    throw ValidationError(`Unknown document kind. Use one of: ${DOC_KIND_LIST.join(', ')}.`, [{ field: 'kind', message: 'Unknown document kind.' }]);
  }
  return value;
}

const router = Router();

const searchSchema = z.object({
  kind: z.string(),
  q: z.string().trim().max(60).default(''),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

router.get(
  '/search',
  asyncHandler(async (req, res) => {
    const parsed = searchSchema.safeParse(req.query);
    if (!parsed.success) throw ValidationError('Invalid search.', parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    const kind = kindParam(parsed.data.kind);
    const scope = searchScope(req, kind);
    const k = KIND_SQL[kind];
    const q = parsed.data.q;
    // ILIKE wildcards typed in the box are matched literally.
    const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await query<Record<string, unknown>>(
      `SELECT h.id, ${k.no} AS doc_no, ${k.date} AS doc_date, ${k.status} AS status, ${k.party} AS party,
              COALESCE(p.print_count, 0) AS print_count, p.last_printed_at
         FROM ${k.table} h
         ${k.joins}
         LEFT JOIN document_prints p ON p.doc_type = $2 AND p.doc_id = h.id
        WHERE ($1 = '%%' OR ${k.no} ILIKE $1) ${scope}
        ORDER BY (upper(${k.no}) = upper($3)) DESC, ${k.date} DESC NULLS LAST, h.id DESC
        LIMIT $4`,
      [pattern, DOC_KINDS[kind].code, q, parsed.data.limit],
    );
    sendOk(res, rows.map((r) => ({
      id: Number(r.id), docNo: String(r.doc_no), docDate: r.doc_date, status: r.status, party: r.party,
      printCount: Number(r.print_count), lastPrintedAt: r.last_printed_at ?? null,
    })));
  }),
);

router.get(
  '/:kind/:id/prints',
  asyncHandler(async (req, res) => {
    const kind = kindParam(req.params.kind);
    const id = idParam(req);
    assertPermission(req, (await documentRights(kind, id)).view);
    const docNo = await documentNumber(kind, id);
    sendOk(res, { kind, id, docNo, ...(await getPrintStatus(DOC_KINDS[kind].code, id)) });
  }),
);

const recordSchema = z.object({ channel: z.enum(['PRINT', 'PDF']).default('PRINT') }).strict();

/** The document's view and print rights, checked before the idempotency layer claims the key. */
const requirePrintRights = asyncHandler(async (req, _res, next) => {
  const rights = await documentRights(kindParam(req.params.kind), idParam(req));
  assertPermission(req, rights.view);
  assertPermission(req, rights.print);
  next();
});

router.post(
  '/:kind/:id/prints',
  requirePrintRights,
  idempotent(),
  asyncHandler(async (req, res) => {
    const kind = kindParam(req.params.kind);
    const def = DOC_KINDS[kind];
    const id = idParam(req);
    const parsed = recordSchema.safeParse(req.body ?? {});
    if (!parsed.success) throw ValidationError('Invalid print record.', parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
    const docNo = await documentNumber(kind, id);
    const actor = actorFrom(req);
    const status = await withTransaction(async (tx) => {
      const next = await recordPrint(tx, {
        docType: def.code, docId: id, docNo, userId: actor.userId ?? null, userName: actor.name ?? null, channel: parsed.data.channel,
      });
      await auditIn(tx, {
        actor, action: 'PRINT', entity: def.entity, entityId: id, entityLabel: docNo,
        after: { copy: next.printCount, reprint: next.printCount > 1, channel: parsed.data.channel },
        message: `${def.label} ${docNo} ${next.printCount > 1 ? `reprinted (copy ${next.printCount})` : 'printed'}`,
      });
      return next;
    });
    sendOk(res, { kind, id, docNo, ...status });
  }),
);

export default router;
