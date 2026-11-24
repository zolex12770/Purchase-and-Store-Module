/**
 * Read-only data integrity report (Release 1, WP-INTEG).
 *
 *   GET /api/v1/admin/data-management/integrity                 every check (optional ?area=)
 *   GET /api/v1/admin/data-management/integrity/:code/rows      one check's violations, paged
 *   GET /api/v1/admin/data-management/integrity/:code/rows?format=csv   the same, all rows, as CSV
 *
 * `system.admin` only (as every data-management route). Nothing here writes, locks or
 * corrects: the checks come from domain/integrity-checks.ts, the same registry the
 * database doctor (db/cli-doctor.ts) runs, so the two can never disagree. A check that
 * fails reports verified:false with the reason; the report still answers 200. Checks
 * that need the Google sheets are listed verified:false and are never run.
 */
import { Router } from 'express';
import { z } from 'zod';
import { getDatabase, withSnapshot } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendPage, validateQuery, parsedQuery, MAX_PAGE_SIZE, EXPORT_ROW_CAP, refuseTruncatedExport,
  attachmentDisposition,
} from '../../core/http.js';
import { BusinessRuleError, NotFoundError } from '../../core/errors.js';
import { requirePermission } from '../../auth/middleware.js';
import {
  INTEGRITY_AREAS, INTEGRITY_CHECKS, findIntegrityCheck, runIntegrityChecks, integrityCheckRows, integrityCheckAllRows,
  type IntegrityCheck, type IntegrityArea,
} from '../../domain/integrity-checks.js';

const router = Router();
router.use(requirePermission('system.admin'));

/** Tests replace the registry to prove one failing check never breaks the report. */
let registry: readonly IntegrityCheck[] = INTEGRITY_CHECKS;
export function setIntegrityRegistryForTests(checks: readonly IntegrityCheck[] | null): void {
  registry = checks ?? INTEGRITY_CHECKS;
}
const lookup = (code: string) =>
  registry === INTEGRITY_CHECKS ? findIntegrityCheck(code) : registry.find((c) => c.code === code.trim().toUpperCase());

const reportQuery = z.object({
  area: z.enum(INTEGRITY_AREAS as [IntegrityArea, ...IntegrityArea[]]).optional(),
});

router.get(
  '/',
  validateQuery(reportQuery),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof reportQuery>>(res);
    // One read-only snapshot, so the figures of different checks add up on a pg server;
    // savepoints keep a failing check from aborting the others.
    const report = await withSnapshot((tx) => runIntegrityChecks(tx, { area: q.area, checks: registry, savepoints: true }));
    sendOk(res, report);
  }),
);

const rowsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(50),
  format: z.enum(['json', 'csv']).default('json'),
});

/** Spreadsheet-safe CSV cell: text a spreadsheet would run as a formula stays text. */
function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const raw = String(v);
  const s = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get(
  '/:code/rows',
  validateQuery(rowsQuery),
  asyncHandler(async (req, res) => {
    const q = parsedQuery<z.infer<typeof rowsQuery>>(res);
    const check = lookup(String(req.params.code ?? ''));
    if (!check) throw NotFoundError('Integrity check');
    if (check.sheetOnly || !check.sql) {
      throw BusinessRuleError(
        `"${check.label}" is not checked by the ERP: ${check.sheetOnly?.reason ?? 'it has no database query.'}`,
        { code: check.code, verified: false },
      );
    }
    const db = await getDatabase();
    if (q.format === 'csv') {
      const rows = await integrityCheckAllRows(db, check, EXPORT_ROW_CAP);
      refuseTruncatedExport(rows.length);
      const lines = [['Check', 'Document / record', 'Detail', 'Record type', 'Record id'].join(',')];
      for (const r of rows) lines.push([check.code, r.docNo, r.detail, r.entity ?? '', r.entityId ?? ''].map(csvCell).join(','));
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', attachmentDisposition(`Integrity_${check.code}`, 'csv'));
      res.send(lines.join('\r\n'));
      return;
    }
    const page = await integrityCheckRows(db, check, q.page, q.pageSize);
    sendPage(res, page.rows, page.total, q.page, q.pageSize, { code: check.code, label: check.label });
  }),
);

export default router;
