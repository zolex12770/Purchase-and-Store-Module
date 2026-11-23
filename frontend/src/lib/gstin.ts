/**
 * GSTIN / UIN rules for the GSTIN Lookup screen: the same format check as the server
 * (backend/src/modules/gstin/gstin.ts) so a mistyped number is caught before it is sent, the
 * shape of a provider's answer (automatic lookup), and the reading of details copied from the
 * GST portal (the manual fallback).
 *
 * A format check is not a registration check: only the GST system (through a configured
 * provider, or the portal read by a person) can say whether a GSTIN is registered and active.
 */

const CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export const GST_STATE_CODES: Record<string, string> = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan',
  '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh',
  '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura',
  '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
  '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '25': 'Daman and Diu', '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra', '28': 'Andhra Pradesh (Old)', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh',
  '38': 'Ladakh', '97': 'Other Territory', '99': 'Centre Jurisdiction',
};

const STATE_CODES = new Set(Object.keys(GST_STATE_CODES));

export function stateNameFromCode(code: string): string {
  return GST_STATE_CODES[code] ?? code;
}

export function normalizeGstin(input: string): string {
  return input.replace(/\s+/g, '').toUpperCase();
}

/** The 15th character: base-36 checksum of the first 14 (odd positions x1, even x2). */
export function gstinCheckCharacter(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = CHARSET.indexOf(first14[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARSET[(36 - (sum % 36)) % 36]!;
}

/** null when the number is well formed; otherwise what is wrong, in plain words. */
export function gstinProblem(input: string): string | null {
  const g = normalizeGstin(input);
  if (!g) return 'Type the 15-character GSTIN or UIN.';
  if (/[^0-9A-Z]/.test(g)) return 'A GSTIN has only letters and digits.';
  if (g.length !== 15) return `A GSTIN has 15 characters; this one has ${g.length}.`;
  if (!STATE_CODES.has(g.slice(0, 2))) return `The first two digits (${g.slice(0, 2)}) are not a GST state code.`;
  if (gstinCheckCharacter(g.slice(0, 14)) !== g[14]) {
    return 'The last character does not match the rest of the number, so a character is probably mistyped.';
  }
  return null;
}

export const GSTIN_STATUS_OPTIONS = [
  { value: 'ACTIVE', label: 'Active' },
  { value: 'CANCELLED', label: 'Cancelled' },
  { value: 'SUSPENDED', label: 'Suspended' },
  { value: 'INACTIVE', label: 'Inactive' },
  { value: 'PROVISIONAL', label: 'Provisional' },
] as const;

export const YES_NO_OPTIONS = [
  { value: 'NOT_AVAILABLE', label: 'Not shown / not available' },
  { value: 'YES', label: 'Yes' },
  { value: 'NO', label: 'No' },
] as const;

/** Taxpayer types the portal shows (suggestions only; the field takes what the portal says). */
export const TAXPAYER_TYPES = [
  'Regular', 'Composition', 'Input Service Distributor (ISD)', 'Casual Taxable Person', 'SEZ Unit', 'SEZ Developer',
  'Non Resident Taxable Person', 'Tax Deductor', 'Tax Collector (Electronic Commerce Operator)', 'UN Body', 'Embassy',
  'OIDAR', 'Other Notified Person',
];

export function statusLabel(status: string): string {
  return GSTIN_STATUS_OPTIONS.find((o) => o.value === status)?.label ?? status;
}
export function statusTone(status: string): 'success' | 'danger' | 'warning' | 'neutral' {
  if (status === 'ACTIVE') return 'success';
  if (status === 'CANCELLED') return 'danger';
  if (status === 'SUSPENDED') return 'warning';
  return 'neutral';
}

export interface GstinAddress {
  fullAddress?: string; building?: string; floor?: string; street?: string; locality?: string;
  city?: string; district?: string; state?: string; pincode?: string;
  landmark?: string; latitude?: string; longitude?: string;
  /** Nature of business at this place, as the source wrote it. */
  nature?: string;
}
export const ADDRESS_PARTS: { key: keyof GstinAddress; label: string }[] = [
  { key: 'building', label: 'Building / Premises' }, { key: 'floor', label: 'Floor' },
  { key: 'street', label: 'Street / Road' }, { key: 'locality', label: 'Locality' },
  { key: 'landmark', label: 'Landmark' },
  { key: 'city', label: 'City / Village' }, { key: 'district', label: 'District' },
  { key: 'state', label: 'State' }, { key: 'pincode', label: 'PIN Code' },
  { key: 'nature', label: 'Nature of business at this place' },
];
export function formatAddress(a?: GstinAddress | null): string {
  if (!a) return '';
  return a.fullAddress || [a.building, a.floor, a.street, a.locality, a.landmark, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ');
}

/* ── Automatic lookup (a provider's answer) ─────────────────────────────────── */

/** Shown for a field the source did not return; never a guessed value. */
export const NOT_PROVIDED = 'Not provided by source';

export interface Jurisdiction {
  state?: string; division?: string; range?: string; unitGhatak?: string;
  authority?: string; zone?: string; commissionerate?: string;
  /** The jurisdiction exactly as the source returned it, and its code. */
  text?: string; code?: string;
}
export interface GoodsOrService { hsn: string; description: string }

/** What a provider returned (only the fields it returned are present). */
export interface FetchedDetails {
  legalName?: string; tradeName?: string; registrationDate?: string | null; constitutionOfBusiness?: string;
  status?: string; statusText?: string; taxpayerType?: string; cancellationDate?: string | null;
  aadhaarAuthenticated?: 'YES' | 'NO'; ekycVerified?: 'YES' | 'NO'; coreBusinessActivity?: string;
  natureOfBusiness?: string[]; goodsAndServices?: GoodsOrService[]; additionalTradeNames?: string[];
  stateJurisdiction?: Jurisdiction; centralJurisdiction?: Jurisdiction;
  principalAddress?: GstinAddress; additionalAddresses?: GstinAddress[];
  loaLopFrom?: string | null; loaLopTo?: string | null;
  einvoiceStatus?: 'YES' | 'NO'; filingFrequency?: string; gstLastUpdated?: string | null;
}
export type FetchedKey = keyof FetchedDetails;

export type LookupErrorCode =
  | 'TIMEOUT' | 'RATE_LIMITED' | 'SOURCE_UNAVAILABLE' | 'INCOMPLETE_RESPONSE'
  | 'AUTH_FAILED' | 'MISMATCHED_RESPONSE' | 'INVALID_REQUEST' | 'PROVIDER_MISCONFIGURED';

export type LookupOutcome =
  | {
    kind: 'FOUND'; details: FetchedDetails; provided: FetchedKey[]; missingFields: string[]; notes: string[];
    fetchedAt: string; reference: string | null; testData: boolean; lookupId: string; expiresAt: string;
  }
  | { kind: 'NOT_FOUND'; message: string }
  | { kind: 'MANUAL_ONLY'; message: string }
  /** A provider is connected, but automatic lookup is only for users who can add or edit suppliers. */
  | { kind: 'NOT_PERMITTED'; message: string }
  | { kind: 'ERROR'; code: LookupErrorCode; message: string };

/** A heading for each failure; the server's message says what happened and what to do. */
export const LOOKUP_ERROR_TITLES: Record<LookupErrorCode, string> = {
  TIMEOUT: 'The source did not answer in time',
  RATE_LIMITED: 'Too many lookups right now',
  SOURCE_UNAVAILABLE: 'The source is not available',
  INCOMPLETE_RESPONSE: 'The source gave an incomplete answer',
  AUTH_FAILED: 'The source refused this server\'s credentials',
  MISMATCHED_RESPONSE: 'The source answered about a different GSTIN',
  INVALID_REQUEST: 'The source refused the request',
  PROVIDER_MISCONFIGURED: 'The provider connection is set up wrongly',
};

/* ── Connecting a provider (GET /gstin/provider, POST /gstin/provider/check) ─── */

export type VerificationState = 'CONNECTED' | 'NOT_CONNECTED' | 'CONNECTION_ERROR' | 'NOT_VERIFIED';

export interface GstinSummary {
  totalRecords: number;
  autoFetchedCount: number;
  manualEntryCount: number;
  activeCount: number;
  flaggedCount: number;
}

/** Where automatic lookup stands. Setting NAMES only; the keys never leave the server. */
export interface ProviderInfo {
  connected: boolean;
  verificationState?: VerificationState;
  lastTestedAt?: string | null;
  lastError?: string | null;
  provider: string;
  providerName: string;
  /** The provider GST_API_PROVIDER names (its code), 'UNKNOWN' for a name this build has no connector for, or null. */
  chosen: string | null;
  environment: 'LIVE' | 'TEST' | null;
  missing: string[];
  note: string | null;
  isAdmin: boolean;
  /** Administrators only: the server file the keys go in. */
  settingsFile: string | null;
  restartNeeded: boolean;
}
export type ConnectionCheckResult =
  | { ok: true; environment: 'LIVE' | 'TEST'; message: string; provider?: string; providerName?: string; verificationState?: VerificationState }
  | { ok: false; code: string; message: string; missing?: string[]; verificationState?: VerificationState };

/** The truthful status shown next to the page title. */
export function providerBadge(info: ProviderInfo | null | undefined): { tone: 'success' | 'warning' | 'danger' | 'neutral'; label: string } {
  // Still loading: say so, never "Not Connected" before the server has answered.
  if (!info) return { tone: 'neutral', label: 'Checking…' };
  const vs = info.verificationState ?? (info.connected ? 'CONNECTED' : 'NOT_CONNECTED');
  if (vs === 'CONNECTED') {
    return { tone: 'success', label: `Connected · ${info.providerName}${info.environment === 'TEST' ? ' (Test Keys)' : ''}` };
  }
  if (vs === 'CONNECTION_ERROR') {
    return { tone: 'danger', label: 'Connection Error' };
  }
  if (vs === 'NOT_VERIFIED') {
    return { tone: 'warning', label: `Not Verified · ${info.providerName}` };
  }
  return { tone: 'neutral', label: 'Not Connected' };
}

/** The lines an administrator adds to the server's settings file (placeholders, never values). */
export const PROVIDER_SETUP_LINES: Record<'CLEARTAX' | 'SANDBOX', string[]> = {
  CLEARTAX: [
    'GST_API_PROVIDER=CLEARTAX',
    'CLEARTAX_TAXABLE_ENTITY_ID=<taxable entity id of your GSTIN in Clear>',
    'CLEARTAX_CLIENT_SECRET=<client secret of the API client>',
  ],
  SANDBOX: [
    'GST_API_PROVIDER=SANDBOX',
    'SANDBOX_API_KEY=<live API key, starts with key_live_>',
    'SANDBOX_API_SECRET=<live API secret>',
  ],
};

/** "8536 - Electrical switches" lines from HSN/SAC rows, and back (the server reads the same form). */
export function goodsLines(rows: GoodsOrService[]): string {
  return rows.map((g) => [g.hsn, g.description].filter(Boolean).join(' - ')).join('\n');
}

/**
 * A known change of office (the same rule as the server's merge). When both jurisdictions carry a
 * code, the codes decide (the portal and a provider word the same office differently); otherwise both
 * must carry a text as returned by a source, and the texts differ. A text or code on one side only
 * says nothing about the office; parts typed by hand are never judged stale.
 */
export function jurisdictionOfficeChanged(saved?: Jurisdiction | null, returned?: Jurisdiction | null): boolean {
  const a = saved ?? {}; const b = returned ?? {};
  return a.code && b.code ? a.code !== b.code : Boolean(a.text && b.text && a.text !== b.text);
}

/**
 * The form after a fetch: the saved record's values (if any), with every field the source
 * returned laid over them. A field the source did not return keeps the saved value; one it
 * returned empty (no cancellation date, no additional place) is empty. A status word the register
 * does not know leaves the status EMPTY, so the user must choose it (never the old saved status).
 */
export function overlayFetched<T extends object>(base: T, details: FetchedDetails, provided: FetchedKey[]): T {
  const from = base as Record<string, unknown>;
  const out: Record<string, unknown> = { ...from };
  for (const k of provided) {
    if (k === 'statusText') {
      if (!provided.includes('status')) out.status = '';
      continue;
    }
    const v = details[k];
    if (k === 'stateJurisdiction' || k === 'centralJurisdiction') {
      out[k] = jurisdictionOfficeChanged(from[k] as Jurisdiction, v as Jurisdiction) ? v : { ...(from[k] as object), ...(v as object) };
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/**
 * DD/MM/YYYY (the portal), DD/Mon/YYYY (ClearTax's "21/Sep/2020") or YYYY-MM-DD as YYYY-MM-DD; ''
 * when blank or not a real date (the server's toIsoDate reads the same forms).
 */
export function toInputDate(v: unknown): string {
  const s = String(v ?? '').trim();
  let y = 0; let m = 0; let d = 0;
  let match = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (match) { y = +match[1]!; m = +match[2]!; d = +match[3]!; } else if ((match = /^(\d{1,2})[/-]([A-Za-z]{3})[/-](\d{4})$/.exec(s))) {
    m = MONTHS.indexOf(match[2]!.toLowerCase()) + 1;
    if (m === 0) return '';
    d = +match[1]!; y = +match[3]!;
  } else {
    match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
    if (!match) return '';
    d = +match[1]!; m = +match[2]!; y = +match[3]!;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * The form fields a paste fills. A key that is present with an empty value ('' or []) is the
 * source saying "none" and clears the form's value; a key that is absent was not stated.
 */
export interface PortalFields {
  legalName?: string; tradeName?: string; status?: string; taxpayerType?: string; registrationDate?: string;
  constitutionOfBusiness?: string; cancellationDate?: string; natureOfBusiness?: string[];
  aadhaarAuthenticated?: string; ekycVerified?: string; coreBusinessActivity?: string;
  einvoiceStatus?: string; filingFrequency?: string; gstLastUpdated?: string;
  stateJurisdiction?: Jurisdiction; centralJurisdiction?: Jurisdiction;
  principalAddress?: GstinAddress; additionalAddresses?: GstinAddress[];
}

const STATUS_WORDS: Record<string, string> = {
  ACTIVE: 'ACTIVE', CANCELLED: 'CANCELLED', CANCELED: 'CANCELLED', SUSPENDED: 'SUSPENDED', INACTIVE: 'INACTIVE', PROVISIONAL: 'PROVISIONAL',
};
/** "Active", "Cancelled suo-moto", "Cancelled on application of Taxpayer" -> the register's status (as the server maps it). */
export function statusFromText(text: string): string | undefined {
  const m = /^(active|cancelled|canceled|suspended|inactive|provisional)\b/i.exec(text.trim());
  return m ? STATUS_WORDS[m[1]!.toUpperCase()] : undefined;
}
/** "NA", "N/A", "Not applicable" or a dash: the source's way of saying "not stated" (read as the server does). */
const NOT_STATED = /^(n\.?\s?a\.?|n\/a|not applicable|-+)$/i;
/** A value as text, whitespace collapsed; '' for blank and for a "not stated" placeholder. */
const stated = (v: unknown): string => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return NOT_STATED.test(s) ? '' : s;
};
const yesNo = (v: unknown): string | undefined => {
  const s = String(v ?? '').trim().toUpperCase();
  if (s === 'YES' || s === 'Y') return 'YES';
  if (s === 'NO' || s === 'N') return 'NO';
  return undefined; // "Not applicable", blank or absent: not stated, never read as No
};

/** A "not stated" placeholder (not a blank: a blank value is the source saying "none"). */
const isPlaceholder = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '' && stated(v) === '';
const uniq = (a: string[]) => [...new Set(a.filter(Boolean))];
/** A list sent as an array or as one comma-separated text, placeholders dropped. */
const listOf = (v: unknown): string[] => (Array.isArray(v) ? uniq(v.map(stated)) : uniq(stated(v).split(',').map(stated)));

const STATE_LABELS: Record<string, keyof Jurisdiction> = {
  state: 'state', division: 'division', range: 'range', unit: 'unitGhatak', ghatak: 'unitGhatak', 'unit/ghatak': 'unitGhatak',
};
const CENTRAL_LABELS: Record<string, keyof Jurisdiction> = {
  state: 'authority', authority: 'authority', zone: 'zone', commissionerate: 'commissionerate', division: 'division', range: 'range',
};
const LABELLED = /^\s*([A-Za-z][A-Za-z /]{1,40}?)\s+-\s+(.+)$/;
/**
 * A jurisdiction read as the server reads it (gstn-payload.ts readJurisdiction): the text as returned
 * and its code are kept, and "Division - DGSTO-4, Bengaluru,Range - II" splits only before a label,
 * so a comma inside a value stays. The register's own export sends the object itself.
 */
function jurisdiction(textIn: unknown, codeIn: unknown, labels: Record<string, keyof Jurisdiction>): Jurisdiction | undefined {
  if (textIn && typeof textIn === 'object') {
    const o = Object.fromEntries(Object.entries(textIn as Record<string, unknown>).map(([k, v]) => [k, stated(v)]).filter(([, v]) => v)) as Jurisdiction;
    return Object.keys(o).length ? o : undefined;
  }
  const text = stated(textIn);
  const code = stated(codeIn);
  const out: Jurisdiction = {};
  if (text) out.text = text;
  if (code) out.code = code;
  for (const part of text.split(/,(?=\s*[A-Za-z][A-Za-z /]{1,40}\s+-\s)/)) {
    const m = LABELLED.exec(part);
    if (!m) continue;
    const key = labels[m[1]!.trim().toLowerCase()];
    if (key && !out[key]) out[key] = m[2]!.trim();
  }
  return Object.keys(out).length ? out : undefined;
}
/** One place of business ({ addr: {...}, ntr } or the address itself), read as the server reads it. */
function portalAddress(a: unknown): GstinAddress | undefined {
  const outer = a && typeof a === 'object' ? a as Record<string, unknown> : undefined;
  const raw = (outer && outer.addr && typeof outer.addr === 'object' ? outer.addr : outer) as Record<string, unknown> | undefined;
  if (!raw) return undefined;
  const pick = (...k: string[]) => k.map((x) => stated(raw[x])).find(Boolean) ?? '';
  const nature = outer?.ntr !== undefined ? listOf(outer.ntr).join(', ') : pick('nature');
  const addr: GstinAddress = {
    fullAddress: pick('fullAddress'),
    building: uniq([pick('bno', 'building'), pick('bnm')]).join(', '),
    floor: pick('flno', 'floor'), street: pick('st', 'street'),
    locality: uniq([pick('loc'), pick('locality')]).join(', '),
    city: pick('city'), district: pick('dst', 'district'), state: pick('stcd', 'state'), pincode: pick('pncd', 'pincode'),
    landmark: pick('landMark', 'landmark'), latitude: pick('lt', 'latitude'), longitude: pick('lg', 'longitude'), nature,
  };
  const cleaned = Object.fromEntries(Object.entries(addr).filter(([, v]) => v)) as GstinAddress;
  return Object.keys(cleaned).length ? cleaned : undefined;
}

const PASTE_LABELS: Record<keyof PortalFields, string> = {
  legalName: 'Legal Name', tradeName: 'Trade Name', status: 'Status', taxpayerType: 'Taxpayer Type',
  registrationDate: 'Registration Date', constitutionOfBusiness: 'Constitution', cancellationDate: 'Cancellation Date',
  natureOfBusiness: 'Nature of Business', aadhaarAuthenticated: 'Aadhaar Authenticated', ekycVerified: 'e-KYC Verified',
  coreBusinessActivity: 'Nature of Core Business Activity', einvoiceStatus: 'e-Invoice Enabled',
  filingFrequency: 'Return Filing Frequency', gstLastUpdated: 'Registration Last Updated',
  stateJurisdiction: 'State Jurisdiction', centralJurisdiction: 'Central Jurisdiction',
  principalAddress: 'Principal Place of Business', additionalAddresses: 'Additional Places of Business',
};

/** readPortalDetails' error when the pasted JSON holds no detail it can use. */
export const NOTHING_READABLE = 'no readable taxpayer details';

/**
 * Reads details copied from the GST portal's taxpayer search (its JSON: gstin, lgnm, tradeNam, sts,
 * dty, rgdt, ctb, cxdt, nba, ntcrbs, einvoiceStatus, filingFreq, lstupdt, pradr, adadr, stj/stjCd,
 * ctj/ctjCd) or from this register's own export (camelCase), by the server's rules for the same record
 * (gstn-payload.ts): "NA" and the like say nothing (the form keeps its value), a literally empty value
 * says "none" (the form's value is cleared), a status is read by its first word ("Cancelled suo-moto"
 * is Cancelled), a blank cancellation date means "not cancelled" unless the status is cancelled.
 * Returns the GSTIN the record is about (when it names one), the fields, the labels of those not in
 * it, and notes on what was in it but could not be used. Throws for text that is not JSON, and
 * NOTHING_READABLE for JSON without one usable detail.
 */
export function readPortalDetails(text: string): { gstin?: string; fields: PortalFields; missing: string[]; notes: string[]; unknownStatus?: string } {
  let p = JSON.parse(text) as Record<string, unknown>;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('not a taxpayer record');
  // A provider's whole answer ({ data: { data: {...} } } or { data: {...} }): its record.
  for (let i = 0; i < 2 && !('lgnm' in p || 'legalName' in p || 'gstin' in p) && p.data && typeof p.data === 'object'; i += 1) p = p.data as Record<string, unknown>;
  const has = (...k: string[]) => k.some((x) => x in p);
  const first = (...k: string[]) => p[k.find((x) => x in p) ?? ''];
  const fields: PortalFields = {};
  const notes: string[] = [];
  const text1 = (k: keyof PortalFields, ...keys: string[]) => { const v = stated(first(...keys)); if (v) (fields as Record<string, unknown>)[k] = v; };
  const date = (k: keyof PortalFields, label: string, ...keys: string[]) => {
    const raw = stated(first(...keys));
    if (!raw) return;
    const iso = toInputDate(raw);
    if (iso) (fields as Record<string, unknown>)[k] = iso;
    else notes.push(`The pasted ${label} "${raw}" is not a date, so it was left out.`);
  };

  const gstin = normalizeGstin(String(first('gstin', 'gstinUin') ?? ''));
  text1('legalName', 'lgnm', 'legalName');
  if (has('tradeNam', 'tradeName') && !isPlaceholder(first('tradeNam', 'tradeName'))) fields.tradeName = stated(first('tradeNam', 'tradeName'));
  // The portal's `sts`; a camelCase `status` only in the register's own record (it always has legalName).
  // Another JSON's "status" ("error", "success", 500) is not a registration status.
  const rawStatus = 'sts' in p ? p.sts : 'legalName' in p ? p.status : undefined;
  const statusText = typeof rawStatus === 'string' ? stated(rawStatus) : '';
  const status = statusFromText(statusText);
  if (status) fields.status = status;
  const unknownStatus = statusText && !status ? statusText : undefined;
  if (unknownStatus) notes.push(`The pasted status "${unknownStatus}" is not one the register knows: choose the status.`);
  text1('taxpayerType', 'dty', 'taxpayerType');
  date('registrationDate', 'registration date', 'rgdt', 'registrationDate');
  text1('constitutionOfBusiness', 'ctb', 'constitutionOfBusiness');
  if (has('cxdt', 'canclDt', 'cancellationDate')) {
    if (stated(first('cxdt', 'canclDt', 'cancellationDate'))) date('cancellationDate', 'cancellation date', 'cxdt', 'canclDt', 'cancellationDate');
    // Blank or "NA": not cancelled — unless the record says it is cancelled; then the date is just not stated.
    else if (status === 'CANCELLED') notes.push('The pasted details say the GSTIN is cancelled but give no cancellation date.');
    else fields.cancellationDate = '';
  }
  if (has('nba', 'natureOfBusiness')) {
    const v = first('nba', 'natureOfBusiness');
    const onlyPlaceholders = Array.isArray(v) ? v.length > 0 && v.every(isPlaceholder) : isPlaceholder(v);
    if (!onlyPlaceholders) fields.natureOfBusiness = listOf(v);
  }
  text1('coreBusinessActivity', 'ntcrbs', 'coreBusinessActivity');
  const yn = (k: keyof PortalFields, ...keys: string[]) => { const v = yesNo(first(...keys)); if (v) (fields as Record<string, unknown>)[k] = v; };
  yn('aadhaarAuthenticated', 'adhrVFlag', 'aadhaarAuthenticated');
  yn('ekycVerified', 'ekycVFlag', 'ekycVerified');
  yn('einvoiceStatus', 'einvoiceStatus');
  text1('filingFrequency', 'filingFreq', 'filingFrequency');
  date('gstLastUpdated', 'last-updated date', 'lstupdt', 'lastUpdated', 'gstLastUpdated');
  const stj = jurisdiction(first('stj', 'stateJurisdiction'), p.stjCd, STATE_LABELS);
  if (stj) fields.stateJurisdiction = stj;
  const ctj = jurisdiction(first('ctj', 'centralJurisdiction'), p.ctjCd, CENTRAL_LABELS);
  if (ctj) fields.centralJurisdiction = ctj;
  const principal = portalAddress(first('pradr', 'principalAddress'));
  if (principal) fields.principalAddress = principal;
  const ad = first('adadr', 'additionalAddresses');
  if (Array.isArray(ad)) {
    const places = ad.map(portalAddress);
    const read = places.filter((a): a is GstinAddress => Boolean(a));
    // An empty list says there are none; one with an entry that has nothing readable ("NA"
    // everywhere) is not a full list, so the form's places stay as they are.
    if (read.length === ad.length) fields.additionalAddresses = read;
    else notes.push(`${ad.length - read.length} of the ${ad.length} pasted additional places had no details, so the places were left as they are; add them by hand.`);
  }

  // Not one detail with a value (another shape, such as a website's own wrapper or an error body;
  // placeholders, "none" values or an unknown status only): never read as a check on the portal.
  const statesSomething = Object.values(fields).some((v) => (Array.isArray(v) ? v.length > 0 : typeof v === 'string' ? v !== '' : v != null));
  if (!statesSomething) throw new Error(NOTHING_READABLE);
  const missing = (Object.keys(PASTE_LABELS) as (keyof PortalFields)[])
    .filter((k) => !(k in fields) && !(k === 'status' && unknownStatus)).map((k) => PASTE_LABELS[k]);
  return { ...(gstin ? { gstin } : {}), fields, missing, notes, ...(unknownStatus ? { unknownStatus } : {}) };
}
