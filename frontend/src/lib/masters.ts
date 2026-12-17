/**
 * Master-data hooks.
 *
 * Every dropdown in the product is fed from here, so no screen ever hard-codes a
 * business value (build brief §53). The catalogue is fetched once and cached for
 * the session; masters change rarely and this keeps forms instant.
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, qs, ApiError } from './api';
import { STALE } from './queryPolicy';

import { toShortUom } from './format';

export interface LookupOption {
  id: number;
  code: string;
  name: string;
  parentId: number | null;
  extra?: Record<string, unknown> | null;
}

// Owner directive 2026-12-01 evening: Indent Types come from Item Master column L
// (useItemMasterIndentTypes); a PO's type is its indents' Indent Type and the PO_TYPE
// category is retired (legacy POs keep showing theirs); a PO-based GRN's type follows its POs.
export type LookupCategory =
  | 'DEPARTMENT' | 'COST_CENTRE' | 'ITEM_TYPE' | 'MAIN_GROUP' | 'SUB_MAIN_GROUP'
  | 'UOM' | 'INDENT_TYPE' | 'PO_TYPE' | 'CURRENCY' | 'PAYMENT_TERMS' | 'STATE' | 'CITY'
  | 'GRN_TYPE' | 'PACKING_TYPE' | 'LOCATION' | 'MACHINE';

export type LookupCatalogue = Record<LookupCategory, LookupOption[]>;

export const CATEGORY_LABEL: Record<LookupCategory, string> = {
  DEPARTMENT: 'Department',
  COST_CENTRE: 'Cost Centre',
  ITEM_TYPE: 'Item Type',
  MAIN_GROUP: 'Main Group',
  SUB_MAIN_GROUP: 'Sub Main Group',
  UOM: 'Unit of Measure',
  INDENT_TYPE: 'Indent Type',
  PO_TYPE: 'PO Type',
  CURRENCY: 'Currency',
  PAYMENT_TERMS: 'Payment Terms',
  STATE: 'State',
  CITY: 'City',
  GRN_TYPE: 'GRN Type',
  PACKING_TYPE: 'Packing Type',
  LOCATION: 'Location',
  MACHINE: 'Machine',
};

/**
 * The queries behind these hooks, for the login prefetch (lib/prefetchRegistry.ts): the same
 * key and fetcher, so what is prefetched is exactly what every dropdown and picker reads.
 */
export const lookupsQuery = () => ({
  queryKey: ['lookups', 'options'] as const,
  queryFn: () => api.get<LookupCatalogue>('/lookups/options'),
  staleTime: STALE.master,
});

export function useLookups() {
  return useQuery(lookupsQuery());
}

/** Nothing, with a STABLE identity — a fresh `[]` would defeat the memo below. */
const NO_OPTIONS: LookupOption[] = [];

/**
 * Options for one category, ready for a <Select>.
 *
 * Memoised on purpose. Without it every call allocated a new array and a new
 * wrapper object on every render of every consumer, so the two screens that
 * put these straight into a useEffect dependency list (IndentForm's and
 * RequisitionForm's cost-centre matching) re-ran their effect — and re-scored
 * every cost centre with four regexes per label — after each render rather than
 * when the data actually changed. React Query already hands back a stable
 * `data` reference, so keying on it is enough.
 */
export function useLookupOptions(category: LookupCategory) {
  const { data, isLoading } = useLookups();
  const raw = data?.[category] ?? NO_OPTIONS;
  const options = useMemo(
    () => raw.map((o) => ({ value: o.id, label: category === 'UOM' ? toShortUom(o.name || o.code) : o.name })),
    [raw, category],
  );
  return useMemo(() => ({ options, raw, isLoading }), [options, raw, isLoading]);
}

/* ── Indent Types from Item Master column L (owner, 2026-12-01 evening) ─────────────────────
 * The Indent Type dropdown offers exactly the distinct types active items carry from Item Master
 * column L (GET /lookups/indent-types/item-master) — never a Supporting Master entry column L does
 * not give, never a static fallback: while loading or after an error the caller shows that state
 * with a retry. `withHistory` adds the types documents carry that column L no longer gives (list
 * filters only; a PO's type is its indents' Indent Type, so PO and GRN filters use it too). */

/** indent.item_type_rule: how an indent treats an item column L does not classify. */
export type ItemTypeRule = 'STRICT' | 'MAPPED_ONLY_WARN';

export interface ItemMasterIndentType { id: number; code: string; name: string; itemCount: number }
export interface ItemMasterIndentTypeMeta {
  generatedAt: string;
  source?: string;
  activeItems: number;
  classifiedItems: number;
  unclassifiedItems: number;
  itemTypeRule?: ItemTypeRule;
  history: Array<{ id: number; code: string; name: string; indentCount: number; documentCount?: number }>;
}

export const itemMasterIndentTypesQuery = (withHistory = false) => ({
  queryKey: ['lookups', 'indent-types', 'item-master', withHistory ? 'history' : 'current'] as const,
  queryFn: ({ signal }: { signal?: AbortSignal }) => api.getWithMeta<ItemMasterIndentType[], ItemMasterIndentTypeMeta>(
    `/lookups/indent-types/item-master${withHistory ? '?withHistory=true' : ''}`, signal),
  // Item Master changes arrive with Live Sync; keep staleTime brief so newly synced types show immediately.
  staleTime: 30_000,
  retry: 2,
});

export function useItemMasterIndentTypes(withHistory = false, enabled = true) {
  const q = useQuery({ ...itemMasterIndentTypesQuery(withHistory), enabled });
  const types = q.data?.data;
  const meta = q.data?.meta;
  const options = useMemo(
    () => {
      const current = (types ?? []).map((t) => ({ value: t.id, label: t.name }));
      const history = withHistory
        ? (meta?.history ?? []).map((t) => ({ value: t.id, label: `${t.name} (older type)` }))
        : [];
      return [...current, ...history];
    },
    [types, meta, withHistory],
  );
  return {
    options,
    types: types ?? [],
    meta,
    isLoading: q.isLoading,
    isError: q.isError,
    error: q.error,
    refetch: q.refetch,
    isFetching: q.isFetching,
  };
}

/* ── Employees (owner, 2-Dec: one shared source of unique employees, used by every form) ──────
 * Every Employee / Requested By / HOD / Received By picker and filter reads GET /lookups/employees
 * through useEmployees: each person once, with the name and Employee ID, active employees first.
 * A form offers only active employees (the server accepts no other Requested By); a filter over
 * documents also lists the inactive ones, after the active, marked "inactive". */

export interface EmployeeOption {
  id: number;
  employeeId: string;
  employeeName: string;
  departmentId: number | null;
  departmentName: string | null;
  isHod: boolean;
  /** Absent from an older server: read as active. */
  isActive?: boolean;
}

export const employeesQuery = () => ({
  queryKey: ['lookups', 'employees'] as const,
  queryFn: () => api.get<EmployeeOption[]>('/lookups/employees'),
  staleTime: STALE.master,
});

const isActiveEmployee = (e: EmployeeOption): boolean => e.isActive !== false;

/**
 * One entry per person — by id and by Employee ID (case and spaces ignored) — active first, the
 * order otherwise kept (the server sorts by name). Inactive employees only when asked.
 */
export function uniqueEmployees(list: readonly EmployeeOption[] | undefined, includeInactive = false): EmployeeOption[] {
  const seen = new Set<string>();
  const out: EmployeeOption[] = [];
  const ordered = [...(list ?? []).filter(isActiveEmployee), ...(list ?? []).filter((e) => !isActiveEmployee(e))];
  for (const e of ordered) {
    if (!includeInactive && !isActiveEmployee(e)) continue;
    const code = `code:${String(e.employeeId ?? '').replace(/\s+/g, '').toUpperCase()}`;
    const id = `id:${e.id}`;
    if (seen.has(id) || (code !== 'code:' && seen.has(code))) continue;
    seen.add(id);
    if (code !== 'code:') seen.add(code);
    out.push(e);
  }
  return out;
}

/** "Name (Employee ID)": two people with one name are told apart by their code. */
export function employeeLabel(e: Pick<EmployeeOption, 'employeeName' | 'employeeId'>): string {
  const name = String(e.employeeName ?? '').replace(/\s+/g, ' ').trim();
  const code = String(e.employeeId ?? '').trim();
  if (!name) return code;
  return code && code.toUpperCase() !== name.toUpperCase() ? `${name} (${code})` : name;
}

/** THE employee hook: forms read the active employees, filters pass `includeInactive`. */
export function useEmployees({ includeInactive = false }: { includeInactive?: boolean } = {}) {
  const q = useQuery(employeesQuery());
  const data = useMemo(() => uniqueEmployees(q.data, includeInactive), [q.data, includeInactive]);
  return { data, isLoading: q.isLoading, error: q.error, refetch: q.refetch };
}

/* ── Item & supplier typeahead ───────────────────────────────────────────── */

export interface ItemOption {
  id: number;
  item_code: string;
  item_name?: string;
  item_description: string;
  item_specification: string;
  standard_rate: string | null;
  uom_id: number | null;
  uom_code: string | null;
  uom_name: string | null;
  hsn_code: string;
  live_stock_qty?: number | string | null;
  department_id?: number | null;
  cost_centre_id?: number | null;
  min_stock?: number | string | null;
  max_stock?: number | string | null;
  indent_type_id?: number | null;
  indent_type_name?: string | null;
  urs_require?: boolean;
  item_type_id?: number | null;
  item_type_name?: string | null;
  main_group_id?: number | null;
  main_group_name?: string | null;
  total_count?: number;
}

/**
 * `enabled` as for useSupplierSearch: a filter bar without an item filter, or a user without item.view, asks nothing.
 * With `indentTypeId`, only the items column L files under that type; `includeUnclassified` adds the items it
 * classifies under none (listed after them), for the indent form's "Unclassified items" toggle.
 */
export const itemSearchQuery = (term: string, indentTypeId?: number | null, limit = 250, offset = 0, includeUnclassified = false) => {
  const withUnclassified = includeUnclassified && indentTypeId != null;
  return {
    queryKey: ['items', 'search', term, indentTypeId, limit, offset, withUnclassified] as const,
    queryFn: () => api.get<ItemOption[]>(`/items/search${qs({
      q: term || undefined, limit, offset, indentTypeId: indentTypeId ?? undefined,
      includeUnclassified: withUnclassified ? 'true' : undefined,
    })}`),
    staleTime: STALE.picker,
  };
};

export function useItemSearch(
  term: string, enabled = true, indentTypeId?: number | null, limit = 250, offset = 0, includeUnclassified = false,
) {
  return useQuery({ ...itemSearchQuery(term, indentTypeId, limit, offset, includeUnclassified), enabled });
}

/** An item column L classifies under no Indent Type, offered under a chosen type (the "Unclassified" badge). */
export const isUnclassifiedUnder = (item: Pick<ItemOption, 'indent_type_id'>, indentTypeId: number | null | undefined) =>
  indentTypeId != null && item.indent_type_id == null;

/** The most records one lookup by id names (the supplier search's own cap). */
const NAMED_MAX = 50;
const idSet = (ids: readonly string[]) => [...new Set(ids)].filter((id) => /^\d+$/.test(id)).sort().slice(0, NAMED_MAX);

/** The search endpoint asked for exactly these records, by id (backend masters routes, `ids`). */
export const byIdPath = (kind: MasterKind, ids: readonly string[]) => {
  const key = idSet(ids);
  return `/${kind === 'item' ? 'items' : 'suppliers'}/search${qs({ ids: key, limit: key.length })}`;
};

/**
 * The records a filter names by id only. A drill-down or a bookmark arrives as
 * ?supplierId=10039, and the filter bar named only what its current search had
 * returned, so the pill read "Supplier: #10039" (C41). One request per set of ids,
 * through the search endpoint and its right, kept for 10 minutes.
 */
export function useItemsById(ids: readonly string[], enabled = true) {
  const key = idSet(ids);
  return useQuery({
    queryKey: ['items', 'by-id', key],
    queryFn: () => api.get<ItemOption[]>(byIdPath('item', key)),
    enabled: enabled && key.length > 0,
    staleTime: 10 * 60 * 1000,
  });
}

export function useSuppliersById(ids: readonly string[], enabled = true) {
  const key = idSet(ids);
  return useQuery({
    queryKey: ['suppliers', 'by-id', key],
    queryFn: () => api.get<SupplierOption[]>(byIdPath('supplier', key)),
    enabled: enabled && key.length > 0,
    staleTime: 10 * 60 * 1000,
  });
}

export type MasterKind = 'item' | 'supplier';
const MASTER_RIGHT: Record<MasterKind, string> = { item: 'item.view', supplier: 'supplier.view' };

/**
 * What an item or supplier picker says when it lists nothing. A refused or failed
 * search is said so: a 403 from /items/search read as "No item found" (C40, S1-D10:
 * a HOD-only account may raise a requisition, but its role holds no item.view).
 */
export function masterSearchEmptyText(kind: MasterKind, term: string, error: unknown, indentTypeId?: number | null): string {
  const plural = kind === 'item' ? 'items' : 'suppliers';
  if (error instanceof ApiError && error.status === 403) {
    return `You cannot search ${plural}: your role does not include ${MASTER_RIGHT[kind]}. Ask your administrator for it.`;
  }
  if (error) return `Could not search ${plural}. ${error instanceof Error ? error.message : ''}`.trim();
  if (kind === 'item' && indentTypeId != null && !term) {
    return 'No item is classified under this Indent Type in Item Master column L.';
  }
  if (!term) return kind === 'item' ? 'Type the item code or name to search.' : 'Type the supplier name to search.';
  if (kind === 'item' && indentTypeId != null) {
    return 'No item of this Indent Type (Item Master column L) matches your search.';
  }
  return kind === 'item' ? 'No item found. Check the item code or name.' : 'No supplier found. Check the name.';
}

export interface SupplierOption {
  id: number;
  supplier_code: string;
  supplier_name: string;
  address: string;
  city: string;
  state: string;
  payment_terms: string;
  currency_code: string;
  gst_no: string;
  mobile_no: string;
  email: string;
  verification_status?: 'VERIFIED' | 'UNVERIFIED' | 'MERGED';
  origin?: string;
}

/**
 * `enabled` lets a caller skip the request altogether — a filter bar that shows
 * no supplier filter, or a user without the supplier "view" right, must not
 * fire a lookup the server will only answer with 403.
 */
export const supplierSearchQuery = (term = '', verifiedOnly = false) => ({
  queryKey: ['suppliers', 'search', term, verifiedOnly ? 'verified' : 'all'] as const,
  queryFn: () => api.get<SupplierOption[]>(
    `/suppliers/search${qs({ q: term, limit: 50, verifiedOnly: verifiedOnly ? 'true' : undefined })}`,
  ),
  staleTime: STALE.picker,
});

export function useSupplierSearch(term = '', enabled = true, verifiedOnly = false) {
  return useQuery({ ...supplierSearchQuery(term, verifiedOnly), enabled });
}

/* ── Auto-population profiles (SRS §10, §29) ─────────────────────────────── */

export interface ItemProfile {
  id: number;
  itemCode: string;
  itemName?: string;
  itemDescription: string;
  itemTypeId: number | null;
  itemTypeName: string | null;
  departmentId: number | null;
  departmentName: string | null;
  costCentreId: number | null;
  costCentreName: string | null;
  mainGroupId: number | null;
  mainGroupName: string | null;
  subMainGroupId: number | null;
  subMainGroupName: string | null;
  indentTypeId: number | null;
  indentTypeName: string | null;
  uomId: number | null;
  uomCode: string | null;
  uomName: string | null;
  hsnCode: string;
  itemSpecification: string;
  standardRate: string | null;
  reorderLevel: string | null;
  minStock?: string | null;
  maxStock?: string | null;
  reorderQty?: string | null;
  leadTimeDays?: number | null;
  /** The item's GST % (Item Master); null or 0 = none set, the PO then takes the default GST. */
  gstRate?: string | number | null;
  isActive: boolean;
  qcRequired?: boolean;
  ursRequire?: boolean;
  isImported?: boolean;
  importedStatus?: 'YES' | 'NO' | 'VERIFICATION_REQUIRED' | null;
  live: {
    openIndentQty: string;
    pendingGrnQty: string;
    totalReceivedQty: string;
    liveStockQty: string;
    /** Sent only to roles that may see purchase rates (po.view or dashboard.analyze). */
    lastPurchaseRate?: string | null;
    lastPurchaseDate?: string | null;
  };
}

/** Fetches everything the Item Master knows, for auto-fill on a line. */
export const fetchItemProfile = (id: number) => api.get<ItemProfile>(`/items/${id}/profile`);

export interface SupplierProfile {
  id: number;
  supplierCode: string;
  supplierName: string;
  address: string;
  state: string;
  city: string;
  country: string;
  mobileNo: string;
  email: string;
  gstNo: string;
  paymentTerms: string;
  currencyCode: string;
  contactPerson: string;
  isActive: boolean;
  verificationStatus?: 'VERIFIED' | 'UNVERIFIED' | 'MERGED';
  origin?: string;
  gstReturnType?: string;
  accountGroup?: string;
  qualityPersonName?: string;
  qualityPersonMobile?: string;
  qualityPersonEmail?: string;
}

export const fetchSupplierProfile = (id: number) => api.get<SupplierProfile>(`/suppliers/${id}/profile`);

/* ── App settings (branding for the shell and print layouts) ─────────────── */

export interface AppSettings {
  'company.name'?: string;
  'company.brand'?: string;
  'company.address'?: string;
  'company.gst_no'?: string;
  'defaults.currency'?: string;
  'google_sync.enabled'?: boolean;
  'form_fields.indent.remarks_visible'?: boolean;
  [key: string]: unknown;
}

export const settingsQuery = () => ({
  queryKey: ['settings'] as const,
  queryFn: () => api.get<AppSettings>('/settings'),
  staleTime: STALE.master,
});

export function useSettings() {
  return useQuery(settingsQuery());
}
