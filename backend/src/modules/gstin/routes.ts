/**
 * GSTIN Lookup & Taxpayer Register.
 *
 *   GET  /gstin/lookup/:gstin   format check (gstin.ts), the configured provider's answer
 *                               (provider.ts: ClearTax or Sandbox fetch the details; without one,
 *                               the official portal checked by a person) and the record already
 *                               saved for that GSTIN, kept apart from the live answer
 *   POST /gstin/records         save or update the record of one GSTIN (one row per GSTIN); with
 *                               lookupId, the fetched details and where they came from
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
import { sendXlsxBuffer } from '../../core/xlsx.js';
import { requireAnyPermission, requirePermission } from '../../auth/middleware.js';
import { auditIn, audit, actorFrom } from '../../core/audit.js';
import {
  validateGstin, parseGstinStructure, panOf, toIsoDate, GSTIN_STATUSES, YES_NO_UNKNOWN, GST_STATE_CODES,
} from './gstin.js';
import {
  configuredProvider, providerStatus, checkProviderConnection, runLookup, isAutomatedSource, OFFICIAL_PORTAL_URL, DETAIL_LABELS,
  getProviderVerificationState,
  type DetailKey, type GoodsOrService, type TaxpayerDetails,
} from './provider.js';
import { providerSettingsFile } from './provider-settings.js';
import { readGstnPayload } from './providers/gstn-payload.js';
import { rememberLookup, recallLookup, type StoredLookup } from './lookup-store.js';
import { toDateOnly } from '../../domain/numbering.js';

// Kept for the module's earlier importers (tests, the frontend's copy of the rules).
export { GSTIN_REGEX, GST_STATE_CODES, PAN_ENTITY_TYPES, parseGstinStructure } from './gstin.js';

const router = Router();

/** Anyone who works with suppliers or purchase documents may look a GSTIN up and read the register. */
const VIEW_RIGHTS = ['supplier.view', 'item.view', 'po.view', 'grn.view', 'requisition.view'] as const;

/**
 * A search sent to an automatic provider can be charged per lookup, so only those who add or correct
 * suppliers, and administrators, send one. Every other view right gets the format check and the saved
 * record, and is told that automatic lookup is for users who can add suppliers.
 */
const PROVIDER_LOOKUP_RIGHTS = ['supplier.create', 'supplier.edit', 'system.admin'] as const;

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
  landmark: text(200), latitude: text(30), longitude: text(30), nature: text(300),
}).partial().default({});
const jurisdictionParts = { text: text(300), code: text(40) };

/** "8536 - Electrical switches" (as typed), { hsn, description }, or a plain description. */
function goodsRow(v: string | { hsn?: string | null; description?: string | null }): GoodsOrService | null {
  if (typeof v !== 'string') {
    const row = { hsn: (v.hsn ?? '').trim(), description: (v.description ?? '').trim() };
    return row.hsn || row.description ? row : null;
  }
  const s = v.trim();
  if (!s) return null;
  const m = /^(\d{2,8})(?:\s*[-–—:|]\s*(.*))?$/.exec(s);
  return m ? { hsn: m[1]!, description: (m[2] ?? '').trim() } : { hsn: '', description: s };
}
const goodsList = z.array(z.union([
  z.string().max(400),
  z.object({ hsn: z.string().max(8).optional().nullable(), description: z.string().max(400).optional().nullable() }),
])).max(200).optional().default([]).transform((rows, ctx) => {
  const out: GoodsOrService[] = [];
  for (const r of rows) {
    const row = goodsRow(r);
    if (!row) continue;
    if (row.hsn && !/^\d{2,8}$/.test(row.hsn)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `HSN/SAC "${row.hsn}" is not a code of 2 to 8 digits.` });
      return z.NEVER;
    }
    if (!out.some((o) => o.hsn === row.hsn && o.description === row.description)) out.push(row);
  }
  return out;
});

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
  // The GST system's longest type is 86 characters ("Non-Resident Online Services Provider and/or ...").
  taxpayerType: text(200),
  cancellationDate: dateField,
  aadhaarAuthenticated: yesNo,
  ekycVerified: yesNo,
  coreBusinessActivity: text(300),
  natureOfBusiness: list,
  goodsAndServices: goodsList,
  additionalTradeNames: list,
  stateJurisdiction: z.object({ state: text(120), division: text(120), range: text(120), unitGhatak: text(120), ...jurisdictionParts }).partial().default({}),
  centralJurisdiction: z.object({
    authority: text(120), zone: text(120), commissionerate: text(120), division: text(120), range: text(120), ...jurisdictionParts,
  }).partial().default({}),
  principalAddress: address,
  additionalAddresses: z.array(address).max(1000).optional().default([]),
  loaLopFrom: dateField,
  loaLopTo: dateField,
  einvoiceStatus: yesNo,
  filingFrequency: text(40),
  gstLastUpdated: dateField,
  // A person saves what they read on the portal (OFFICIAL_PORTAL) or on a document such as the
  // supplier's registration certificate (MANUAL_ENTRY). A save of fetched details names the fetch
  // (lookupId) instead, and the provider, fetch time and record are taken from the server's copy.
  // UNCHANGED (editing a saved record): keep its source and check time; the edit is audited.
  sourceProvider: z.enum(['OFFICIAL_PORTAL', 'MANUAL_ENTRY', 'UNCHANGED']).optional().default('OFFICIAL_PORTAL'),
  lookupId: z.string().uuid('This fetched result is not one this server issued; search again.').optional(),
  /** true from the edit form, which holds every field: blanks then clear the saved value. */
  replace: z.boolean().optional().default(false),
  /** The record's updatedAt when the edit form was opened; a later change refuses the save. */
  expectedUpdatedAt: z.string().optional().nullable(),
  /** true when the page saw no saved record (a new one): a record saved meanwhile refuses the save. */
  expectNew: z.boolean().optional().default(false),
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
  source: z.string().trim().optional().default(''),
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
    // From the number, not the source: no provider returns a PAN.
    pan: panOf(check),
    legalName: String(r.legal_name ?? ''),
    tradeName: String(r.trade_name ?? ''),
    registrationDate: day(r.registration_date),
    constitutionOfBusiness: String(r.constitution_of_business ?? ''),
    status: String(r.status ?? ''),
    taxpayerType: String(r.taxpayer_type ?? ''),
    cancellationDate: day(r.cancellation_date),
    aadhaarAuthenticated: String(r.aadhaar_authenticated ?? 'NOT_AVAILABLE'),
    ekycVerified: String(r.ekyc_verified ?? 'NOT_AVAILABLE'),
    coreBusinessActivity: String(r.core_business_activity ?? ''),
    natureOfBusiness: parse<string[]>(r.nature_of_business, []),
    // Rows saved before HSN/SAC codes were kept separately are plain descriptions.
    goodsAndServices: parse<(string | GoodsOrService)[]>(r.goods_and_services, [])
      .map((g) => (typeof g === 'string' ? { hsn: '', description: g } : { hsn: g.hsn ?? '', description: g.description ?? '' })),
    additionalTradeNames: parse<string[]>(r.additional_trade_names, []),
    stateJurisdiction: parse<Record<string, string>>(r.state_jurisdiction, {}),
    centralJurisdiction: parse<Record<string, string>>(r.central_jurisdiction, {}),
    principalAddress: parse<Record<string, string>>(r.principal_address, {}),
    additionalAddresses: parse<Record<string, string>[]>(r.additional_addresses, []),
    loaLopFrom: day(r.loa_lop_from),
    loaLopTo: day(r.loa_lop_to),
    einvoiceStatus: String(r.einvoice_status ?? 'NOT_AVAILABLE'),
    filingFrequency: String(r.filing_frequency ?? ''),
    gstLastUpdated: day(r.gst_last_updated),
    sourceProvider: String(r.source_provider ?? ''),
    sourceReference: (r.source_reference as string | null) ?? null,
    lookupTimestamp: instant(r.lookup_timestamp),
    createdAt: instant(r.created_at),
    createdByName: (r.created_by_name as string | null) ?? null,
    updatedAt: instant(r.updated_at),
    updatedByName: (r.updated_by_name as string | null) ?? null,
  };
}
type RecordView = ReturnType<typeof formatRecordRow>;

/** The fields a save writes, in the record's own (camelCase) shape. */
type Fields = Omit<RecordView, 'id' | 'gstin' | 'kind' | 'gstinState' | 'pan' | 'sourceReference' | 'lookupTimestamp' | 'createdAt' | 'createdByName' | 'updatedAt' | 'updatedByName'>;

function fieldsFromBody(b: SaveBody, sourceProvider: string): Fields {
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
    coreBusinessActivity: b.coreBusinessActivity,
    natureOfBusiness: b.natureOfBusiness,
    goodsAndServices: b.goodsAndServices,
    additionalTradeNames: b.additionalTradeNames,
    stateJurisdiction: clean(b.stateJurisdiction),
    centralJurisdiction: clean(b.centralJurisdiction),
    principalAddress: clean(b.principalAddress),
    additionalAddresses: b.additionalAddresses.map(clean).filter((a) => Object.keys(a).length > 0),
    loaLopFrom: b.loaLopFrom ?? null,
    loaLopTo: b.loaLopTo ?? null,
    einvoiceStatus: b.einvoiceStatus,
    filingFrequency: b.filingFrequency,
    gstLastUpdated: b.gstLastUpdated ?? null,
    sourceProvider,
  };
}

/** The register's fields that a provider's answer covers (statusText is shown, not stored). */
const FIELD_OF_DETAIL: Partial<Record<DetailKey, keyof Fields>> = {
  legalName: 'legalName', tradeName: 'tradeName', registrationDate: 'registrationDate',
  constitutionOfBusiness: 'constitutionOfBusiness', status: 'status', taxpayerType: 'taxpayerType',
  cancellationDate: 'cancellationDate', aadhaarAuthenticated: 'aadhaarAuthenticated', ekycVerified: 'ekycVerified',
  coreBusinessActivity: 'coreBusinessActivity', natureOfBusiness: 'natureOfBusiness', goodsAndServices: 'goodsAndServices',
  additionalTradeNames: 'additionalTradeNames', stateJurisdiction: 'stateJurisdiction', centralJurisdiction: 'centralJurisdiction',
  principalAddress: 'principalAddress', additionalAddresses: 'additionalAddresses', loaLopFrom: 'loaLopFrom', loaLopTo: 'loaLopTo',
  einvoiceStatus: 'einvoiceStatus', filingFrequency: 'filingFrequency', gstLastUpdated: 'gstLastUpdated',
};

/**
 * The returned fields the user changed before saving: the submitted value differs from what the
 * review form was filled with. That is the returned value; for a jurisdiction of the same office it
 * is the saved parts with the returned ones on top (frontend overlayFetched), so a saved part carried
 * over untouched is not an edit, while a returned part changed or removed, or a part typed now, is.
 * A returned address replaces the saved one whole, so any difference in it counts. The review form
 * sends every part it shows (`replace`), so there a saved part removed by the user is an edit too;
 * "Save Record" sends only what was returned (merge), and a saved part it leaves out is kept.
 */
function editedAfterFetch(incoming: Fields, fetch: StoredLookup, before: Fields | null, replace: boolean): string[] {
  return fetch.provided.flatMap((k) => {
    const f = FIELD_OF_DETAIL[k];
    if (!f) return [];
    const fetched = (fetch.details as Record<string, unknown>)[k];
    const sent = (incoming as Record<string, unknown>)[f];
    if (f === 'stateJurisdiction' || f === 'centralJurisdiction' || f === 'principalAddress') {
      const a = (fetched ?? {}) as Record<string, string>; const b = (sent ?? {}) as Record<string, string>;
      const saved = ((before as Record<string, unknown> | null)?.[f] ?? {}) as Record<string, string>;
      const shown = f === 'principalAddress' || officeChanged(saved, a) ? a : { ...saved, ...a };
      const parts = new Set([...Object.keys(replace ? shown : a), ...Object.keys(b)]);
      return [...parts].some((p) => (shown[p] ?? '') !== (b[p] ?? '')) ? [f] : [];
    }
    return stable(fetched) === stable(sent) ? [] : [f];
  });
}

/**
 * A known change of office. When both jurisdictions carry a code, the codes decide (each source words
 * the same office differently: the portal's labelled text, a provider's short one). Otherwise both
 * must carry a text as returned by a source, and the texts differ. A text or code on one side only
 * (typed without a code, or a code the source left out) says nothing about the office, and parts
 * typed by hand are never judged stale.
 */
const officeChanged = (a: unknown, b: unknown) => {
  const x = (a ?? {}) as Record<string, string>; const y = (b ?? {}) as Record<string, string>;
  return x.code && y.code ? x.code !== y.code : Boolean(x.text && y.text && x.text !== y.text);
};

/**
 * What an automatic source returned for a saved record, read again from the source's own record kept
 * with it: the register fields (every field such a source can return when that record cannot be read)
 * and their values (null then).
 */
function sourceReturned(row: Json, gstin: string): { fields: Set<keyof Fields>; details: Partial<TaxpayerDetails> | null } {
  const raw = parse<unknown>(row.raw_response, null);
  const read = raw ? readGstnPayload(gstin, raw, 'The source') : null;
  const keys = read?.ok ? read.provided : (Object.keys(FIELD_OF_DETAIL) as DetailKey[]);
  return {
    fields: new Set(keys.map((k) => FIELD_OF_DETAIL[k]).filter((f): f is keyof Fields => Boolean(f))),
    details: read?.ok ? read.details : null,
  };
}

/**
 * The fields of an automatic source's record that a "keep its source" edit changes. A jurisdiction is
 * merged part by part, so it holds parts typed by hand next to the source's: only a part the source
 * returned counts (a typed part may be corrected while the source is kept).
 */
function providerValuesChanged(changed: string[], source: ReturnType<typeof sourceReturned>, before: Fields, next: Fields): string[] {
  return changed.filter((k) => {
    if (!source.fields.has(k as keyof Fields)) return false;
    if ((k === 'stateJurisdiction' || k === 'centralJurisdiction') && source.details) {
      const returned = (source.details[k] ?? {}) as Record<string, string>;
      const was = before[k] as Record<string, string>; const now = next[k] as Record<string, string>;
      return Object.keys(returned).some((p) => (was[p] ?? '') !== (now[p] ?? ''));
    }
    return true;
  });
}

const isBlank = (v: unknown) =>
  v === null || v === undefined || v === '' || v === 'NOT_AVAILABLE'
  || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

/**
 * The defined update rule.
 *  - replace (the edit form, which shows every saved field): what was submitted is the record.
 *  - merge (anything else, e.g. a provider's answer or a quick re-save): a submitted value
 *    replaces the saved one; a blank, an empty list or NOT_AVAILABLE never erases a saved value;
 *    jurisdiction and address parts merge key by key. A field the provider RETURNED (`returned`)
 *    is the GST system's current value even when empty (no cancellation date, no additional
 *    place), so it replaces the saved one; a field it did not return keeps the saved value.
 *    A returned address replaces the saved one whole; a returned jurisdiction does too when it is
 *    known to be another office (a different returned text or code) — parts kept from the old office
 *    would mislead — and otherwise merges part by part.
 * Legal name, status and source are always the submitted ones.
 */
function mergeFields(saved: Fields, incoming: Fields, replace: boolean, returned: ReadonlySet<keyof Fields> = new Set()): Fields {
  if (replace) return incoming;
  const out = { ...saved } as Record<string, unknown>;
  for (const [k, v] of Object.entries(incoming)) {
    const old = (saved as Record<string, unknown>)[k];
    if (k === 'principalAddress' && returned.has(k)) {
      // A returned address is one whole address: a part kept from an older one (a typed full
      // address above all) would describe a different place.
      out[k] = v;
    } else if ((k === 'stateJurisdiction' || k === 'centralJurisdiction') && returned.has(k) && officeChanged(old, v)) {
      out[k] = v;
    } else if (['stateJurisdiction', 'centralJurisdiction', 'principalAddress'].includes(k)) {
      out[k] = { ...(old as object), ...(v as object) };
    } else if (!isBlank(v) || returned.has(k as keyof Fields)) {
      out[k] = v;
    }
  }
  return out as Fields;
}

/** JSON with object keys sorted: JSONB stores keys in its own order, so a read-back object compares equal. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

function changedKeys(a: Fields, b: Fields): string[] {
  return (Object.keys(b) as (keyof Fields)[]).filter((k) => stable(a[k]) !== stable(b[k]));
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
    // Without PROVIDER_LOOKUP_RIGHTS nothing is sent to an automatic provider. The portal "provider"
    // sends nothing anywhere, so it answers every view right as before.
    const mayFetch = PROVIDER_LOOKUP_RIGHTS.some((p) => req.user!.permissions.has(p));
    const fetches = provider.automated && mayFetch;
    let outcome: Record<string, unknown>;
    if (provider.automated && !mayFetch) {
      outcome = {
        kind: 'NOT_PERMITTED',
        message: 'Automatic lookup is available to users who can add or edit suppliers, so nothing was fetched and no lookup was charged. To check this GSTIN\'s registration, open the official GST portal.',
      };
    } else {
      // A lookup only reads: whatever the provider answers, nothing saved is changed here.
      const result = await runLookup(provider, check.gstin);
      // A found answer is kept on the server (lookup-store.ts) so that a save can say where its
      // details came from; the browser gets its id, the details and the fetch time, not the raw record.
      outcome = result;
      if (result.kind === 'FOUND') {
        const kept = rememberLookup({
          gstin: check.gstin, providerCode: provider.code, providerName: provider.name, fetchedAt: result.fetchedAt,
          reference: result.reference, details: result.details, provided: result.provided, raw: result.raw, testData: result.testData,
        });
        const { raw: _raw, ...shown } = result;
        outcome = { ...shown, lookupId: kept.id, expiresAt: new Date(kept.expiresAt).toISOString() };
      }
    }

    sendOk(res, {
      gstin: check.gstin,
      formatValid: true,
      formatNote: fetches
        ? 'The number is well formed and its check character matches.'
        : 'The number is well formed and its check character matches. This does not show that it is registered or active: check that on the GST portal.',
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
        instructions: fetches
          ? 'To double-check, or for fields the source does not provide, open the official GST portal, type this GSTIN and the CAPTCHA there.'
          : provider.automated
            // Not "enter details manually": without PROVIDER_LOOKUP_RIGHTS this user cannot save a record.
            ? 'Open the official GST portal, type this GSTIN and the CAPTCHA, and read the details there.'
            : 'Open the official GST portal, type this GSTIN and the CAPTCHA, and read the details there. Then choose "Enter details manually" and type what the portal shows.',
      },
      savedRecord: saved ? formatRecordRow(saved) : null,
      sourceConfig: { configuredProvider: provider.code, automatedLookupAvailable: provider.automated },
    });
  }),
);

/**
 * Where automatic lookup stands. Everyone who uses the screen sees whether a provider is connected
 * and which setting NAMES are missing; administrators also see the file the keys go in (never its
 * content: the keys are read on the server only and never sent out).
 */
router.get(
  '/summary',
  requireAnyPermission(...VIEW_RIGHTS),
  asyncHandler(async (_req, res) => {
    const row = await queryOne<{
      total: string;
      auto_fetched: string;
      manual_entry: string;
      active_count: string;
      flagged_count: string;
    }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE source_provider IN ('SANDBOX', 'CLEARTAX'))::text AS auto_fetched,
         COUNT(*) FILTER (WHERE source_provider IN ('OFFICIAL_PORTAL', 'MANUAL_ENTRY'))::text AS manual_entry,
         COUNT(*) FILTER (WHERE status = 'ACTIVE')::text AS active_count,
         COUNT(*) FILTER (WHERE status IN ('CANCELLED', 'SUSPENDED', 'INACTIVE'))::text AS flagged_count
       FROM gstin_lookup_records`,
    );
    sendOk(res, {
      totalRecords: Number(row?.total ?? 0),
      autoFetchedCount: Number(row?.auto_fetched ?? 0),
      manualEntryCount: Number(row?.manual_entry ?? 0),
      activeCount: Number(row?.active_count ?? 0),
      flaggedCount: Number(row?.flagged_count ?? 0),
    });
  }),
);

/**
 * Where automatic lookup stands. Everyone who uses the screen sees whether a provider is connected
 * and which setting NAMES are missing; administrators also see the file the keys go in (never its
 * content: the keys are read on the server only and never sent out).
 */
router.get(
  '/provider',
  requireAnyPermission(...VIEW_RIGHTS),
  asyncHandler(async (req, res) => {
    const s = providerStatus();
    const vState = getProviderVerificationState();
    const admin = req.user!.permissions.has('system.admin')
      || req.user!.roles.includes('SUPER_ADMIN')
      || req.user!.roles.includes('PURCHASE_HEAD');
    sendOk(res, {
      connected: s.connected,
      verificationState: vState.verificationState, // 'CONNECTED' | 'NOT_CONNECTED' | 'CONNECTION_ERROR' | 'NOT_VERIFIED'
      lastTestedAt: vState.lastTestedAt,
      lastError: vState.lastError,
      provider: s.provider.code,
      providerName: s.provider.name,
      chosen: s.chosen,
      environment: s.environment,
      missing: s.missing,
      note: s.note,
      isAdmin: admin,
      settingsFile: admin ? providerSettingsFile() : null,
      // Settings are read when the file changes: adding the keys needs no restart.
      restartNeeded: false,
    });
  }),
);

/** An administrator's "Check connection": the provider's sign-in step only (no lookup is spent). */
router.post(
  '/provider/check',
  requireAnyPermission('system.admin', 'supplier.create'),
  asyncHandler(async (_req, res) => {
    const s = providerStatus();
    if (!s.connected) {
      sendOk(res, {
        ok: false,
        code: 'NOT_CONFIGURED',
        verificationState: 'NOT_CONNECTED',
        message: s.note ?? 'No automated GSTIN provider is configured.',
        missing: s.missing,
      });
      return;
    }
    const result = await checkProviderConnection(s.provider);
    sendOk(res, {
      provider: s.provider.code,
      providerName: s.provider.name,
      verificationState: result.ok ? 'CONNECTED' : 'CONNECTION_ERROR',
      ...result,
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
    // Details fetched from a provider: where they came from is the server's own copy of the fetch.
    let fetched: StoredLookup | null = null;
    if (body.lookupId) {
      fetched = recallLookup(body.lookupId);
      if (!fetched) {
        throw ConflictError('The fetched details are no longer held (they are kept for 30 minutes, and not across a server restart). Search the GSTIN again, then save.');
      }
      if (fetched.gstin !== body.gstin) {
        throw ValidationError(`The fetched details are for ${fetched.gstin}, not ${body.gstin}. Search ${body.gstin}, then save.`, [{ field: 'gstin', message: 'Not the GSTIN that was fetched.' }]);
      }
      if (fetched.testData) {
        throw ValidationError(`These details came from ${fetched.providerName}'s test environment (sample data), so they cannot be saved as a taxpayer record.`);
      }
    }
    const incoming = fieldsFromBody(body, fetched ? fetched.providerCode : body.sourceProvider);
    const returned = new Set((fetched?.provided ?? []).map((k) => FIELD_OF_DETAIL[k]).filter((f): f is keyof Fields => Boolean(f)));

    const result = await withTransaction(async (tx) => {
      const existing = await txQueryOne<Json>(tx, `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE r.gstin = $1 FOR UPDATE OF r`, [body.gstin]);
      if (existing && !perms.has('supplier.edit')) {
        throw AuthorizationError(`${body.gstin} is already in the register; updating it needs the supplier.edit right.`);
      }
      if (!existing && !perms.has('supplier.create')) {
        throw AuthorizationError('Adding a GSTIN to the register needs the supplier.create right.');
      }
      const before = existing ? formatRecordRow(existing) : null;
      if (before && body.expectNew) {
        // The page saw no saved record: saving into one made meanwhile would overwrite it unseen.
        throw ConflictError(`${body.gstin} is already in the register: ${before.updatedByName ?? 'someone else'} saved it at ${ist(before.updatedAt)} IST. Search it again to see the saved record, then update that.`, { updatedAt: before.updatedAt });
      }
      if (before && body.expectedUpdatedAt && before.updatedAt !== new Date(body.expectedUpdatedAt).toISOString()) {
        throw ConflictError(`${body.gstin} was changed by ${before.updatedByName ?? 'someone else'} after you opened it. Reload it and make your change again.`, { updatedAt: before.updatedAt });
      }
      if (fetched && before?.lookupTimestamp && new Date(fetched.fetchedAt) < new Date(before.lookupTimestamp)) {
        // An older answer never replaces a newer check (the same fetch saved again is not older).
        throw ConflictError(`${body.gstin} has a newer check in the register (${SOURCE_WORDS[before.sourceProvider] ?? before.sourceProvider}, ${ist(before.lookupTimestamp)} IST) than these details, fetched ${ist(fetched.fetchedAt)} IST. Search again, then save.`, { updatedAt: before.updatedAt });
      }
      // "Keep its source": a hand edit of a saved record is not a new check of any source, so the
      // record keeps its source and last-checked time and the audit says it was edited by hand.
      const keepSource = !fetched && body.sourceProvider === 'UNCHANGED';
      // The same fetch saved again (its time is already the record's check time): no new check happened.
      const sameFetch = Boolean(fetched && before?.lookupTimestamp && Date.parse(fetched.fetchedAt) === Date.parse(before.lookupTimestamp));
      if (keepSource && !before) {
        throw ValidationError('A new record needs its source: choose the official GST portal or a document.', [{ field: 'sourceProvider', message: 'Choose the source.' }]);
      }
      if (keepSource && before) incoming.sourceProvider = before.sourceProvider;
      const next = before ? mergeFields(before, incoming, body.replace, returned) : incoming;
      const changed = before ? changedKeys(before, next) : Object.keys(next);
      if (keepSource && before && isAutomatedSource(before.sourceProvider)) {
        // A value the provider returned, changed by hand, would still read as the provider's answer.
        const touched = providerValuesChanged(changed, sourceReturned(existing!, body.gstin), before, next);
        if (touched.length) {
          const names = touched.map((k) => DETAIL_LABELS[k as DetailKey] ?? k).join(', ');
          throw ValidationError(
            `${names} came from ${SOURCE_WORDS[before.sourceProvider] ?? before.sourceProvider}, so a change to ${touched.length === 1 ? 'it' : 'them'} cannot keep that source. Choose where the new details come from ("Read on the official GST portal now" or "From a document"), or search again to fetch the current details.`,
            [{ field: 'sourceProvider', message: 'Choose the source of this change.' }],
          );
        }
      }
      // Fetched details: what the user changed in what the source returned, chose or typed (fields the
      // source did not return) is named in the audit.
      const edited = fetched ? editedAfterFetch(incoming, fetched, before, body.replace) : [];
      const statusChosen = Boolean(fetched && fetched.provided.includes('statusText') && !fetched.provided.includes('status'));
      const entered = fetched
        ? (before ? changed : Object.keys(next).filter((k) => !isBlank((next as Record<string, unknown>)[k])))
          .filter((k) => !returned.has(k as keyof Fields) && k !== 'sourceProvider' && !(statusChosen && k === 'status'))
        : [];

      const params = [
        body.gstin, next.legalName, next.tradeName, next.registrationDate, next.constitutionOfBusiness,
        next.status, next.taxpayerType, next.cancellationDate, next.aadhaarAuthenticated, next.ekycVerified,
        JSON.stringify(next.natureOfBusiness), JSON.stringify(next.goodsAndServices), JSON.stringify(next.additionalTradeNames),
        JSON.stringify(next.stateJurisdiction), JSON.stringify(next.centralJurisdiction),
        JSON.stringify(next.principalAddress), JSON.stringify(next.additionalAddresses),
        next.loaLopFrom, next.loaLopTo, next.sourceProvider, req.user!.id,
        next.coreBusinessActivity || null, next.einvoiceStatus, next.filingFrequency || null, next.gstLastUpdated,
        // $26..$30: the fetch (or none): its time (or the kept check time), its record, its request
        // id, whether it is a fetch, whether the source is kept
        fetched ? fetched.fetchedAt : keepSource && before ? before.lookupTimestamp : null,
        fetched ? JSON.stringify(fetched.raw) : null, fetched?.reference ?? null, Boolean(fetched), keepSource,
      ];
      let row: Json | null;
      if (!existing) {
        row = await txQueryOne<Json>(tx,
          `INSERT INTO gstin_lookup_records (
             gstin, legal_name, trade_name, registration_date, constitution_of_business,
             status, taxpayer_type, cancellation_date, aadhaar_authenticated, ekyc_verified,
             nature_of_business, goods_and_services, additional_trade_names,
             state_jurisdiction, central_jurisdiction, principal_address, additional_addresses,
             loa_lop_from, loa_lop_to, source_provider, created_by, updated_by,
             core_business_activity, einvoice_status, filing_frequency, gst_last_updated,
             lookup_timestamp, raw_response, source_reference)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20, $21, $21,
                   $22, $23, $24, $25, COALESCE($26::timestamptz, now()), $27::jsonb, CASE WHEN $29 THEN $28 ELSE NULL END)
           RETURNING id`, params.slice(0, 29)); // $30 (keep the source) applies to an update only
      } else {
        // Saving again is a fresh check: the check time moves even when nothing changed (to the
        // fetch time for fetched details) — except a "keep its source" hand edit, which keeps it.
        // A portal or document save keeps the last fetch's record (for audit) but not its request
        // id: the record no longer comes from that fetch. A "keep its source" edit keeps both.
        row = await txQueryOne<Json>(tx,
          `UPDATE gstin_lookup_records SET
             legal_name = $2, trade_name = $3, registration_date = $4, constitution_of_business = $5,
             status = $6, taxpayer_type = $7, cancellation_date = $8, aadhaar_authenticated = $9, ekyc_verified = $10,
             nature_of_business = $11, goods_and_services = $12, additional_trade_names = $13,
             state_jurisdiction = $14, central_jurisdiction = $15, principal_address = $16, additional_addresses = $17,
             loa_lop_from = $18, loa_lop_to = $19, source_provider = $20,
             core_business_activity = $22, einvoice_status = $23, filing_frequency = $24, gst_last_updated = $25,
             lookup_timestamp = COALESCE($26::timestamptz, now()),
             raw_response = CASE WHEN $29 THEN $27::jsonb ELSE raw_response END,
             source_reference = CASE WHEN $29 THEN $28 WHEN $30 THEN source_reference ELSE NULL END,
             updated_by = $21, updated_at = now()
           WHERE gstin = $1 RETURNING id`, params);
      }
      const id = Number(row!.id);
      const pick = (f: Fields | null) => (f ? Object.fromEntries(changed.map((k) => [k, (f as Record<string, unknown>)[k]])) : undefined);
      const source = fetched
        ? `fetched from ${fetched.providerName} at ${fetched.fetchedAt}${fetched.reference ? ` (request ${fetched.reference})` : ''}`
          + `${edited.length ? `; edited before saving: ${edited.join(', ')}` : ''}`
          + `${entered.length ? `; changed by hand before saving: ${entered.join(', ')}` : ''}`
          + `${statusChosen ? `; status chosen by the user: ${next.status} (the source said "${fetched.details.statusText ?? ''}")` : ''}`
        : keepSource && before
          ? `edited by hand; source kept: ${before.sourceProvider}, last checked ${before.lookupTimestamp ?? 'never'}`
          : `source ${next.sourceProvider}`;
      await auditIn(tx, {
        actor: actorFrom(req), action: existing ? 'UPDATE' : 'CREATE', entity: 'gstin_record', entityId: id,
        entityLabel: `${body.gstin} ${next.legalName}`,
        before: pick(before), after: pick(next),
        message: existing
          ? (changed.length ? `Updated ${changed.join(', ')} (${body.replace ? 'replace' : 'merge'}); ${source}.`
            // A "keep its source" save is not a check: its check time stays where it was.
            : keepSource ? `Saved with no field changed (not a new check); source kept: ${before!.sourceProvider}, last checked ${before!.lookupTimestamp ?? 'never'}.`
              : sameFetch ? `Saved again with no field changed (not a new check); ${source}.`
                : `Re-checked; no field changed; ${source}.`)
          : `Saved; ${source}.`,
      });
      const saved = await txQueryOne<Json>(tx, `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} WHERE r.id = $1`, [id]);
      return { created: !existing, changed, rechecked: !keepSource && !sameFetch, record: formatRecordRow(saved!) };
    });

    const payload = {
      ...result.record, outcome: result.created ? 'CREATED' : result.changed.length ? 'UPDATED' : 'UNCHANGED', changedFields: result.changed,
      // Whether this save was a check (its last-checked time moved): not a "keep its source" edit, nor
      // the same fetch saved again.
      rechecked: result.rechecked,
    };
    if (result.created) sendCreated(res, payload);
    else sendOk(res, payload);
  }),
);

/** WHERE for the register's filters (shared by the list and the export, so they always agree). */
function filterWhere(f: { search?: string; status?: string; state?: string; source?: string; dateFrom?: string; dateTo?: string }): SqlBuilder {
  const b = new SqlBuilder();
  if (f.search) {
    const p = b.push(`%${f.search}%`);
    b.addRaw(`(r.gstin ILIKE ${p} OR r.legal_name ILIKE ${p} OR r.trade_name ILIKE ${p})`);
  }
  if (f.status) b.add('r.status = ?', f.status);
  if (f.source) {
    if (f.source === 'AUTO') {
      b.addRaw(`r.source_provider IN ('CLEARTAX', 'SANDBOX')`);
    } else if (f.source === 'MANUAL') {
      b.addRaw(`r.source_provider IN ('OFFICIAL_PORTAL', 'MANUAL_ENTRY')`);
    } else {
      b.add('r.source_provider = ?', f.source);
    }
  }
  if (f.state) {
    // By the GSTIN's own state code (always present) or by a state the user saved.
    const codes = /^[0-9]{2}$/.test(f.state)
      ? [f.state]
      : Object.entries(GST_STATE_CODES).filter(([, name]) => name.toLowerCase().includes(f.state!.toLowerCase())).map(([c]) => c);
    const p = b.push(`%${f.state}%`);
    const byCode = codes.length ? `left(r.gstin, 2) IN (${codes.map((c) => b.push(c)).join(', ')}) OR ` : '';
    b.addRaw(`(${byCode}r.principal_address->>'state' ILIKE ${p} OR r.state_jurisdiction->>'state' ILIKE ${p})`);
  }
  if (f.dateFrom) b.add("r.lookup_timestamp >= (?::date::timestamp AT TIME ZONE 'Asia/Kolkata')", f.dateFrom);
  if (f.dateTo) b.add("r.lookup_timestamp < ((?::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')", f.dateTo);
  return b;
}

const gstinRecordsQuerySchema = listQuerySchema.extend({
  status: z.string().trim().max(40).optional(),
  state: z.string().trim().max(80).optional(),
  source: z.string().trim().max(40).optional(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sortBy: z.enum(['lookupTimestamp', 'gstin', 'legalName', 'status']).optional(),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

router.get(
  '/records',
  requireAnyPermission(...VIEW_RIGHTS),
  validateQuery(gstinRecordsQuerySchema),
  asyncHandler(async (_req, res) => {
    const q = parsedQuery<z.infer<typeof gstinRecordsQuerySchema>>(res);
    const b = filterWhere(q);
    const total = Number((await queryOne<{ total: string }>(`SELECT COUNT(*)::text AS total ${RECORD_FROM} ${b.where()}`, b.params))?.total ?? 0);
    const limit = b.push(q.pageSize);
    const offset = b.push((q.page - 1) * q.pageSize);
    const GSTIN_SORT: Record<NonNullable<typeof q.sortBy>, string> = {
      lookupTimestamp: 'r.lookup_timestamp',
      gstin: 'r.gstin',
      legalName: 'r.legal_name',
      status: 'r.status',
    };
    const gstinOrder = `${GSTIN_SORT[q.sortBy ?? 'lookupTimestamp']} ${q.sortDir === 'asc' ? 'ASC' : 'DESC'}`;
    const rows = await query<Json>(
      `SELECT ${RECORD_COLUMNS} ${RECORD_FROM} ${b.where()} ORDER BY ${gstinOrder}, r.id DESC LIMIT ${limit} OFFSET ${offset}`,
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
const SOURCE_WORDS: Record<string, string> = {
  OFFICIAL_PORTAL: 'Official GST portal (checked by a person)', MANUAL_ENTRY: 'Entered from a document',
  CLEARTAX: 'ClearTax GST API (automatic)', SANDBOX: 'Sandbox GST API (automatic)',
};
const joinAddress = (a: Record<string, string>) =>
  a.fullAddress || [a.building, a.floor, a.street, a.locality, a.landmark, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ');
const goodsText = (g: GoodsOrService) => [g.hsn, g.description].filter(Boolean).join(' - ');

/** Excel holds at most 32,767 characters in a cell (and cuts or "repairs" a longer one). */
const CELL_MAX = 32_000;
/** A list joined into one cell; past the limit it stops, saying how many more there are and where every one is. */
function joinWithin(items: string[], sep: string, sheet: string): string {
  const all = items.join(sep);
  if (all.length <= CELL_MAX) return all;
  const kept: string[] = [];
  let length = 0;
  for (const item of items) {
    if (length + sep.length + item.length > CELL_MAX - 200) break; // room for the note
    kept.push(item);
    length += sep.length + item.length;
  }
  return `${kept.length ? `${kept.join(sep)}${sep}` : ''}… and ${items.length - kept.length} more: every one is on the "${sheet}" sheet of the Excel export.`;
}

interface Col { header: string; width: number; get: (r: RecordView) => string | number | null; date?: boolean }
const COLUMNS: Col[] = [
  { header: 'GSTIN/UIN', width: 18, get: (r) => r.gstin },
  { header: 'Registration Kind', width: 14, get: (r) => (r.kind === 'SPECIAL' ? 'Special (not PAN-based)' : r.kind === 'REGULAR' ? 'PAN-based' : '') },
  { header: 'State (from GSTIN)', width: 18, get: (r) => r.gstinState },
  { header: 'PAN (from GSTIN)', width: 13, get: (r) => r.pan ?? '' },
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
  { header: 'Nature of Core Business Activity', width: 28, get: (r) => r.coreBusinessActivity },
  { header: 'Nature of Business Activities', width: 34, get: (r) => r.natureOfBusiness.join('; ') },
  { header: 'Goods and Services (HSN/SAC - Description)', width: 36, get: (r) => joinWithin(r.goodsAndServices.map(goodsText), '; ', 'Goods and Services') },
  { header: 'e-Invoice Enabled', width: 12, get: (r) => YES_NO_WORDS[r.einvoiceStatus] ?? r.einvoiceStatus },
  { header: 'Return Filing Frequency', width: 14, get: (r) => r.filingFrequency },
  { header: 'Registration Last Updated (GST system)', width: 16, get: (r) => r.gstLastUpdated, date: true },
  { header: 'Principal Place of Business', width: 48, get: (r) => joinAddress(r.principalAddress) },
  { header: 'Principal: Building / Premises', width: 22, get: (r) => r.principalAddress.building ?? '' },
  { header: 'Principal: Floor', width: 10, get: (r) => r.principalAddress.floor ?? '' },
  { header: 'Principal: Street / Road', width: 22, get: (r) => r.principalAddress.street ?? '' },
  { header: 'Principal: Locality', width: 18, get: (r) => r.principalAddress.locality ?? '' },
  { header: 'Principal: Landmark', width: 18, get: (r) => r.principalAddress.landmark ?? '' },
  { header: 'Principal: City / Village', width: 18, get: (r) => r.principalAddress.city ?? '' },
  { header: 'Principal: District', width: 16, get: (r) => r.principalAddress.district ?? '' },
  { header: 'Principal: State', width: 16, get: (r) => r.principalAddress.state ?? '' },
  { header: 'Principal: PIN Code', width: 10, get: (r) => r.principalAddress.pincode ?? '' },
  { header: 'Principal: Latitude', width: 11, get: (r) => r.principalAddress.latitude ?? '' },
  { header: 'Principal: Longitude', width: 11, get: (r) => r.principalAddress.longitude ?? '' },
  { header: 'Principal: Nature of Business at this Place', width: 30, get: (r) => r.principalAddress.nature ?? '' },
  { header: 'State Jurisdiction (as returned)', width: 28, get: (r) => r.stateJurisdiction.text ?? '' },
  { header: 'State Jurisdiction Code', width: 12, get: (r) => r.stateJurisdiction.code ?? '' },
  { header: 'State Jurisdiction: State', width: 16, get: (r) => r.stateJurisdiction.state ?? '' },
  { header: 'State Jurisdiction: Division', width: 18, get: (r) => r.stateJurisdiction.division ?? '' },
  { header: 'State Jurisdiction: Range', width: 16, get: (r) => r.stateJurisdiction.range ?? '' },
  { header: 'State Jurisdiction: Unit/Ghatak', width: 16, get: (r) => r.stateJurisdiction.unitGhatak ?? '' },
  { header: 'Central Jurisdiction (as returned)', width: 28, get: (r) => r.centralJurisdiction.text ?? '' },
  { header: 'Central Jurisdiction Code', width: 12, get: (r) => r.centralJurisdiction.code ?? '' },
  { header: 'Central Jurisdiction: State/Authority', width: 18, get: (r) => r.centralJurisdiction.authority ?? '' },
  { header: 'Central Jurisdiction: Zone', width: 16, get: (r) => r.centralJurisdiction.zone ?? '' },
  { header: 'Central Jurisdiction: Commissionerate', width: 20, get: (r) => r.centralJurisdiction.commissionerate ?? '' },
  { header: 'Central Jurisdiction: Division', width: 16, get: (r) => r.centralJurisdiction.division ?? '' },
  { header: 'Central Jurisdiction: Range', width: 16, get: (r) => r.centralJurisdiction.range ?? '' },
  { header: 'Additional Places of Business (count)', width: 12, get: (r) => r.additionalAddresses.length },
  { header: 'Additional Places of Business', width: 60, get: (r) => joinWithin(r.additionalAddresses.map((a, i) => `${i + 1}) ${joinAddress(a)}${a.nature ? ` [${a.nature}]` : ''}`), ' | ', 'Additional Business Places') },
  { header: 'LoA/LoP Valid From', width: 14, get: (r) => r.loaLopFrom, date: true },
  { header: 'LoA/LoP Valid To', width: 14, get: (r) => r.loaLopTo, date: true },
  { header: 'Source', width: 24, get: (r) => SOURCE_WORDS[r.sourceProvider] ?? r.sourceProvider },
  { header: 'Source Request Id', width: 20, get: (r) => r.sourceReference ?? '' },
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
      { header: 'Landmark', key: 'landmark', width: 18 }, { header: 'Latitude', key: 'lat', width: 11 },
      { header: 'Longitude', key: 'lng', width: 11 }, { header: 'Nature of Business at this Place', key: 'nature', width: 30 },
    ];
    head(ws2);
    for (const r of records) {
      r.additionalAddresses.forEach((a, i) => ws2.addRow({
        gstin: r.gstin, legalName: guard(r.legalName), no: i + 1, full: guard(joinAddress(a)),
        building: guard(a.building ?? ''), floor: guard(a.floor ?? ''), street: guard(a.street ?? ''), locality: guard(a.locality ?? ''),
        city: guard(a.city ?? ''), district: guard(a.district ?? ''), state: guard(a.state ?? ''), pincode: a.pincode ?? '',
        landmark: guard(a.landmark ?? ''), lat: a.latitude ?? '', lng: a.longitude ?? '', nature: guard(a.nature ?? ''),
      }));
    }

    const wsGoods = wb.addWorksheet('Goods and Services');
    wsGoods.columns = [
      { header: 'GSTIN/UIN', key: 'gstin', width: 18 }, { header: 'Legal Name of Business', key: 'legalName', width: 30 },
      { header: 'Row No.', key: 'no', width: 8 }, { header: 'HSN/SAC', key: 'hsn', width: 10 }, { header: 'Description', key: 'description', width: 60 },
    ];
    head(wsGoods);
    let goodsRows = 0;
    for (const r of records) {
      r.goodsAndServices.forEach((g, i) => {
        goodsRows += 1;
        // The code as text, so a leading zero or an 8-digit code is kept exactly.
        wsGoods.addRow({ gstin: r.gstin, legalName: guard(r.legalName), no: i + 1, hsn: g.hsn, description: guard(g.description) });
      });
    }
    wsGoods.getColumn('hsn').numFmt = '@';

    const ws3 = wb.addWorksheet('About this export');
    ws3.columns = [{ header: 'Item', key: 'k', width: 26 }, { header: 'Value', key: 'v', width: 70 }];
    head(ws3);
    ws3.addRows([
      { k: 'Filters', v: filters },
      { k: 'Records', v: records.length },
      { k: 'Additional places of business', v: places },
      { k: 'Goods and services rows', v: goodsRows },
      { k: 'Generated (IST)', v: ist(new Date().toISOString()) },
      { k: 'Generated by', v: req.user?.employeeName ?? '' },
      { k: 'Note', v: 'Details are as recorded in the register (source and last-checked time per record). A saved record is not a live check of the GST system.' },
      { k: 'Source records', v: 'For a record saved from an automatic lookup, the source\'s original record is also kept in the register for audit; its fields are the columns of "Taxpayer Register".' },
    ]);

    await sendXlsxBuffer(res, wb, `zolex-gstin-register-${stamp}.xlsx`);
  }),
);

export default router;
