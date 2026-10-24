/**
 * GSTIN Lookup & Taxpayer Register.
 *
 *   GET  /gstin/lookup/:gstin   format check (gstin.ts), the configured provider's answer
 *                               (provider.ts: today the official portal, checked by a person)
 *                               and the record already saved for that GSTIN
 *   POST /gstin/records         save or update the record of one GSTIN (one row per GSTIN)
 *   GET  /gstin/records         the register: search, state / status filters, pages
 *   GET  /gstin/records/:id     one saved record
 *   GET  /gstin/export          the register (or its filtered part) as .xlsx or .csv
 *
 * Nothing here invents taxpayer data: a value the user did not enter and no provider returned
 * stays empty ("not available"), and a Yes/No the source did not state stays NOT_AVAILABLE.
 */
import { Router, type Request } from 'express';
import { z } from 'zod';
import ExcelJS from 'exceljs';
import { query, queryOne, withTransaction, txQueryOne, SqlBuilder } from '../../db/index.js';
import {
  asyncHandler, sendOk, sendCreated, sendPage, validateBody, validateQuery, parsedQuery,
  idParam, EXPORT_ROW_CAP, refuseTruncatedExport,
} from '../../core/http.js';
import { NotFoundError, ValidationError, AuthorizationError, ConflictError } from '../../core/errors.js';
import { requireAnyPermission, requirePermission } from '../../auth/middleware.js';
import { auditIn, audit, actorFrom } from '../../core/audit.js';
import {
  validateGstin, parseGstinStructure, toIsoDate, GSTIN_STATUSES, YES_NO_UNKNOWN, GST_STATE_CODES,
} from './gstin.js';
import { configuredProvider, runLookup, OFFICIAL_PORTAL_URL } from './provider.js';
import { toDateOnly } from '../../domain/numbering.js';

// Kept for the module's earlier importers (tests, the frontend's copy of the rules).
export { GSTIN_REGEX, GST_STATE_CODES, PAN_ENTITY_TYPES, parseGstinStructure } from './gstin.js';

const router = Router();

/** Anyone who works with suppliers or purchase documents may look a GSTIN up and read the register. */
const VIEW_RIGHTS = ['supplier.view', 'item.view', 'po.view', 'grn.view', 'requisition.view'] as const;

/* ── Validation ─────────────────────────────────────────────────────────────── */

const text = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => v ?? '');
const dateField = z.union([z.string(), z.null()]).optional().transform((v, ctx) => {
  const iso = toIsoDate(v);
  if (iso === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use a real date (DD/MM/YYYY or YYYY-MM-DD).' });
    return z.NEVER;
  }
  return iso;
});
const list = z.array(z.string().trim().max(200)).max(50).optional().default([])
  .transform((v) => [...new Set(v.filter(Boolean))]);
const yesNo = z.string().trim().toUpperCase().pipe(z.enum(YES_NO_UNKNOWN)).optional().default('NOT_AVAILABLE');
const address = z.object({
  fullAddress: text(500), building: text(200), floor: text(60), street: text(200), locality: text(200),
  city: text(120), district: text(120), state: text(120),
  pincode: z.string().trim().optional().nullable().transform((v) => v ?? '')
    .refine((v) => v === '' || /^[1-9][0-9]{5}$/.test(v), 'A PIN code has 6 digits.'),
}).partial().default({});

const saveRecordSchema = z.object({
  gstin: z.string().transform((v, ctx) => {
    const check = validateGstin(v);
    if (!check.valid) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid GSTIN format. ${check.reason}` });
      return z.NEVER;
    }
    return check.gstin;
  }),
  legalName: z.string().trim().min(1, 'Legal Name of Business is required.').max(300),
  tradeName: text(300),
  registrationDate: dateField,
  constitutionOfBusiness: text(120),
  // Required: the status is what the portal showed; it is never assumed to be Active.
  status: z.string({ required_error: 'Choose the GSTIN status shown on the GST portal.' }).trim().toUpperCase()
    .pipe(z.enum(GSTIN_STATUSES, { errorMap: () => ({ message: `Status must be one of ${GSTIN_STATUSES.join(', ')}.` }) })),
  taxpayerType: text(80),
  cancellationDate: dateField,
  aadhaarAuthenticated: yesNo,
  ekycVerified: yesNo,
  natureOfBusiness: list,
  goodsAndServices: list,
  additionalTradeNames: list,
  stateJurisdiction: z.object({ state: text(120), division: text(120), range: text(120), unitGhatak: text(120) }).partial().default({}),
  centralJurisdiction: z.object({
    authority: text(120), zone: text(120), commissionerate: text(120), division: text(120), range: text(120),
  }).partial().default({}),
  principalAddress: address,
  additionalAddresses: z.array(address).max(200).optional().default([]),
  loaLopFrom: dateField,
  loaLopTo: dateField,
  // A person saves what they read on the portal (OFFICIAL_PORTAL) or on a document such as the
  // supplier's registration certificate (MANUAL_ENTRY). Automated providers set their own code.
  sourceProvider: z.enum(['OFFICIAL_PORTAL', 'MANUAL_ENTRY']).optional().default('OFFICIAL_PORTAL'),
  /** true from the edit form, which holds every field: blanks then clear the saved value. */
  replace: z.boolean().optional().default(false),
  /** The record's updatedAt when the edit form was opened; a later change refuses the save. */
  expectedUpdatedAt: z.string().optional().nullable(),
}).superRefine((b, ctx) => {
  if (b.loaLopFrom && b.loaLopTo && b.loaLopTo < b.loaLopFrom) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['loaLopTo'], message: 'The LoA/LoP end date is before its start date.' });
  }
  if (b.status === 'CANCELLED' && b.registrationDate && b.cancellationDate && b.cancellationDate < b.registrationDate) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cancellationDate'], message: 'The cancellation date is before the registration date.' });
  }
});
type SaveBody = z.infer<typeof saveRecordSchema>;

const filterSchema = z.object({
  search: z.string().trim().max(100).optional().default(''),
  status: z.string().trim().toUpperCase().optional().default('')
    .refine((v) => v === '' || (GSTIN_STATUSES as readonly string[]).includes(v), `Status must be one of ${GSTIN_STATUSES.join(', ')}.`),
  state: z.string().trim().max(60).optional().default(''),
});
const listQuerySchema = filterSchema.extend({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).default(20),
});
const exportQuerySchema = filterSchema.extend({ format: z.enum(['xlsx', 'csv']).default('xlsx') });

/* ── Stored shape ───────────────────────────────────────────────────────────── */

type Json = Record<string, unknown>;
const RECORD_COLUMNS = `r.*, cu.employee_name AS created_by_name, uu.employee_name AS updated_by_name`;
const RECORD_FROM = `FROM gstin_lookup_records r
  LEFT JOIN users cu ON cu.id = r.created_by
  LEFT JOIN users uu ON uu.id = r.updated_by`;

const parse = <T>(v: unknown, fallback: T): T => {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fallback; } }
  return v as T;
};
// A DATE may arrive as a Date at local midnight: toISOString() would give the day before in IST.
const day = (v: unknown) => (v ? toDateOnly(v) : null);
const instant = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export function formatRecordRow(r: Json) {
  const gstin = String(r.gstin);
  const check = validateGstin(gstin);
  return {
    id: Number(r.id),
    gstin,
    kind: check.valid ? check.kind : null,
    gstinState: check.valid ? check.stateName : null,
    legalName: String(r.legal_name ?? ''),
    tradeName: String(r.trade_name ?? ''),
    registrationDate: day(r.registration_date),
    constitutionOfBusiness: String(r.constitution_of_business ?? ''),
    status: String(r.status ?? ''),
    taxpayerType: String(r.taxpayer_type ?? ''),
    cancellationDate: day(r.cancellation_date),
    aadhaarAuthenticated: String(r.aadhaar_authenticated ?? 'NOT_AVAILABLE'),
    ekycVerified: String(r.ekyc_verified ?? 'NOT_AVAILABLE'),
    natureOfBusiness: parse<string[]>(r.nature_of_business, []),
    goodsAndServices: parse<string[]>(r.goods_and_services, []),
    additionalTradeNames: parse<string[]>(r.additional_trade_names, []),
    stateJurisdiction: parse<Record<string, string>>(r.state_jurisdiction, {}),
    centralJurisdiction: parse<Record<string, string>>(r.central_jurisdiction, {}),
    principalAddress: parse<Record<string, string>>(r.principal_address, {}),
    additionalAddresses: parse<Record<string, string>[]>(r.additional_addresses, []),
    loaLopFrom: day(r.loa_lop_from),
    loaLopTo: day(r.loa_lop_to),
    sourceProvider: String(r.source_provider ?? ''),
    lookupTimestamp: instant(r.lookup_timestamp),
    createdAt: instant(r.created_at),
    createdByName: (r.created_by_name as string | null) ?? null,
    updatedAt: instant(r.updated_at),
    updatedByName: (r.updated_by_name as string | null) ?? null,
  };
}
type RecordView = ReturnType<typeof formatRecordRow>;

/** The fields a save writes, in the record's own (camelCase) shape. */
type Fields = Omit<RecordView, 'id' | 'gstin' | 'kind' | 'gstinState' | 'lookupTimestamp' | 'createdAt' | 'createdByName' | 'updatedAt' | 'updatedByName'>;

function fieldsFromBody(b: SaveBody): Fields {
  const clean = (o: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, (v ?? '').trim()]).filter(([, v]) => v !== '')) as Record<string, string>;
  return {
    legalName: b.legalName,
    tradeName: b.tradeName,
    registrationDate: b.registrationDate ?? null,
    constitutionOfBusiness: b.constitutionOfBusiness,
    status: b.status,
    taxpayerType: b.taxpayerType,
    cancellationDate: b.cancellationDate ?? null,
    aadhaarAuthenticated: b.aadhaarAuthenticated,
    ekycVerified: b.ekycVerified,
    natureOfBusiness: b.natureOfBusiness,
    goodsAndServices: b.goodsAndServices,
    additionalTradeNames: b.additionalTradeNames,
    stateJurisdiction: clean(b.stateJurisdiction),
    centralJurisdiction: clean(b.centralJurisdiction),
    principalAddress: clean(b.principalAddress),
    additionalAddresses: b.additionalAddresses.map(clean).filter((a) => Object.keys(a).length > 0),
    loaLopFrom: b.loaLopFrom ?? null,
    loaLopTo: b.loaLopTo ?? null,
    sourceProvider: b.sourceProvider,
  };
}

const isBlank = (v: unknown) =>
  v === null || v === undefined || v === '' || v === 'NOT_AVAILABLE'
  || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

/**
 * The defined update rule.
 *  - replace (the edit form, which shows every saved field): what was submitted is the record.
 *  - merge (anything else, e.g. a partial provider answer or a quick re-save): a submitted
 *    value replaces the saved one; a blank, an empty list or NOT_AVAILABLE never erases a saved
 *    value; jurisdiction and address parts merge key by key.
 * Legal name, status and source are always the submitted ones.
 */
function mergeFields(saved: Fields, incoming: Fields, replace: boolean): Fields {
  if (replace) return incoming;
  const out = { ...saved } as Record<string, unknown>;
  for (const [k, v] of Object.entries(incoming)) {
    const old = (saved as Record<string, unknown>)[k];
    if (['stateJurisdiction', 'centralJurisdiction', 'principalAddress'].includes(k)) {
      out[k] = { ...(old as object), ...(v as object) };
    } else if (!isBlank(v)) {
      out[k] = v;
    }
  }
  return out as Fields;
}

function changedKeys(a: Fields, b: Fields): string[] {
  return (Object.keys(b) as (keyof Fields)[]).filter((k) => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null));
}

/* ── Routes ─────────────────────────────────────────────────────────────────── */

router.get(
  '/lookup/:gstin',
  requireAnyPermission(...VIEW_RIGHTS),
  asyncHandler(async (req, res) => {
    const check = validateGstin(req.params.gstin);
    if (!check.valid) throw ValidationError(`Invalid GSTIN format. ${check.reason}`, [{ field: 'gstin', message: check.reason }]);
    const structure = parseGstinStructure(check.gstin);

    const saved = await queryOne<Json>(`SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE r.gstin = $1`, [check.gstin]);
    const { provider, note } = configuredProvider();
    // A lookup only reads: whatever the provider answers, nothing saved is changed here.
    const outcome = await runLookup(provider, check.gstin);

    sendOk(res, {
      gstin: check.gstin,
      formatValid: true,
      formatNote: 'The number is well formed and its check character matches. This does not show that it is registered or active: check that on the GST portal.',
      structure: structure.valid ? {
        kind: structure.kind,
        stateCode: structure.stateCode,
        stateName: structure.stateName,
        pan: structure.pan,
        panEntityType: structure.panEntityType,
        entityNumber: structure.entityNumber,
        checksumChar: structure.checksumChar,
      } : null,
      verification: { provider: provider.code, providerName: provider.name, automated: provider.automated, note, outcome },
      officialPortal: {
        searchUrl: OFFICIAL_PORTAL_URL,
        portalName: 'Official GST Portal (Search Taxpayer)',
        instructions: 'Open the official GST portal, type this GSTIN and the CAPTCHA, and read the details there. Then choose "Save Record" and enter what the portal shows.',
      },
      savedRecord: saved ? formatRecordRow(saved) : null,
      sourceConfig: { configuredProvider: provider.code, automatedLookupAvailable: provider.automated },
    });
  }),
);

router.post(
  '/records',
  requireAnyPermission('supplier.create', 'supplier.edit'),
  validateBody(saveRecordSchema),
  asyncHandler(async (req, res) => {
    const body = req.body as SaveBody;
    const perms = req.user!.permissions;
    const incoming = fieldsFromBody(body);

    const result = await withTransaction(async (tx) => {
      const existing = await txQueryOne<Json>(tx, `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE r.gstin = $1 FOR UPDATE OF r`, [body.gstin]);
      if (existing && !perms.has('supplier.edit')) {
        throw AuthorizationError(`${body.gstin} is already in the register; updating it needs the supplier.edit right.`);
      }
      if (!existing && !perms.has('supplier.create')) {
        throw AuthorizationError('Adding a GSTIN to the register needs the supplier.create right.');
      }
      const before = existing ? formatRecordRow(existing) : null;
      if (before && body.expectedUpdatedAt && before.updatedAt !== new Date(body.expectedUpdatedAt).toISOString()) {
        throw ConflictError(`${body.gstin} was changed by ${before.updatedByName ?? 'someone else'} after you opened it. Reload it and make your change again.`, { updatedAt: before.updatedAt });
      }
      const next = before ? mergeFields(before, incoming, body.replace) : incoming;
      const changed = before ? changedKeys(before, next) : Object.keys(next);

      const params = [
        body.gstin, next.legalName, next.tradeName, next.registrationDate, next.constitutionOfBusiness,
        next.status, next.taxpayerType, next.cancellationDate, next.aadhaarAuthenticated, next.ekycVerified,
        JSON.stringify(next.natureOfBusiness), JSON.stringify(next.goodsAndServices), JSON.stringify(next.additionalTradeNames),
        JSON.stringify(next.stateJurisdiction), JSON.stringify(next.centralJurisdiction),
        JSON.stringify(next.principalAddress), JSON.stringify(next.additionalAddresses),
        next.loaLopFrom, next.loaLopTo, next.sourceProvider, req.user!.id,
      ];
      let row: Json | null;
      if (!existing) {
        row = await txQueryOne<Json>(tx,
          `INSERT INTO gstin_lookup_records (
             gstin, legal_name, trade_name, registration_date, constitution_of_business,
             status, taxpayer_type, cancellation_date, aadhaar_authenticated, ekyc_verified,
             nature_of_business, goods_and_services, additional_trade_names,
             state_jurisdiction, central_jurisdiction, principal_address, additional_addresses,
             loa_lop_from, loa_lop_to, source_provider, lookup_timestamp, created_by, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20, now(), $21, $21)
           RETURNING id`, params);
      } else {
        // Saving again is a fresh check on the portal: the check time moves even when nothing changed.
        row = await txQueryOne<Json>(tx,
          `UPDATE gstin_lookup_records SET
             legal_name = $2, trade_name = $3, registration_date = $4, constitution_of_business = $5,
             status = $6, taxpayer_type = $7, cancellation_date = $8, aadhaar_authenticated = $9, ekyc_verified = $10,
             nature_of_business = $11, goods_and_services = $12, additional_trade_names = $13,
             state_jurisdiction = $14, central_jurisdiction = $15, principal_address = $16, additional_addresses = $17,
             loa_lop_from = $18, loa_lop_to = $19, source_provider = $20, lookup_timestamp = now(),
             updated_by = $21, updated_at = now()
           WHERE gstin = $1 RETURNING id`, params);
      }
      const id = Number(row!.id);
      const pick = (f: Fields | null) => (f ? Object.fromEntries(changed.map((k) => [k, (f as Record<string, unknown>)[k]])) : undefined);
      await auditIn(tx, {
        actor: actorFrom(req), action: existing ? 'UPDATE' : 'CREATE', entity: 'gstin_record', entityId: id,
        entityLabel: `${body.gstin} ${next.legalName}`,
        before: pick(before), after: pick(next),
        message: existing
          ? (changed.length ? `Updated ${changed.join(', ')} (${body.replace ? 'replace' : 'merge'}); source ${next.sourceProvider}.` : `Re-checked; no field changed; source ${next.sourceProvider}.`)
          : `Saved; source ${next.sourceProvider}.`,
      });
      const saved = await txQueryOne<Json>(tx, `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE r.id = $1`, [id]);
      return { created: !existing, changed, record: formatRecordRow(saved!) };
    });

    const payload = { ...result.record, outcome: result.created ? 'CREATED' : result.changed.length ? 'UPDATED' : 'UNCHANGED', changedFields: result.changed };
    if (result.created) sendCreated(res, payload);
    else sendOk(res, payload);
  }),
);

/** WHERE for the register's filters (shared by the list and the export, so they always agree). */
function filterWhere(f: { search: string; status: string; state: string }): SqlBuilder {
  const b = new SqlBuilder();
  if (f.search) {
    const p = b.push(`%${f.search}%`);
    b.addRaw(`(r.gstin ILIKE ${p} OR r.legal_name ILIKE ${p} OR r.trade_name ILIKE ${p})`);
  }
  if (f.status) b.add('r.status = ?', f.status);
  if (f.state) {
    // By the GSTIN's own state code (always present) or by a state the user saved.
    const codes = /^[0-9]{2}$/.test(f.state)
      ? [f.state]
      : Object.entries(GST_STATE_CODES).filter(([, name]) => name.toLowerCase().includes(f.state.toLowerCase())).map(([c]) => c);
    const p = b.push(`%${f.state}%`);
    const byCode = codes.length ? `left(r.gstin, 2) IN (${codes.map((c) => b.push(c)).join(', ')}) OR ` : '';
    b.addRaw(`(${byCode}r.principal_address->>'state' ILIKE ${p} OR r.state_jurisdiction->>'state' ILIKE ${p})`);
  }
  return b;
}

router.get(
  '/records',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(listQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof listQuerySchema>>(res);
    const b = filterWhere(q);
    const total = Number((await queryOne<{ total: string }>(`SELECT COUNT(*)::text AS total ${RECORD_FROM} ${b.where()}`, b.params))?.total ?? 0);
    const limit = b.push(q.pageSize);
    const offset = b.push((q.page - 1) * q.pageSize);
    const rows = await query<Json>(
      `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} ${b.where()} ORDER BY r.lookup_timestamp DESC, r.id DESC LIMIT ${limit} OFFSET ${offset}`,
      b.params,
    );
    sendPage(res, rows.map(formatRecordRow), total, q.page, q.pageSize);
  }),
);

router.get(
  '/records/:id',
  requireAnyPermission(...VIEW_RIGHTS),
  asyncHandler(async (req, res) => {
    const row = await queryOne<Json>(`SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE r.id = $1`, [idParam(req)]);
    if (!row) throw NotFoundError('GSTIN record');
    sendOk(res, formatRecordRow(row));
  }),
);

/* ── Export ─────────────────────────────────────────────────────────────────── */

const YES_NO_WORDS: Record<string, string> = { YES: 'Yes', NO: 'No', NOT_AVAILABLE: 'Not available' };
const joinAddress = (a: Record<string, string>) =>
  a.fullAddress || [a.building, a.floor, a.street, a.locality, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ');

interface Col { header: string; width: number; get: (r: RecordView) => string | number | null; date?: boolean }
const COLUMNS: Col[] = [
  { header: 'GSTIN/UIN', width: 18, get: (r) => r.gstin },
  { header: 'Registration Kind', width: 14, get: (r) => (r.kind === 'SPECIAL' ? 'Special (not PAN-based)' : r.kind === 'REGULAR' ? 'PAN-based' : '') },
  { header: 'State (from GSTIN)', width: 18, get: (r) => r.gstinState },
  { header: 'Legal Name of Business', width: 34, get: (r) => r.legalName },
  { header: 'Trade Name', width: 28, get: (r) => r.tradeName },
  { header: 'Additional Trade Names', width: 28, get: (r) => r.additionalTradeNames.join('; ') },
  { header: 'Effective Date of Registration', width: 16, get: (r) => r.registrationDate, date: true },
  { header: 'Constitution of Business', width: 24, get: (r) => r.constitutionOfBusiness },
  { header: 'GSTIN/UIN Status', width: 14, get: (r) => r.status },
  { header: 'Taxpayer Type', width: 16, get: (r) => r.taxpayerType },
  { header: 'Cancellation Date', width: 16, get: (r) => r.cancellationDate, date: true },
  { header: 'Aadhaar Authenticated', width: 14, get: (r) => YES_NO_WORDS[r.aadhaarAuthenticated] ?? r.aadhaarAuthenticated },
  { header: 'e-KYC Verified', width: 14, get: (r) => YES_NO_WORDS[r.ekycVerified] ?? r.ekycVerified },
  { header: 'Nature of Business Activities', width: 34, get: (r) => r.natureOfBusiness.join('; ') },
  { header: 'Goods and Services', width: 30, get: (r) => r.goodsAndServices.join('; ') },
  { header: 'Principal Place of Business', width: 48, get: (r) => joinAddress(r.principalAddress) },
  { header: 'Principal: Building / Premises', width: 22, get: (r) => r.principalAddress.building ?? '' },
  { header: 'Principal: Floor', width: 10, get: (r) => r.principalAddress.floor ?? '' },
  { header: 'Principal: Street / Road', width: 22, get: (r) => r.principalAddress.street ?? '' },
  { header: 'Principal: Locality', width: 18, get: (r) => r.principalAddress.locality ?? '' },
  { header: 'Principal: City / Village', width: 18, get: (r) => r.principalAddress.city ?? '' },
  { header: 'Principal: District', width: 16, get: (r) => r.principalAddress.district ?? '' },
  { header: 'Principal: State', width: 16, get: (r) => r.principalAddress.state ?? '' },
  { header: 'Principal: PIN Code', width: 10, get: (r) => r.principalAddress.pincode ?? '' },
  { header: 'State Jurisdiction: State', width: 16, get: (r) => r.stateJurisdiction.state ?? '' },
  { header: 'State Jurisdiction: Division', width: 18, get: (r) => r.stateJurisdiction.division ?? '' },
  { header: 'State Jurisdiction: Range', width: 16, get: (r) => r.stateJurisdiction.range ?? '' },
  { header: 'State Jurisdiction: Unit/Ghatak', width: 16, get: (r) => r.stateJurisdiction.unitGhatak ?? '' },
  { header: 'Central Jurisdiction: State/Authority', width: 18, get: (r) => r.centralJurisdiction.authority ?? '' },
  { header: 'Central Jurisdiction: Zone', width: 16, get: (r) => r.centralJurisdiction.zone ?? '' },
  { header: 'Central Jurisdiction: Commissionerate', width: 20, get: (r) => r.centralJurisdiction.commissionerate ?? '' },
  { header: 'Central Jurisdiction: Division', width: 16, get: (r) => r.centralJurisdiction.division ?? '' },
  { header: 'Central Jurisdiction: Range', width: 16, get: (r) => r.centralJurisdiction.range ?? '' },
  { header: 'Additional Places of Business (count)', width: 12, get: (r) => r.additionalAddresses.length },
  { header: 'Additional Places of Business', width: 60, get: (r) => r.additionalAddresses.map((a, i) => `${i + 1}) ${joinAddress(a)}`).join(' | ') },
  { header: 'LoA/LoP Valid From', width: 14, get: (r) => r.loaLopFrom, date: true },
  { header: 'LoA/LoP Valid To', width: 14, get: (r) => r.loaLopTo, date: true },
  { header: 'Source', width: 16, get: (r) => r.sourceProvider },
  { header: 'Last Checked (IST)', width: 20, get: (r) => ist(r.lookupTimestamp) },
  { header: 'Saved By', width: 20, get: (r) => r.createdByName },
  { header: 'Saved On (IST)', width: 20, get: (r) => ist(r.createdAt) },
  { header: 'Last Updated By', width: 20, get: (r) => r.updatedByName },
  { header: 'Last Updated (IST)', width: 20, get: (r) => ist(r.updatedAt) },
];
function ist(iso: string | null): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false });
}
/** Text that a spreadsheet would run as a formula is kept as text. */
const guard = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
function csvCell(v: string | number | null): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(v);
  const s = guard(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get(
  '/export',
  requirePermission('supplier.export'),
  validateQuery(exportQuerySchema),
  asyncHandler(async (req: Request, res) => {
    const q = parsedQuery<z.infer<typeof exportQuerySchema>>(res);
    const b = filterWhere(q);
    const rows = (await query<Json>(
      `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} ${b.where()} ORDER BY r.gstin LIMIT ${EXPORT_ROW_CAP + 1}`, b.params,
    ));
    refuseTruncatedExport(rows.length);
    const records = rows.map(formatRecordRow);
    const filters = [
      q.search && `Search: "${q.search}"`, q.status && `Status: ${q.status}`, q.state && `State: ${q.state}`,
    ].filter(Boolean).join('  ·  ') || 'All saved records';
    const places = records.reduce((n, r) => n + r.additionalAddresses.length, 0);
    await audit({
      actor: actorFrom(req), action: 'EXPORT', entity: 'gstin_record', entityLabel: 'GSTIN register',
      message: `Exported ${records.length} record(s) and ${places} additional place(s) as ${q.format.toUpperCase()}. ${filters}`,
    });
    const stamp = new Date().toISOString().slice(0, 10);

    if (q.format === 'csv') {
      const lines = [
        COLUMNS.map((c) => csvCell(c.header)).join(','),
        ...records.map((r) => COLUMNS.map((c) => csvCell(c.get(r))).join(',')),
      ];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="zolex-gstin-register-${stamp}.csv"`);
      // The BOM makes Excel read the file as UTF-8 (names with ₹, accents or Indian scripts).
      res.send(`﻿${lines.join('\r\n')}\r\n`);
      return;
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = 'ZOLEX ERP';
    wb.created = new Date();
    const head = (ws: ExcelJS.Worksheet) => {
      const row = ws.getRow(1);
      row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2A4A' } };
      row.alignment = { vertical: 'middle', wrapText: true };
      row.height = 30;
      ws.views = [{ state: 'frozen', ySplit: 1 }];
    };
    const cell = (c: Col, r: RecordView) => {
      const v = c.get(r);
      if (c.date) return v ? new Date(`${v}T00:00:00Z`) : null;
      return typeof v === 'string' ? guard(v) : v;
    };

    const ws1 = wb.addWorksheet('Taxpayer Register');
    ws1.columns = COLUMNS.map((c, i) => ({ header: c.header, key: `c${i}`, width: c.width, style: c.date ? { numFmt: 'dd-mm-yyyy' } : undefined }));
    head(ws1);
    for (const r of records) ws1.addRow(Object.fromEntries(COLUMNS.map((c, i) => [`c${i}`, cell(c, r)])));

    const ws2 = wb.addWorksheet('Additional Business Places');
    ws2.columns = [
      { header: 'GSTIN/UIN', key: 'gstin', width: 18 }, { header: 'Legal Name of Business', key: 'legalName', width: 30 },
      { header: 'Place No.', key: 'no', width: 9 }, { header: 'Address', key: 'full', width: 48 },
      { header: 'Building / Premises', key: 'building', width: 22 }, { header: 'Floor', key: 'floor', width: 10 },
      { header: 'Street / Road', key: 'street', width: 22 }, { header: 'Locality', key: 'locality', width: 18 },
      { header: 'City / Village', key: 'city', width: 18 }, { header: 'District', key: 'district', width: 16 },
      { header: 'State', key: 'state', width: 16 }, { header: 'PIN Code', key: 'pincode', width: 10 },
    ];
    head(ws2);
    for (const r of records) {
      r.additionalAddresses.forEach((a, i) => ws2.addRow({
        gstin: r.gstin, legalName: guard(r.legalName), no: i + 1, full: guard(joinAddress(a)),
        building: guard(a.building ?? ''), floor: guard(a.floor ?? ''), street: guard(a.street ?? ''), locality: guard(a.locality ?? ''),
        city: guard(a.city ?? ''), district: guard(a.district ?? ''), state: guard(a.state ?? ''), pincode: a.pincode ?? '',
      }));
    }

    const ws3 = wb.addWorksheet('About this export');
    ws3.columns = [{ header: 'Item', key: 'k', width: 26 }, { header: 'Value', key: 'v', width: 70 }];
    head(ws3);
    ws3.addRows([
      { k: 'Filters', v: filters },
      { k: 'Records', v: records.length },
      { k: 'Additional places of business', v: places },
      { k: 'Generated (IST)', v: ist(new Date().toISOString()) },
      { k: 'Generated by', v: req.user?.employeeName ?? '' },
      { k: 'Note', v: 'Details are as recorded in the register (source and last-checked time per record). A saved record is not a live check of the GST portal.' },
    ]);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="zolex-gstin-register-${stamp}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  }),
);

export default router;
