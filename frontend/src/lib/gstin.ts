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
const STATE_CODES = new Set([
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20',
  '21', '22', '23', '24', '25', '26', '27', '28', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38', '97', '99',
]);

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
  | 'AUTH_FAILED' | 'MISMATCHED_RESPONSE' | 'INVALID_REQUEST';

export type LookupOutcome =
  | {
    kind: 'FOUND'; details: FetchedDetails; provided: FetchedKey[]; missingFields: string[]; notes: string[];
    fetchedAt: string; reference: string | null; testData: boolean; lookupId: string; expiresAt: string;
  }
  | { kind: 'NOT_FOUND'; message: string }
  | { kind: 'MANUAL_ONLY'; message: string }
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
};

/** "8536 - Electrical switches" lines from HSN/SAC rows, and back (the server reads the same form). */
export function goodsLines(rows: GoodsOrService[]): string {
  return rows.map((g) => [g.hsn, g.description].filter(Boolean).join(' - ')).join('\n');
}

/**
 * The form after a fetch: the saved record's values (if any), with every field the source
 * returned laid over them. A field the source did not return keeps the saved value; one it
 * returned empty (no cancellation date, no additional place) is empty.
 */
export function overlayFetched<T extends object>(base: T, details: FetchedDetails, provided: FetchedKey[]): T {
  const from = base as Record<string, unknown>;
  const out: Record<string, unknown> = { ...from };
  for (const k of provided) {
    if (k === 'statusText') continue;
    const v = details[k];
    if (k === 'stateJurisdiction' || k === 'centralJurisdiction') out[k] = { ...(from[k] as object), ...(v as object) };
    else out[k] = v;
  }
  return out as T;
}

/** DD/MM/YYYY (the portal) or YYYY-MM-DD as YYYY-MM-DD; '' when blank or not a real date. */
export function toInputDate(v: unknown): string {
  const s = String(v ?? '').trim();
  let y = 0; let m = 0; let d = 0;
  let match = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (match) { y = +match[1]!; m = +match[2]!; d = +match[3]!; } else {
    match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
    if (!match) return '';
    d = +match[1]!; m = +match[2]!; y = +match[3]!;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export interface PortalFields {
  legalName?: string; tradeName?: string; status?: string; taxpayerType?: string; registrationDate?: string;
  constitutionOfBusiness?: string; cancellationDate?: string; natureOfBusiness?: string[];
  aadhaarAuthenticated?: string; ekycVerified?: string;
  stateJurisdiction?: Record<string, string>; centralJurisdiction?: Record<string, string>;
  principalAddress?: GstinAddress; additionalAddresses?: GstinAddress[];
}

const STATUS_WORDS: Record<string, string> = {
  ACTIVE: 'ACTIVE', CANCELLED: 'CANCELLED', CANCELED: 'CANCELLED', SUSPENDED: 'SUSPENDED', INACTIVE: 'INACTIVE', PROVISIONAL: 'PROVISIONAL',
};
const yesNo = (v: unknown): string | undefined => {
  const s = String(v ?? '').trim().toUpperCase();
  if (s === 'YES' || s === 'Y') return 'YES';
  if (s === 'NO' || s === 'N') return 'NO';
  return undefined; // "Not applicable", blank or absent: not stated, never read as No
};

/** "State - Maharashtra,Division - Pune,Range - II" -> { state, division, range } */
function jurisdiction(v: unknown, keys: Record<string, string>): Record<string, string> | undefined {
  if (v && typeof v === 'object') return v as Record<string, string>;
  const s = String(v ?? '').trim();
  if (!s) return undefined;
  const out: Record<string, string> = {};
  for (const part of s.split(',')) {
    const [rawKey, ...rest] = part.split(' - ');
    const key = keys[(rawKey ?? '').trim().toLowerCase()];
    const value = rest.join(' - ').trim();
    if (key && value) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}
function portalAddress(a: unknown): GstinAddress | undefined {
  const raw = (a && typeof a === 'object' && 'addr' in (a as object) ? (a as { addr: unknown }).addr : a) as Record<string, unknown> | undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const pick = (...k: string[]) => k.map((x) => String(raw[x] ?? '').trim()).find(Boolean) ?? '';
  const addr: GstinAddress = {
    fullAddress: pick('fullAddress'),
    building: [pick('bno', 'building'), pick('bnm')].filter(Boolean).join(', '),
    floor: pick('flno', 'floor'), street: pick('st', 'street'), locality: pick('loc', 'locality'),
    city: pick('city'), district: pick('dst', 'district'), state: pick('stcd', 'state'), pincode: pick('pncd', 'pincode'),
  };
  const cleaned = Object.fromEntries(Object.entries(addr).filter(([, v]) => v)) as GstinAddress;
  return Object.keys(cleaned).length ? cleaned : undefined;
}

/**
 * Reads details copied from the GST portal's taxpayer search (its JSON: lgnm, tradeNam, sts,
 * dty, rgdt, ctb, cxdt, nba, pradr, adadr, stj, ctj) or from this register's own export
 * (camelCase). Returns only the fields that were present, and the labels of those that were not.
 */
export function readPortalDetails(text: string): { fields: PortalFields; missing: string[] } {
  const p = JSON.parse(text) as Record<string, unknown>;
  const str = (...k: string[]) => k.map((x) => String(p[x] ?? '').trim()).find(Boolean);
  const fields: PortalFields = {};
  const set = <K extends keyof PortalFields>(k: K, v: PortalFields[K] | undefined) => {
    if (v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0)) fields[k] = v;
  };
  set('legalName', str('lgnm', 'legalName'));
  set('tradeName', str('tradeNam', 'tradeName'));
  set('status', STATUS_WORDS[(str('sts', 'status') ?? '').toUpperCase()]);
  set('taxpayerType', str('dty', 'taxpayerType'));
  set('registrationDate', toInputDate(str('rgdt', 'registrationDate')) || undefined);
  set('constitutionOfBusiness', str('ctb', 'constitutionOfBusiness'));
  set('cancellationDate', toInputDate(str('cxdt', 'cancellationDate')) || undefined);
  const nba = p.nba ?? p.natureOfBusiness;
  set('natureOfBusiness', Array.isArray(nba) ? nba.map(String).map((s) => s.trim()).filter(Boolean) : undefined);
  set('aadhaarAuthenticated', yesNo(p.adhrVFlag ?? p.aadhaarAuthenticated));
  set('ekycVerified', yesNo(p.ekycVFlag ?? p.ekycVerified));
  set('stateJurisdiction', jurisdiction(p.stj ?? p.stateJurisdiction, { state: 'state', division: 'division', range: 'range', ghatak: 'unitGhatak', unit: 'unitGhatak', 'unit/ghatak': 'unitGhatak' }));
  set('centralJurisdiction', jurisdiction(p.ctj ?? p.centralJurisdiction, { state: 'authority', authority: 'authority', zone: 'zone', commissionerate: 'commissionerate', division: 'division', range: 'range' }));
  set('principalAddress', portalAddress(p.pradr ?? p.principalAddress));
  const ad = p.adadr ?? p.additionalAddresses;
  set('additionalAddresses', Array.isArray(ad) ? ad.map(portalAddress).filter((a): a is GstinAddress => Boolean(a)) : undefined);

  const LABELS: Record<keyof PortalFields, string> = {
    legalName: 'Legal Name', tradeName: 'Trade Name', status: 'Status', taxpayerType: 'Taxpayer Type',
    registrationDate: 'Registration Date', constitutionOfBusiness: 'Constitution', cancellationDate: 'Cancellation Date',
    natureOfBusiness: 'Nature of Business', aadhaarAuthenticated: 'Aadhaar Authenticated', ekycVerified: 'e-KYC Verified',
    stateJurisdiction: 'State Jurisdiction', centralJurisdiction: 'Central Jurisdiction',
    principalAddress: 'Principal Place of Business', additionalAddresses: 'Additional Places of Business',
  };
  const missing = (Object.keys(LABELS) as (keyof PortalFields)[]).filter((k) => !(k in fields)).map((k) => LABELS[k]);
  return { fields, missing };
}
