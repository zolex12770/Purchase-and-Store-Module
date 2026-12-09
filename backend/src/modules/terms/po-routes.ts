/**
 * A purchase order's Terms & Conditions (migration 078), mounted on the purchase-order router:
 *
 *   GET  /purchase-orders/:id/terms            the terms it carries now (latest revision)
 *   GET  /purchase-orders/:id/terms/revisions  every kept revision, newest first
 *   POST /purchase-orders/:id/terms/amend      an issued, open order's terms as a new revision,
 *                                              with a reason (po_terms.adjust; owner 2026-12-01)
 *
 * A new or draft order's terms are saved with the order itself (POST / PUT /purchase-orders).
 */
import { Router } from 'express';
import { z } from 'zod';
import { getDatabase, withTransaction } from '../../db/index.js';
import { asyncHandler, sendOk, validateBody, idParam } from '../../core/http.js';
import { requirePermission } from '../../auth/middleware.js';
import { auditIn, actorFrom } from '../../core/audit.js';
import { idempotent } from '../../core/idempotency.js';
import {
  poTermsListSchema, loadPoTermsView, loadPoTermRevisions, amendPoTerms, termSummary, type PoTermInput,
} from './po-terms.js';

const router = Router();

router.get(
  '/:id/terms',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => {
    sendOk(res, await loadPoTermsView(await getDatabase(), idParam(req)));
  }),
);

router.get(
  '/:id/terms/revisions',
  requirePermission('po.view'),
  asyncHandler(async (req, res) => {
    sendOk(res, await loadPoTermRevisions(await getDatabase(), idParam(req)));
  }),
);

const amendSchema = z.object({
  terms: poTermsListSchema,
  reason: z.string().trim().max(1000).optional().default(''),
});

router.post(
  '/:id/terms/amend',
  requirePermission('po_terms.adjust'),
  idempotent(),
  validateBody(amendSchema),
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const body = req.body as { terms: PoTermInput[]; reason: string };
    const result = await withTransaction(async (tx) => {
      const r = await amendPoTerms(tx, id, {
        terms: body.terms, reason: body.reason, actor: { userId: req.user!.id, name: req.user!.employeeName },
      });
      await auditIn(tx, {
        actor: actorFrom(req), action: 'UPDATE', entity: 'purchase_order', entityId: id, entityLabel: r.poNo,
        before: { termsRevision: r.revision - 1, terms: r.before.map(termSummary) },
        after: { termsRevision: r.revision, terms: r.after.map(termSummary), reason: body.reason },
        message: `Terms amended (revision ${r.revision}): ${body.reason}`,
      });
      return r;
    });
    sendOk(res, {
      revision: result.revision,
      message: `The terms of purchase order ${result.poNo} were amended (revision ${result.revision}).`,
    });
  }),
);

export default router;
