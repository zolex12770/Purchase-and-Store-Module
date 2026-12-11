/**
 * Reports & Statutory Registers (p3/reports): 37 registers over the ERP's own records.
 *
 *   GET /reports/catalog              the registers this user may open (+ counts per group)
 *   GET /reports/:key                 one page of a register: rows, columns, totals, notes
 *   GET /reports/:key/export          ?format=xlsx|pdf|csv  every matching row (same filters)
 *   GET /reports/export/:key          the same (the old CSV address; format defaults to csv)
 *
 * Filters: fromDate / toDate (inclusive, YYYY-MM-DD or DD/MM/YYYY, India time), search, and the
 * register's own option filters (status / type / verified). Each register names the rights that
 * open it (its module's view right) and the rights that export it (its module's export right):
 * a Super Admin holds them all. The router is mounted behind requireAuth (app.ts `guarded`).
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler, sendOk, sendPage, attachmentDisposition } from '../../core/http.js';
import { AuthorizationError, NotFoundError, ValidationError } from '../../core/errors.js';
import { audit, actorFrom } from '../../core/audit.js';
import { loadCompanySettings } from '../../domain/company.js';
import {
  registerByKey, catalogFor, catalogEntry, canView, canExport, parseReportQuery, runReportPage,
  runReportExport, describeFilters, toDmy,
} from './engine.js';
import { CSV_ROW_CAP, PDF_ROW_CAP, XLSX_ROW_CAP, registerCsv, registerPdf, registerXlsx, type ExportContext } from './export.js';
import { STATUS_WORDS } from './labels.js';
import type { ReportDef } from './types.js';

const router = Router();

function registerFor(req: Request): ReportDef {
  const def = registerByKey(String(req.params.key ?? ''));
  if (!def) throw NotFoundError(`A register named "${String(req.params.key ?? '')}"`);
  if (!canView(def, req.user!.permissions)) {
    throw AuthorizationError(`You do not have permission to open the ${def.title} (it needs ${def.view.join(' or ')}).`);
  }
  return def;
}

router.get(
  '/catalog',
  asyncHandler(async (req, res) => {
    const { entries, meta } = catalogFor(req.user!.permissions);
    sendOk(res, entries, { ...meta, statusWords: STATUS_WORDS });
  }),
);

async function exportRegister(req: Request, res: Response, defaultFormat: 'csv' | 'xlsx'): Promise<void> {
  const def = registerFor(req);
  const perms = req.user!.permissions;
  if (!canExport(def, perms)) {
    throw AuthorizationError(`You do not have permission to export the ${def.title} (it needs ${def.exportRights.join(' or ')}).`);
  }
  const format = String(req.query.format ?? defaultFormat).toLowerCase();
  if (format !== 'xlsx' && format !== 'pdf' && format !== 'csv') {
    throw ValidationError('format must be xlsx, pdf or csv.', [{ field: 'format', message: 'Use xlsx, pdf or csv.' }]);
  }
  const f = parseReportQuery(def, req.query as Record<string, unknown>, { paged: false });
  const cap = format === 'pdf' ? PDF_ROW_CAP : format === 'xlsx' ? XLSX_ROW_CAP : CSV_ROW_CAP;
  const data = await runReportExport(def, f, perms, cap, format === 'pdf' ? 'PDF' : format === 'xlsx' ? 'Excel file' : 'CSV file');
  const now = new Date();
  const x: ExportContext = {
    def,
    rows: data.rows,
    total: data.total,
    totals: data.totals,
    notes: data.notes,
    filters: describeFilters(def, f),
    company: await loadCompanySettings(),
    generatedBy: `${req.user!.employeeName ?? ''} (${req.user!.employeeId ?? ''})`.trim(),
    now,
  };
  const stamp = toDmy(new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10)).replace(/\//g, '-');
  const name = `${def.title} ${stamp}`;
  res.setHeader('X-Report-Rows', String(data.total));
  res.setHeader('Access-Control-Expose-Headers', 'X-Report-Rows, Content-Disposition');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (format === 'xlsx') {
    const buf = await registerXlsx(x);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', attachmentDisposition(name, 'xlsx'));
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  } else if (format === 'pdf') {
    const buf = await registerPdf(x);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', attachmentDisposition(name, 'pdf'));
    res.setHeader('Content-Length', String(buf.length));
    res.end(buf);
  } else {
    const csv = Buffer.from(registerCsv(x), 'utf8');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentDisposition(name, 'csv'));
    res.setHeader('Content-Length', String(csv.length));
    res.end(csv);
  }
  await audit({
    actor: actorFrom(req),
    action: 'EXPORT',
    entity: 'report',
    entityId: def.key,
    entityLabel: def.title,
    message: `Exported ${data.total} row(s) of "${def.title}" as ${format.toUpperCase()} (${x.filters.join('; ')}).`,
  });
}

router.get('/export/:key', asyncHandler((req, res) => exportRegister(req, res, 'csv')));
router.get('/:key/export', asyncHandler((req, res) => exportRegister(req, res, 'xlsx')));

router.get(
  '/:key',
  asyncHandler(async (req, res) => {
    const def = registerFor(req);
    const perms = req.user!.permissions;
    const f = parseReportQuery(def, req.query as Record<string, unknown>);
    const page = await runReportPage(def, f, perms);
    sendPage(res, page.rows, page.total, f.page, f.pageSize, {
      report: catalogEntry(def, perms),
      columns: def.columns,
      totals: page.totals,
      notes: page.notes,
      filters: {
        fromDate: f.from ?? null,
        toDate: f.to ?? null,
        defaultPeriod: Boolean(f.defaultPeriod),
        search: f.search ?? null,
        ...f.options,
      },
      appliedFilters: describeFilters(def, f),
      generatedAt: new Date().toISOString(),
    });
  }),
);

export default router;
