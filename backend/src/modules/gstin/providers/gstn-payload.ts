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
 * A placeholder such as "NA", "N/A" or "-" counts as not returned (so it never overwrites a saved
 * value), also as a list item; a literally empty value ("", []) is returned, as "none". For the
 * cancellation date, blank or "NA" means "not cancelled" — unless the same answer says the GSTIN is
 * cancelled, when the date is simply not stated.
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
/** "NA", "N/A", "Not applicable" or a dash: the source's way of saying "not stated" (e.g. Sandbox's NRI sample). */
const NOT_STATED = /^(n\.?\s?a\.?|n\/a|not applicable|-+)$/i;
/** A value as text, whitespace collapsed; '' for blank and for a "not stated" placeholder. */
const str = (v: unknown): string => {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim() : '';
  return NOT_STATED.test(s) ? '' : s;
};
/** A "not stated" placeholder (not a blank: a blank value is the source saying "none"). */
const isPlaceholder = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '' && str(v) === '';
const uniq = (a: string[]) => [...new Set(a.filter(Boolean))];

const STATUS_WORDS: Record<string, GstinStatus> = {
  ACTIVE: 'ACTIVE', CANCELLED: 'CANCELLED', CANCELED: 'CANCELLED', SUSPENDED: 'SUSPENDED',
  INACTIVE: 'INACTIVE', PROVISIONAL: 'PROVISIONAL',
};
/** "Active", "Cancelled suo-moto", "Cancelled on application of Taxpayer" -> the register's status. */
function statusOf(text: string): GstinStatus | undefined {
  const m = /^(active|cancelled|canceled|suspended|inactive|provisional)\b/i.exec(text);
  const mapped = m ? STATUS_WORDS[m[1]!.toUpperCase()] : undefined;
  return mapped && (GSTIN_STATUSES as readonly string[]).includes(mapped) ? mapped : undefined;
}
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
  return s ? uniq(s.split(',').map(str)) : undefined;
};
/** A list with items, every one of them a placeholder ("NA", ["NA", "-"]): not stated, unlike an empty list. */
const onlyPlaceholders = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 && v.every(isPlaceholder) : isPlaceholder(v));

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

/**
 * A date as YYYY-MM-DD. Blank or "NA": `blankMeansNone` (a cancellation date: returned, and not
 * cancelled) gives null; otherwise it is not stated (undefined). Not a date: left out, with a note.
 */
function readDate(v: unknown, label: string, notes: string[], blankMeansNone = false): { value: string | null } | undefined {
  if (v === undefined || v === null) return undefined;
  const s = str(v);
  if (!s) return blankMeansNone ? { value: null } : undefined;
  const iso = toIsoDate(s);
  if (!iso) { notes.push(`${label}: the source's value "${s}" is not a date, so it was left out.`); return undefined; }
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
  // A blank trade name is the source saying there is none; "NA" says nothing, so a saved one is kept.
  if ('tradeNam' in p && !isPlaceholder(p.tradeNam)) put('tradeName', str(p.tradeNam));
  put('constitutionOfBusiness', str(p.ctb) || undefined);
  put('taxpayerType', str(p.dty) || undefined);

  const statusText = str(p.sts);
  if (statusText) {
    put('statusText', statusText);
    const mapped = statusOf(statusText);
    if (mapped) {
      put('status', mapped);
      if (statusText.toUpperCase() !== mapped && !(mapped === 'CANCELLED' && /^canceled$/i.test(statusText))) {
        notes.push(`The source's status "${statusText}" is recorded as ${mapped.charAt(0)}${mapped.slice(1).toLowerCase()}; its exact words are kept with the record.`);
      }
    } else {
      notes.push(`The source's status "${statusText}" is not one of the register's statuses; choose the status when you save.`);
    }
  }

  const reg = readDate(p.rgdt, DETAIL_LABELS.registrationDate, notes);
  if (reg) put('registrationDate', reg.value);
  const cxKey = 'cxdt' in p ? 'cxdt' : 'canclDt' in p ? 'canclDt' : null;
  if (cxKey) {
    // '' or "NA" = returned, and not cancelled — but not when this answer says it is cancelled: then
    // the date is just not stated, and a saved cancellation date is kept.
    const cx = readDate(p[cxKey] ?? '', DETAIL_LABELS.cancellationDate, notes, true);
    if (cx && cx.value === null && d.status === 'CANCELLED') {
      notes.push('The source says this GSTIN is cancelled but gives no cancellation date.');
    } else if (cx) {
      put('cancellationDate', cx.value);
    }
  }
  const upd = readDate(p.lstupdt ?? p.lastUpdated, DETAIL_LABELS.gstLastUpdated, notes);
  if (upd) put('gstLastUpdated', upd.value);

  if ('nba' in p && !onlyPlaceholders(p.nba)) put('natureOfBusiness', listOf(p.nba) ?? []);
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
    const places: GstinAddress[] = [];
    p.adadr.forEach((a, i) => {
      const place = readAddress(a, notes, `Additional place ${i + 1}`);
      if (place) places.push(place);
      else notes.push(`Additional place ${i + 1}: the source gave no details for it, so it was left out.`);
    });
    // An empty list says there are none. A list with an entry that has nothing readable in it ("NA"
    // everywhere) is not a whole list: it would drop the saved place that entry stands for, so the
    // saved places are kept and the readable ones can be added under "Review before saving".
    if (places.length === p.adadr.length) put('additionalAddresses', places);
    else if (places.length) {
      const words = (a: GstinAddress) => [a.building, a.floor, a.street, a.locality, a.city, a.district, a.state, a.pincode].filter(Boolean).join(', ');
      notes.push(`The source's list of additional places has ${p.adadr.length - places.length} without details, so it was not used: saved places are kept. Add the ones you need under "Review before saving": ${places.map(words).join(' | ')}.`);
    }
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
