/**
 * Owner, 2-Dec ("comprehensive filters throughout all tabs and subtabs"): the filters every Job Work
 * register takes besides its own search and status — dates, document no, job worker, item code /
 * description and requested by — each over that register's own columns and combined with AND. The
 * register's export (GET /job-work/export/:type) applies the same ones, so the file holds the rows
 * the screen shows.
 */
import { z } from 'zod';
import { csvIdArray } from '../../core/http.js';
import { containsText, likeContains } from '../../domain/list-filters.js';

export type JwRegister = 'conversion' | 'fms' | 'rgp' | 'conversion-inward' | 'fms-inward' | 'gate-pass-inward';

interface RegisterColumns {
  /** The register's own date (outward, entry, gate pass or receipt date). */
  date: string;
  docNo: string[];
  jobWorker: string;
  item: string[];
  /** Registers that record who asked for the job (sheet text, or the ERP user beside it). */
  requestedBy?: string;
}

export const JW_REGISTER_COLUMNS: Record<JwRegister, RegisterColumns> = {
  conversion: { date: 'outward_date', docNo: ['challan_no', 'ref_code'], jobWorker: 'vendor_name', item: ['item_code', 'item_name'], requestedBy: 'requested_by' },
  fms: { date: 'entry_date', docNo: ['dc_no', 'unique_code', 'ref_code', 'delivery_challan_no'], jobWorker: 'vendor_name', item: ['item_code', 'item_name'], requestedBy: 'requested_by' },
  rgp: { date: 'item_entry_date', docNo: ['gate_pass_no', 'unique_code', 'ref_code'], jobWorker: 'supplier_name', item: ['item_code', 'item_description'], requestedBy: 'requested_by' },
  'conversion-inward': { date: 'receipt_date', docNo: ['receipt_no', 'challan_no', 'ref_code'], jobWorker: 'vendor_name', item: ['item_code', 'item_name'] },
  'fms-inward': { date: 'receipt_date', docNo: ['receipt_no', 'delivery_challan_no', 'unique_code', 'ref_code'], jobWorker: 'vendor_name', item: ['item_code', 'item_name'] },
  'gate-pass-inward': { date: 'receive_date', docNo: ['receipt_no', 'gate_pass_no', 'unique_code', 'ref_code'], jobWorker: 'supplier_name', item: ['item_description'] },
};

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD.');

/** The common filter parameters, spread into each register's list schema. */
export const JW_COMMON_FILTERS = {
  dateFrom: isoDate.optional(),
  dateTo: isoDate.optional(),
  docNo: containsText,
  jobWorker: containsText,
  itemText: containsText,
  /** The shared employee picker: the ERP requester, or a sheet's "Requested by" text naming that employee. */
  requesterUserId: csvIdArray,
};

export const jwCommonFiltersSchema = z.object(JW_COMMON_FILTERS);
export type JwCommonFilters = z.infer<typeof jwCommonFiltersSchema>;

/** Appends the common filters of `register` to its conditions (placeholders numbered after `params`). */
export function addJwFilters(register: JwRegister, f: JwCommonFilters, conds: string[], params: unknown[]): void {
  const c = JW_REGISTER_COLUMNS[register];
  const ph = (v: unknown): string => { params.push(v); return `$${params.length}`; };
  if (f.dateFrom) conds.push(`${c.date} >= ${ph(f.dateFrom)}::date`);
  if (f.dateTo) conds.push(`${c.date} <= ${ph(f.dateTo)}::date`);
  const contains = (cols: string[], text: string | undefined) => {
    if (!text) return;
    const p = ph(likeContains(text));
    conds.push(`(${cols.map((col) => `lower(COALESCE(${col}::text, '')) LIKE ${p}`).join(' OR ')})`);
  };
  contains(c.docNo, f.docNo);
  contains([c.jobWorker], f.jobWorker);
  contains(c.item, f.itemText);
  if (f.requesterUserId) {
    if (!c.requestedBy) {
      conds.push('FALSE'); // a receipt records no requester: nothing matches a requester filter
    } else {
      const p = ph(f.requesterUserId);
      conds.push(`(requested_by_user_id = ANY(${p}) OR lower(btrim(COALESCE(${c.requestedBy}, ''))) IN `
        + `(SELECT lower(btrim(u.employee_name)) FROM users u WHERE u.id = ANY(${p})))`);
    }
  }
}
