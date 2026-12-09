/**
 * Company/branding settings shared by every printable document (PO, GRN,
 * Requisition, Issue Slip). One loader, one shape — so a logo or address
 * change in Settings takes effect on every document the same way, and no
 * renderer can drift onto its own, slightly different company query.
 */
import { query, txQuery, type Queryable } from '../db/index.js';

export interface CompanySettings {
  name: string;
  brand: string;
  tagline: string;
  address: string;
  phone: string;
  fax: string;
  gstNo: string;
  email: string;
  website: string;
  arnNo: string;
  tanNo: string;
  poDocNo: string;
  reqDocNo: string;
  /** `data:image/png;base64,...` — empty string when no logo has been uploaded yet. */
  logoDataUri: string;
}

const KEYS = [
  'company.name', 'company.brand', 'company.tagline', 'company.address',
  'company.phone', 'company.fax', 'company.gst_no', 'company.logo_data_uri',
  'company.email', 'company.website', 'company.arn_no', 'company.tan_no', 'company.po_doc_no', 'company.req_doc_no',
];

export async function loadCompanySettings(q?: Queryable): Promise<CompanySettings> {
  const rows = q
    ? await txQuery<{ key: string; value: unknown }>(q, 'SELECT key, value FROM app_settings WHERE key = ANY($1)', [KEYS])
    : await query<{ key: string; value: unknown }>('SELECT key, value FROM app_settings WHERE key = ANY($1)', [KEYS]);
  const map = new Map(rows.map((r) => [r.key, typeof r.value === 'string' ? r.value : String(r.value ?? '')]));
  return {
    name: map.get('company.name') || 'Company',
    brand: map.get('company.brand') || '',
    tagline: map.get('company.tagline') || '',
    address: map.get('company.address') || '',
    phone: map.get('company.phone') || '',
    fax: map.get('company.fax') || '',
    gstNo: map.get('company.gst_no') || '',
    email: map.get('company.email') || '',
    website: map.get('company.website') || '',
    arnNo: map.get('company.arn_no') || '',
    tanNo: map.get('company.tan_no') || '',
    poDocNo: map.get('company.po_doc_no') || 'F-C-04-03',
    reqDocNo: map.get('company.req_doc_no') || '',
    logoDataUri: map.get('company.logo_data_uri') || '',
  };
}
