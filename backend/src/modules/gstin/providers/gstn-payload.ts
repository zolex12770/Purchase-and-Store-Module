/**
 * Reads the GSTN "Search Taxpayer" record (the public search every GST Suvidha Provider passes
 * on, and ClearTax's "Get Taxpayer Profile") into the register's fields.
 *
 * Keys, per GSTN's v1.3 schema as published by Sandbox and ClearTax's API reference:
 *   gstin, lgnm, tradeNam, rgdt, ctb, sts, dty, cxdt (canclDt), nba[], stj, stjCd, ctj, ctjCd,
 *   lstupdt (lastUpdated), einvoiceStatus, filingFreq,
 *   pradr / adadr[]: { addr: { bnm, bno, flno, st, loc, locality, landMark, city, dst, stcd, pncd, lt, lg }, ntr }
 * Keys the portal's own screen uses (adhrVFlag, ekycVFlag, ntcrbs) are read too, if a source
 * ever returns them; no documented API does today.
 *
 * Only what the source returned is carried; everything else is named in missingFields and shows
 * as "Not provided by source". Nothing is defaulted: no assumed status, type, Yes/No or address.
 */
import { normalizeGstin, toIsoDate, GSTIN_STATUSES, type GstinStatus } from '../gstin.js';
import {
  DETAIL_LABELS, type DetailKey, type GstinAddress, type Jurisdiction, type TaxpayerDetails, type LookupErrorCode,
} from '../taxpayer.js';

export type NormalizedPayload =
  | { ok: true; details: Partial<TaxpayerDetails>; provided: DetailKey[]; missingFields: string[]; notes: string[]; raw: Record<string, unknown> }
  | { ok: false; code: Extract<LookupErrorCode, 'INCOMPLETE_RESPONSE' | 'MISMATCHED_RESPONSE'>; message: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '');
const uniq = (a: string[]) => [...new Set(a.filter(Boolean))];

const STATUS_WORDS: Record<string, GstinStatus> = {
  ACTIVE: 'ACTIVE', CANCELLED: 'CANCELLED', CANCELED: 'CANCELLED', SUSPENDED: 'SUSPENDED',
  INACTIVE: 'INACTIVE', PROVISIONAL: 'PROVISIONAL',
};
const yesNo = (v: unknown): 'YES' | 'NO' | undefined => {
  const s = str(v).toUpperCase();
  if (s === 'YES' || s === 'Y') return 'YES';
  if (s === 'NO' || s === 'N') return 'NO';
  return undefined; // "NA", blank or absent: not stated, never read as No
};
/** A list the source sends as an array or as one comma-separated text. */
const listOf = (v: unknown): string[] | undefined => {
  if (Array.isArray(v)) return uniq(v.map(str));
  const s = str(v);
  return s ? uniq(s.split(',').map((x) => x.trim())) : undefined;
};

const STATE_LABELS: Record<string, keyof Jurisdiction> = {
  state: 'state', division: 'division', range: 'range', unit: 'unitGhatak', ghatak: 'unitGhatak', 'unit/ghatak': 'unitGhatak',
};
const CENTRAL_LABELS: Record<string, keyof Jurisdiction> = {
  state: 'authority', authority: 'authority', zone: 'zone', commissionerate: 'commissionerate', division: 'division', range: 'range',
};
const LABELLED = /^\s*([A-Za-z][A-Za-z /]{1,40}?)\s+-\s+(.+)$/;

/**
 * "Commissionerate - BHIWANDI,Division - DIVISION IV,Range - RANGE-I" gives its labelled parts;
 * "Ghatak 5 (Ahmedabad)" (what most providers return) gives none. The text as returned and the
 * code are always kept, so a label this screen does not know (Circle, Ward, Charge) stays visible.
 */
export function readJurisdiction(textIn: unknown, codeIn: unknown, labels: Record<string, keyof Jurisdiction>): Jurisdiction {
  const text = str(textIn);
  const code = str(codeIn);
  const out: Jurisdiction = {};
  if (text) out.text = text;
  if (code) out.code = code;
  for (const part of text.split(/,(?=\s*[A-Za-z][A-Za-z /]{1,40}\s+-\s)/)) {
    const m = LABELLED.exec(part);
    if (!m) continue;
    const key = labels[m[1]!.trim().toLowerCase()];
    if (key && !out[key]) out[key] = m[2]!.trim();
  }
  return out;
}

/** One place of business: { addr: {...}, ntr } (or the address object itself). */
export function readAddress(input: unknown, notes: string[], label: string): GstinAddress | undefined {
  if (!isObj(input)) return undefined;
  const a = isObj(input.addr) ? input.addr : input;
  const s = (k: string) => str(a[k]);
  const pin = s('pncd');
  if (pin && !/^[1-9][0-9]{5}$/.test(pin)) notes.push(`${label}: the source's PIN code "${pin}" is not 6 digits, so it was left out.`);
  const ntr = listOf(input.ntr);
  const out: GstinAddress = {
    building: uniq([s('bno'), s('bnm')]).join(', '),
    floor: s('flno'), street: s('st'),
    locality: uniq([s('loc'), s('locality')]).join(', '),
    city: s('city'), district: s('dst'), state: s('stcd'),
    pincode: /^[1-9][0-9]{5}$/.test(pin) ? pin : '',
    landmark: s('landMark'), latitude: s('lt'), longitude: s('lg'),
    nature: ntr?.join(', ') ?? '',
  };
  const cleaned = Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as GstinAddress;
  return Object.keys(cleaned).length ? cleaned : undefined;
}

function readDate(v: unknown, label: string, notes: string[]): { value: string | null } | undefined {
  if (v === undefined || v === null) return undefined;
  const iso = toIsoDate(v);
  if (iso === undefined) { notes.push(`${label}: the source's value "${str(v)}" is not a date, so it was left out.`); return undefined; }
  return { value: iso };
}

/**
 * The register's fields from one GSTN record. `requested` is the GSTIN that was searched: a record
 * about another GSTIN (or about none) is refused, never shown against the search.
 */
export function readGstnPayload(requested: string, payload: unknown, sourceName: string): NormalizedPayload {
  if (!isObj(payload)) {
    return { ok: false, code: 'INCOMPLETE_RESPONSE', message: `${sourceName} answered without taxpayer details.` };
  }
  const p = payload;
  const returnedGstin = normalizeGstin(p.gstin);
  if (!returnedGstin) {
    return { ok: false, code: 'INCOMPLETE_RESPONSE', message: `${sourceName} answered without saying which GSTIN it describes, so the answer was not used.` };
  }
  if (returnedGstin !== requested) {
    return { ok: false, code: 'MISMATCHED_RESPONSE', message: `${sourceName} answered about ${returnedGstin}, not ${requested}, so the answer was not used.` };
  }

  const notes: string[] = [];
  const d: Partial<TaxpayerDetails> = {};
  const provided = new Set<DetailKey>();
  const put = <K extends DetailKey>(k: K, v: TaxpayerDetails[K] | undefined) => {
    if (v === undefined) return;
    d[k] = v;
    provided.add(k);
  };

  put('legalName', str(p.lgnm) || undefined);
  if ('tradeNam' in p) put('tradeName', str(p.tradeNam));
  put('constitutionOfBusiness', str(p.ctb) || undefined);
  put('taxpayerType', str(p.dty) || undefined);

  const statusText = str(p.sts);
  if (statusText) {
    put('statusText', statusText);
    const mapped = STATUS_WORDS[statusText.toUpperCase()];
    if (mapped && (GSTIN_STATUSES as readonly string[]).includes(mapped)) put('status', mapped);
    else notes.push(`The source's status "${statusText}" is not one of the register's statuses; choose the status when you save.`);
  }

  const reg = readDate(p.rgdt, DETAIL_LABELS.registrationDate, notes);
  if (reg) put('registrationDate', reg.value);
  const cxKey = 'cxdt' in p ? 'cxdt' : 'canclDt' in p ? 'canclDt' : null;
  if (cxKey) {
    const cx = readDate(p[cxKey] ?? '', DETAIL_LABELS.cancellationDate, notes);
    if (cx) put('cancellationDate', cx.value); // '' = returned, and not cancelled
  }
  const upd = readDate(p.lstupdt ?? p.lastUpdated, DETAIL_LABELS.gstLastUpdated, notes);
  if (upd) put('gstLastUpdated', upd.value);

  if ('nba' in p) put('natureOfBusiness', listOf(p.nba) ?? []);
  put('coreBusinessActivity', str(p.ntcrbs) || undefined);
  put('aadhaarAuthenticated', yesNo(p.adhrVFlag));
  put('ekycVerified', yesNo(p.ekycVFlag));
  put('einvoiceStatus', yesNo(p.einvoiceStatus));
  put('filingFrequency', str(p.filingFreq) || undefined);

  const stj = readJurisdiction(p.stj, p.stjCd, STATE_LABELS);
  if (Object.keys(stj).length) put('stateJurisdiction', stj);
  const ctj = readJurisdiction(p.ctj, p.ctjCd, CENTRAL_LABELS);
  if (Object.keys(ctj).length) put('centralJurisdiction', ctj);

  const principal = readAddress(p.pradr, notes, DETAIL_LABELS.principalAddress);
  if (principal) put('principalAddress', principal);
  if (Array.isArray(p.adadr)) {
    put('additionalAddresses', p.adadr
      .map((a, i) => readAddress(a, notes, `Additional place ${i + 1}`))
      .filter((a): a is GstinAddress => Boolean(a)));
  }

  if (!provided.has('legalName') && !provided.has('statusText') && !provided.has('principalAddress')) {
    return { ok: false, code: 'INCOMPLETE_RESPONSE', message: `${sourceName} answered for ${requested} without its name, status or address, so there is nothing to show.` };
  }
  if (!provided.has('legalName')) notes.push('The source did not return the legal name; type it when you save.');

  // A pair counts as provided only together; one shown alone would read as a half-known period.
  const missingKeys = (Object.keys(DETAIL_LABELS) as DetailKey[])
    .filter((k) => !provided.has(k) && k !== 'statusText' && !(k === 'status' && provided.has('statusText')));
  const missingFields = uniq(missingKeys.map((k) => (k === 'loaLopFrom' || k === 'loaLopTo' ? 'Period of Validity (LoA/LoP)' : DETAIL_LABELS[k])));
  return { ok: true, details: d, provided: [...provided], missingFields, notes, raw: p };
}
