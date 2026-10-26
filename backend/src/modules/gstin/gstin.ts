/**
 * GSTIN / UIN format rules, kept apart from the routes so they are unit-tested on their own.
 *
 * A format check is NOT a registration check: a well-formed GSTIN with a correct check
 * character can still be unregistered, cancelled or suspended. Only the GST portal (or an
 * approved provider, see provider.ts) can say whether it is registered.
 */

/** Two-digit state / territory codes the GST system issues (97 Other Territory, 99 Centre Jurisdiction). */
export const GST_STATE_CODES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Daman and Diu',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh (Old)',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

/** The 4th character of a PAN names the holder's type. */
export const PAN_ENTITY_TYPES: Record<string, string> = {
  C: 'Company (Private or Public)',
  P: 'Individual / Sole Proprietorship',
  H: 'Hindu Undivided Family (HUF)',
  F: 'Partnership Firm / LLP',
  A: 'Association of Persons (AOP)',
  T: 'Trust',
  B: 'Body of Individuals (BOI)',
  L: 'Local Authority',
  J: 'Artificial Juridical Person',
  G: 'Government Agency',
};

/**
 * A normal, PAN-based GSTIN: state code, PAN, entity number, 'Z', check character.
 * Kept as the module's historical export; special registrations (UIN of UN bodies and
 * embassies, TDS/TCS, non-resident, OIDAR) are 15 characters too but do not follow it,
 * so validation uses validateGstin() below, not this pattern alone.
 */
export const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

const CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * The GSTIN's 15th character: a base-36 checksum over the first 14 (odd positions weighted 1,
 * even positions 2, each product folded as quotient + remainder of 36). Checked against the
 * supplier master on the production backup of 2026-10-24: 571 of its 572 GST numbers pass;
 * the one that fails is a mistyped number.
 */
export function gstinCheckCharacter(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = CHARSET.indexOf(first14[i]!);
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARSET[(36 - (sum % 36)) % 36]!;
}

/** Upper case, all whitespace removed (people paste numbers with spaces or line breaks). */
export function normalizeGstin(input: unknown): string {
  return String(input ?? '').replace(/\s+/g, '').toUpperCase();
}

export type GstinKind = 'REGULAR' | 'SPECIAL';

export type GstinCheck =
  | { valid: true; gstin: string; kind: GstinKind; stateCode: string; stateName: string }
  | { valid: false; gstin: string; reason: string };

/**
 * Format check with a reason a person can act on. Accepts every 15-character registration
 * the GST system issues (the check character covers them all); `kind` says whether the
 * PAN-based structure can be decoded.
 */
export function validateGstin(input: unknown): GstinCheck {
  const gstin = normalizeGstin(input);
  if (!gstin) return { valid: false, gstin, reason: 'Type the 15-character GSTIN or UIN.' };
  if (/[^0-9A-Z]/.test(gstin)) return { valid: false, gstin, reason: 'A GSTIN has only letters and digits.' };
  if (gstin.length !== 15) {
    return { valid: false, gstin, reason: `A GSTIN has 15 characters; this one has ${gstin.length}.` };
  }
  const stateCode = gstin.slice(0, 2);
  const stateName = GST_STATE_CODES[stateCode];
  if (!stateName) {
    return { valid: false, gstin, reason: `The first two digits (${stateCode}) are not a GST state code.` };
  }
  if (gstinCheckCharacter(gstin.slice(0, 14)) !== gstin[14]) {
    return {
      valid: false, gstin,
      reason: 'The last character does not match the rest of the number, so one of the characters is probably mistyped. Check the number and type it again.',
    };
  }
  return { valid: true, gstin, kind: GSTIN_REGEX.test(gstin) ? 'REGULAR' : 'SPECIAL', stateCode, stateName };
}

/** The PAN in a PAN-based GSTIN (characters 3-12). Null for a number classed SPECIAL, as parseGstinStructure: no PAN is decoded from it. */
export const panOf = (check: GstinCheck): string | null => (check.valid && check.kind === 'REGULAR' ? check.gstin.slice(2, 12) : null);

/** What the number itself says (no registration data). */
export function parseGstinStructure(input: string) {
  const check = validateGstin(input);
  if (!check.valid) return { valid: false as const, reason: check.reason };
  const { gstin, kind, stateCode, stateName } = check;
  if (kind === 'SPECIAL') {
    return {
      valid: true as const, gstin, kind, stateCode, stateName,
      pan: null, panEntityType: 'Special registration (UIN, TDS/TCS, non-resident or OIDAR): not PAN-based',
      entityNumber: null, checksumChar: gstin[14]!,
    };
  }
  const pan = panOf(check)!;
  return {
    valid: true as const, gstin, kind, stateCode, stateName,
    pan,
    panEntityType: PAN_ENTITY_TYPES[pan.charAt(3)] ?? 'Unknown entity type',
    entityNumber: gstin.charAt(12),
    checksumChar: gstin.charAt(14),
  };
}

/** Registration statuses the GST portal shows. */
export const GSTIN_STATUSES = ['ACTIVE', 'CANCELLED', 'SUSPENDED', 'INACTIVE', 'PROVISIONAL'] as const;
export type GstinStatus = (typeof GSTIN_STATUSES)[number];

/** Yes / No as the portal states it, or not stated: never read a missing answer as No. */
export const YES_NO_UNKNOWN = ['YES', 'NO', 'NOT_AVAILABLE'] as const;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * A calendar date as YYYY-MM-DD from YYYY-MM-DD, the portal's DD/MM/YYYY (or DD-MM-YYYY), or
 * DD/Mon/YYYY. Returns null for blank input and undefined for something that is not a real date.
 */
export function toIsoDate(input: unknown): string | null | undefined {
  const s = String(input ?? '').trim();
  if (!s) return null;
  let y: number; let m: number; let d: number;
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (match) { y = Number(match[1]); m = Number(match[2]); d = Number(match[3]); }
  else if ((match = /^(\d{1,2})[/-]([A-Za-z]{3})[/-](\d{4})$/.exec(s))) {
    // DD/Mon/YYYY, as ClearTax documents its lastUpdated ("21/Sep/2020").
    m = MONTHS.indexOf(match[2]!.toLowerCase()) + 1;
    if (m === 0) return undefined;
    d = Number(match[1]); y = Number(match[3]);
  } else {
    match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(s);
    if (!match) return undefined;
    d = Number(match[1]); m = Number(match[2]); y = Number(match[3]);
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
