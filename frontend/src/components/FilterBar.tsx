/**
 * Universal filter bar (SRS §14; redesign spec §3.11).
 *
 * One engine drives filtering on every list and analytical view. It writes to
 * the URL (see `useFilters`), so applied filters travel with a drill-down,
 * survive a refresh, and are shareable as a link.
 *
 * One compact row: the date range, two dimension pills, then "+ Filter" for
 * the rest. A pill with a value shows it ("Supplier: Raj Pack Plast +2") and
 * clears with its own ×, so no second row of chips is needed. v2 showed 8–10
 * pills in a separate glass card (about 80 px for one row) and a chip row
 * under it.
 *
 * Dimensions: date range (presets, single date, custom range with
 * validation), employee, HOD, supplier, item, QC status, document status and
 * the lookup masters (department, cost centre, indent/PO type, main group,
 * item type, machine).
 *
 * Owner, 2-Dec ("comprehensive filters throughout all tabs"): the presets are Today, Yesterday,
 * This week and This month first; typed filters (document number, item code / description, job
 * worker) are pills of their own; approval status and age buckets come from the page; a page's
 * yes/no scopes ("Pending for PO", "GRN pending") are toggle pills; every person picker reads the
 * one shared employee list (useEmployees). All of them go to the server and combine with AND.
 */
import { useState, useRef, useEffect, useId, type ReactNode } from 'react';
import { ChevronDown, X, CalendarDays, AlertCircle, Check, Plus, Search, ArrowUp, ArrowDown, SlidersHorizontal } from 'lucide-react';
import { Button, MenuList, Popover, menuKeyNav, useMenuAutofocus } from './ui';
import {
  useLookups, useSupplierSearch, useItemSearch, useEmployees, employeeLabel, useItemsById, useSuppliersById, useItemMasterIndentTypes,
  masterSearchEmptyText, CATEGORY_LABEL, type LookupCategory,
} from '../lib/masters';
import { ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { today, daysAgo, startOfMonth, endOfMonth, startOfWeek, startOfYear, formatDate, bucketLabel, toShortUom } from '../lib/format';
import { isUsableUom } from '../lib/uomFormat';
import { statusMeta } from '../lib/status';
import type { FilterState } from '../lib/useFilters';

export type FilterKey =
  | 'dateRange' | 'supplier' | 'department' | 'costCentre'
  | 'indentType' | 'poType' | 'mainGroup' | 'itemType' | 'status' | 'machine' | 'uom'
  | 'user' | 'requester' | 'hod' | 'item' | 'qcStatus'
  | 'docNo' | 'itemText' | 'jobWorker' | 'approvalStatus' | 'orderStatus' | 'age'
  /** p8: the document's financial year (param fy): numbers restart every 1 April. */
  | 'financialYear';

/** The owner's presets first (Today, Yesterday, This week, This month), then the longer ranges. */
export const DATE_PRESETS = [
  { key: 'today', label: 'Today', from: today, to: today },
  { key: 'yesterday', label: 'Yesterday', from: () => daysAgo(1), to: () => daysAgo(1) },
  { key: 'week', label: 'This week', from: startOfWeek, to: today },
  { key: 'mtd', label: 'This month', from: () => startOfMonth(0), to: today },
  { key: 'prevMonth', label: 'Previous month', from: () => startOfMonth(1), to: () => endOfMonth(1) },
  { key: '7d', label: 'Last 7 days', from: () => daysAgo(7), to: today },
  { key: '30d', label: 'Last 30 days', from: () => daysAgo(30), to: today },
  { key: '3m', label: 'Last 3 months', from: () => startOfMonth(2), to: today },
  { key: '6m', label: 'Last 6 months', from: () => startOfMonth(5), to: today },
  { key: '12m', label: 'Last 12 months', from: () => startOfMonth(11), to: today },
  { key: 'ytd', label: 'This year', from: startOfYear, to: today },
];

/** The preset a from/to pair is, if any (the first that matches: on a Monday "This week" is "Today"). */
export function datePresetFor(dateFrom?: string, dateTo?: string): (typeof DATE_PRESETS)[number] | undefined {
  if (!dateFrom || !dateTo) return undefined;
  return DATE_PRESETS.find((p) => p.from() === dateFrom && p.to() === dateTo);
}

const CATEGORY_FOR: Partial<Record<FilterKey, LookupCategory>> = {
  department: 'DEPARTMENT',
  costCentre: 'COST_CENTRE',
  indentType: 'INDENT_TYPE', // options: Item Master column L's Indent Types + the older types documents carry
  // A PO's type is its indents' Indent Type (owner, 2026-12-01 evening): the same options; the param
  // stays poTypeId (bookmarks), and the server also matches an older PO's legacy PO type.
  poType: 'INDENT_TYPE',
  mainGroup: 'MAIN_GROUP',
  itemType: 'ITEM_TYPE',
  machine: 'MACHINE',
  uom: 'UOM',
};

const PARAM_FOR: Record<FilterKey, string> = {
  dateRange: 'dateFrom',
  supplier: 'supplierId',
  department: 'departmentId',
  costCentre: 'costCentreId',
  indentType: 'indentTypeId',
  poType: 'poTypeId',
  mainGroup: 'mainGroupId',
  itemType: 'itemTypeId',
  status: 'status',
  machine: 'machineId',
  uom: 'uomId',
  user: 'userId',
  requester: 'requesterUserId',
  hod: 'hodId',
  item: 'itemId',
  qcStatus: 'qcStatus',
  docNo: 'docNo',
  itemText: 'itemText',
  jobWorker: 'jobWorker',
  approvalStatus: 'approvalStatus',
  orderStatus: 'orderStatus',
  age: 'ageBucket',
  financialYear: 'fy',
};

/**
 * A multi-value filter's values. useFilters splits its own list keys; a key another screen keeps
 * as text (approvalStatus on Indent lines pending for PO) arrives as "A,B" and reads the same.
 */
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(String)
  : typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : []);

/** Typed "contains" filters: one text value each, sent as typed (trimmed). */
const TEXT_KEYS: ReadonlySet<FilterKey> = new Set<FilterKey>(['docNo', 'itemText', 'jobWorker']);

const TEXT_DEFAULTS: Partial<Record<FilterKey, { label: string; placeholder: string }>> = {
  docNo: { label: 'Document no', placeholder: 'Number contains…' },
  itemText: { label: 'Item code / description', placeholder: 'Code or description contains…' },
  jobWorker: { label: 'Job worker', placeholder: 'Job worker name contains…' },
};

/** Age of a pending document, in the buckets every ageing view uses (lib/format bucketLabel). */
const AGE_OPTIONS = ['0-7', '8-15', '16-30', '31-60', '60+'].map((value) => ({ value, label: bucketLabel(value) }));

const QC_STATUS_OPTIONS = [
  'PENDING_QC', 'QC_IN_PROGRESS', 'QC_PASSED', 'QC_FAILED', 'ACCEPTED_WITH_DEVIATION', 'ON_HOLD', 'CANCELLED', 'NOT_APPLICABLE',
  // An inspection a GRN cancel closed (migration 029) is not a cancelled document, so it keeps its own words.
].map((value) => ({ value, label: value === 'CANCELLED' ? 'QC closed (GRN cancelled)' : statusMeta(value).label }));

/** Which dimensions get a pill of their own when a page does not say. */
const PILL_PRIORITY: FilterKey[] = [
  'supplier', 'status', 'orderStatus', 'qcStatus', 'department', 'item', 'uom', 'machine', 'indentType', 'poType',
  'mainGroup', 'itemType', 'costCentre', 'user', 'requester', 'hod',
  'docNo', 'approvalStatus', 'itemText', 'jobWorker', 'age', 'financialYear',
];

const SCOPE_LABELS: Record<string, string> = {
  excludeCancelled: 'Cancelled excluded',
  eligibleOnly: 'Awaiting purchase order only',
};

export function FilterBar({
  filters, setFilters, clearFilters, activeCount,
  show = ['dateRange', 'supplier', 'department', 'costCentre'],
  primary,
  statusOptions,
  approvalStatusOptions,
  orderStatusOptions,
  financialYearOptions,
  labels,
  toggles,
  search,
  sort,
  advanced,
  activeChips,
  clearKeep = ['view', 'tab'],
  onClearAll,
  extra,
  children,
}: {
  filters: FilterState;
  setFilters: (patch: Partial<FilterState>) => void;
  clearFilters: (keep?: string[]) => void;
  activeCount: number;
  show?: FilterKey[];
  /** The (up to two) dimensions that always get a pill; the rest go under "+ Filter". */
  primary?: FilterKey[];
  statusOptions?: { value: string; label: string }[];
  /** The page's approval states (indent HOD approval, requisition HOD status …); without them no pill. */
  approvalStatusOptions?: { value: string; label: string }[];
  orderStatusOptions?: { value: string; label: string }[];
  /** p8: the FYs the page's register holds (lib/financialYear useFinancialYears); without them no pill. */
  financialYearOptions?: { value: string; label: string }[];
  /** A page's own word for a dimension ("Indent no" for docNo). */
  labels?: Partial<Record<FilterKey, string>>;
  /** Yes/no scopes the server applies with `param=true` ("Pending for PO", "GRN pending"). */
  toggles?: { param: string; label: string; title?: string }[];
  search?: {
    value?: string;
    onChange: (value: string | undefined) => void;
    placeholder?: string;
    ariaLabel?: string;
    width?: number;
  };
  sort?: {
    options: { value: string; label: string }[];
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    onChange: (sortBy?: string, sortDir?: 'asc' | 'desc') => void;
    label?: string;
  };
  advanced?: {
    open: boolean;
    onToggle: () => void;
    count?: number;
    label?: string;
  };
  activeChips?: { key: string; label: string; onRemove: () => void }[];
  clearKeep?: string[];
  onClearAll?: () => void;
  extra?: ReactNode;
  children?: ReactNode;
}) {
  const { data: lookups } = useLookups();
  const { can } = useAuth();
  // Indent Type filter (and the PO type filter, which is the same thing) = Item Master column L's
  // types, then the older types documents carry.
  const indentTypeFilter = useItemMasterIndentTypes(true, show.includes('indentType') || show.includes('poType'));

  /* ── User & HOD options: the shared employee list, the inactive after the active (old documents name them) ── */
  const { data: users } = useEmployees({ includeInactive: true });
  const userNames = useRef(new Map<string, string>());
  for (const u of users) {
    userNames.current.set(String(u.id), employeeLabel(u));
  }

  /* ── Supplier search ────────────────────────────────────────────────────── */
  const supplierFilter = show.includes('supplier') && can('supplier.view');
  const [supplierTerm, setSupplierTerm] = useState('');
  const [debouncedSupplierTerm, setDebouncedSupplierTerm] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSupplierTerm(supplierTerm.trim()), 250);
    return () => window.clearTimeout(t);
  }, [supplierTerm]);
  const { data: suppliers, error: supplierError } = useSupplierSearch(debouncedSupplierTerm, supplierFilter);
  const supplierNames = useRef(new Map<string, string>());
  for (const s of suppliers ?? []) supplierNames.current.set(String(s.id), s.supplier_name);

  /* ── Item search ────────────────────────────────────────────────────────── */
  // Asked only where the bar shows an item filter to a user who may search items: it
  // searched on every list for every user, and a role without item.view drew a 403 each time.
  const itemFilter = show.includes('item') && can('item.view');
  const [itemTerm, setItemTerm] = useState('');
  const [debouncedItemTerm, setDebouncedItemTerm] = useState('');
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedItemTerm(itemTerm.trim()), 250);
    return () => window.clearTimeout(t);
  }, [itemTerm]);
  const { data: items, error: itemError } = useItemSearch(debouncedItemTerm, itemFilter);
  const itemNames = useRef(new Map<string, string>());
  for (const i of items ?? []) itemNames.current.set(String(i.id), `${i.item_code} - ${i.item_description}`);

  /* ── Names for ids that arrived in the address ─────────────────────────────
     A drill-down or a bookmark names its supplier or item by id; the pill showed
     "#10039" because only the current search results were named (C41). The ones
     not named yet are looked up once, by id. */
  const idsOf = (param: string) => (filters[param] as string[] | undefined) ?? [];
  const { data: namedSuppliers } = useSuppliersById(idsOf('supplierId').filter((id) => !supplierNames.current.has(id)), supplierFilter);
  for (const s of namedSuppliers ?? []) supplierNames.current.set(String(s.id), s.supplier_name);
  const { data: namedItems } = useItemsById(idsOf('itemId').filter((id) => !itemNames.current.has(id)), itemFilter);
  for (const i of namedItems ?? []) itemNames.current.set(String(i.id), `${i.item_code} - ${i.item_description}`);

  /** A searchable picker's empty list: the refusal, when the user may not search it at all. */
  const refused = (right: string) => new ApiError(403, 'AUTHORIZATION_ERROR', `Requires ${right}.`);

  const labelFor = (key: FilterKey, id: string): string => {
    if (key === 'supplier') return supplierNames.current.get(id) ?? `#${id}`;
    if (key === 'user' || key === 'hod' || key === 'requester') return userNames.current.get(id) ?? `#${id}`;
    if (key === 'item') return itemNames.current.get(id) ?? `#${id}`;
    if (key === 'status') return statusOptions?.find((o) => o.value === id)?.label ?? statusMeta(id).label;
    if (key === 'qcStatus') return statusMeta(id).label;
    if (key === 'approvalStatus') return approvalStatusOptions?.find((o) => o.value === id)?.label ?? statusMeta(id).label;
    if (key === 'orderStatus') return orderStatusOptions?.find((o) => o.value === id)?.label ?? statusMeta(id).label;
    if (key === 'age') return bucketLabel(id);
    if (key === 'financialYear') return `FY ${id}`;
    if (key === 'indentType' || key === 'poType') {
      const hit = indentTypeFilter.options.find((o) => String(o.value) === id);
      if (hit) return hit.label;
      // A bookmark from before 2026-12-02 may name a (retired) legacy PO type.
      const legacy = key === 'poType' ? lookups?.PO_TYPE?.find((o) => String(o.id) === id) : undefined;
      if (legacy) return legacy.name;
    }
    const category = CATEGORY_FOR[key];
    if (!category || !lookups) return `#${id}`;
    const rawName = lookups[category]?.find((o) => String(o.id) === id)?.name;
    if (!rawName) return `#${id}`;
    return key === 'uom' ? toShortUom(rawName) : rawName;
  };

  const dimLabel = (key: FilterKey): string => {
    const own = labels?.[key];
    if (own) return own;
    const typed = TEXT_DEFAULTS[key];
    if (typed) return typed.label;
    if (key === 'approvalStatus') return 'Approval status';
    if (key === 'orderStatus') return 'Order status';
    if (key === 'age') return 'Age';
    if (key === 'financialYear') return 'Financial year';
    if (key === 'status') return 'Status';
    if (key === 'qcStatus') return 'QC status';
    if (key === 'user') return 'Employee';
    if (key === 'requester') return 'Requested By';
    if (key === 'hod') return 'HOD';
    if (key === 'item') return 'Item';
    if (key === 'supplier') return 'Supplier';
    if (key === 'uom') return 'UOM';
    const c = CATEGORY_FOR[key];
    return c ? CATEGORY_LABEL[c] : key;
  };

  const selectedOf = (key: FilterKey): string[] => {
    const v = filters[PARAM_FOR[key]];
    if (TEXT_KEYS.has(key)) return typeof v === 'string' && v.trim() ? [v] : [];
    return listOf(v);
  };

  const toggleValue = (param: string, value: string) => {
    const current = listOf(filters[param]);
    const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
    setFilters({ [param]: next });
  };

  /* ── Which dimensions show as pills ─────────────────────────────────────── */
  // A supplier or item filter the user may not search still shows, and can be cleared,
  // while the address applies one: it went on filtering the list with no pill to say so.
  const dims: FilterKey[] = show.filter((k) => k !== 'dateRange')
    .filter((k) => (k === 'supplier' ? supplierFilter || idsOf('supplierId').length > 0
      : k === 'item' ? itemFilter || idsOf('itemId').length > 0
        : k === 'status' ? Boolean(statusOptions)
          : k === 'approvalStatus' ? Boolean(approvalStatusOptions)
            : k === 'orderStatus' ? Boolean(orderStatusOptions)
              : k === 'financialYear' ? Boolean(financialYearOptions?.length) || selectedOf(k).length > 0 : true));
  const defaults = (primary ?? [...dims].sort((a, b) => PILL_PRIORITY.indexOf(a) - PILL_PRIORITY.indexOf(b))).filter((k) => dims.includes(k)).slice(0, 2);
  const [revealed, setRevealed] = useState<FilterKey[]>([]);
  const [autoOpen, setAutoOpen] = useState<FilterKey | null>(null);
  const pills = dims.filter((k) => defaults.includes(k) || revealed.includes(k) || selectedOf(k).length > 0);
  const more = dims.filter((k) => !pills.includes(k));

  const pickerFor = (key: FilterKey): ReactNode => {
    const param = PARAM_FOR[key];
    const selected = selectedOf(key);
    const onToggle = (v: string) => toggleValue(param, v);
    switch (key) {
      case 'user':
      case 'hod':
      case 'requester':
        return (
          <MultiPicker
            label={dimLabel(key)}
            options={users
              .filter((u) => {
                if (key === 'hod' && !u.isHod) return false;
                const deptIds = (filters.departmentId as string[]) ?? [];
                return deptIds.length === 0 || (u.departmentId != null && deptIds.includes(String(u.departmentId)));
              })
              .map((u) => ({
                value: String(u.id),
                label: `${employeeLabel(u)}${u.departmentName ? ' · ' + u.departmentName : ''}${u.isActive === false ? ' · inactive' : ''}`,
              }))}
            selected={selected}
            onToggle={onToggle}
          />
        );
      case 'supplier':
        return (
          <MultiPicker
            label="Supplier"
            options={(suppliers ?? []).map((s) => ({ value: String(s.id), label: s.supplier_name }))}
            selected={selected}
            onToggle={onToggle}
            onSearch={setSupplierTerm}
            emptyText={masterSearchEmptyText('supplier', supplierTerm.trim(), supplierFilter ? supplierError : refused('supplier.view'))}
          />
        );
      case 'item':
        return (
          <MultiPicker
            label="Item"
            options={(items ?? []).map((i) => ({ value: String(i.id), label: `${i.item_code} · ${i.item_description}` }))}
            selected={selected}
            onToggle={onToggle}
            onSearch={setItemTerm}
            emptyText={masterSearchEmptyText('item', itemTerm.trim(), itemFilter ? itemError : refused('item.view'))}
          />
        );
      case 'qcStatus':
        return <MultiPicker label="QC status" options={QC_STATUS_OPTIONS} selected={selected} onToggle={onToggle} />;
      case 'status':
        return <MultiPicker label="Status" options={statusOptions ?? []} selected={selected} onToggle={onToggle} />;
      case 'approvalStatus':
        return <MultiPicker label={dimLabel(key)} options={approvalStatusOptions ?? []} selected={selected} onToggle={onToggle} />;
      case 'orderStatus':
        return <MultiPicker label={dimLabel(key)} options={orderStatusOptions ?? []} selected={selected} onToggle={onToggle} />;
      case 'age':
        return <MultiPicker label={dimLabel(key)} options={AGE_OPTIONS} selected={selected} onToggle={onToggle} />;
      case 'financialYear':
        return <MultiPicker label={dimLabel(key)} options={financialYearOptions ?? []} selected={selected} onToggle={onToggle} />;
      default: {
        const category = CATEGORY_FOR[key]!;
        const opts = key === 'indentType' || key === 'poType'
          ? indentTypeFilter.options.map((o) => ({ value: String(o.value), label: o.label }))
          : key === 'uom'
            ? (lookups?.[category] ?? [])
                .filter((o) => isUsableUom(o.name || o.code))
                .map((o) => ({ value: String(o.id), label: toShortUom(o.name || o.code) }))
            : (lookups?.[category] ?? []).map((o) => ({ value: String(o.id), label: o.name }));
        return (
          <MultiPicker
            label={CATEGORY_LABEL[category]}
            options={opts}
            selected={selected}
            onToggle={onToggle}
          />
        );
      }
    }
  };

  // Scopes a KPI card drills in with (backend domain/metrics.ts), so the list says why it
  // holds what the number counts, and the scope can be removed like any filter. A scope the
  // page offers as a toggle shows as that toggle instead.
  const toggleParams = new Set((toggles ?? []).map((t) => t.param));
  const scopes = Object.entries(SCOPE_LABELS).filter(([param]) => filters[param] === 'true' && !toggleParams.has(param));

  return (
    <div style={{ marginBottom: 'var(--space-3)' }}>
      <div className="filter-bar" role="group" aria-label="Filters">
        {search && (
          <FilterBarSearch
            value={search.value}
            onChange={search.onChange}
            placeholder={search.placeholder}
            ariaLabel={search.ariaLabel}
            width={search.width}
          />
        )}

        {show.includes('dateRange') && (
          <DateRangeFilter
            dateFrom={filters.dateFrom as string | undefined}
            dateTo={filters.dateTo as string | undefined}
            onApply={(from, to) => setFilters({ dateFrom: from, dateTo: to })}
          />
        )}

        {pills.map((key) => {
          const selected = selectedOf(key);
          const first = selected[0];
          if (TEXT_KEYS.has(key)) {
            return (
              <FilterPill
                key={key}
                label={dimLabel(key)}
                summary={first}
                onClear={() => setFilters({ [PARAM_FOR[key]]: undefined })}
                defaultOpen={autoOpen === key}
              >
                {(close) => (
                  <TextFilterForm
                    label={dimLabel(key)}
                    placeholder={TEXT_DEFAULTS[key]?.placeholder ?? 'Contains…'}
                    value={first ?? ''}
                    onApply={(v) => { setFilters({ [PARAM_FOR[key]]: v || undefined }); close(); }}
                  />
                )}
              </FilterPill>
            );
          }
          return (
            <FilterPill
              key={key}
              label={dimLabel(key)}
              summary={first ? `${labelFor(key, first)}${selected.length > 1 ? ` +${selected.length - 1}` : ''}` : undefined}
              onClear={() => setFilters({ [PARAM_FOR[key]]: undefined })}
              defaultOpen={autoOpen === key}
            >
              {pickerFor(key)}
            </FilterPill>
          );
        })}

        {(toggles ?? []).map((t) => {
          const on = filters[t.param] === 'true';
          return (
            <span key={t.param} className={`filter-pill ${on ? 'is-applied' : ''}`}>
              <button
                type="button"
                className="filter-pill-main"
                aria-pressed={on}
                title={t.title}
                onClick={() => setFilters({ [t.param]: on ? undefined : 'true' })}
              >
                {on && <Check size={13} aria-hidden />}
                <span>{t.label}</span>
              </button>
            </span>
          );
        })}

        {scopes.map(([param, label]) => (
          <span key={param} className="chip chip-neutral" style={{ flexShrink: 0 }}>
            {label}
            <button type="button" aria-label={`Remove filter: ${label}`} onClick={() => setFilters({ [param]: undefined })}>
              <X size={12} />
            </button>
          </span>
        ))}

        {more.length > 0 && (
          <AddFilterMenu
            options={more.map((k) => ({ key: k, label: dimLabel(k) }))}
            onPick={(k) => { setRevealed((r) => [...r, k]); setAutoOpen(k); }}
          />
        )}

        {advanced && (
          <span className={`filter-pill ${(advanced.open || (advanced.count ?? 0) > 0) ? 'is-applied' : ''}`}>
            <button
              type="button"
              className="filter-pill-main"
              aria-expanded={advanced.open}
              onClick={advanced.onToggle}
            >
              <SlidersHorizontal size={13} aria-hidden />
              <span>{advanced.label ?? 'Advanced filters'}{advanced.count ? ` (${advanced.count})` : ''}</span>
            </button>
          </span>
        )}

        {children}

        <div className="spacer" style={{ flexShrink: 0 }} />

        {sort && sort.options.length > 0 && (
          <FilterBarSort
            options={sort.options}
            sortBy={sort.sortBy}
            sortDir={sort.sortDir}
            onChange={sort.onChange}
            label={sort.label}
          />
        )}

        {extra}

        {activeCount > 0 && (
          <Button
            variant="ghost" size="sm" icon={<X size={14} />}
            onClick={() => {
              setRevealed([]);
              clearFilters(clearKeep);
              onClearAll?.();
            }}
            style={{ flexShrink: 0 }}
          >
            Clear all ({activeCount})
          </Button>
        )}
      </div>
      {activeChips && activeChips.length > 0 && (
        <div
          className="row"
          style={{ gap: 'var(--space-1-5, 6px)', flexWrap: 'wrap', marginTop: 'var(--space-1-5, 6px)', alignItems: 'center' }}
          aria-label="Active filters"
        >
          {activeChips.map((chip) => (
            <span key={chip.key} className="chip chip-neutral" style={{ flexShrink: 0 }}>
              <span>{chip.label}</span>
              <button type="button" aria-label={`Remove filter: ${chip.label}`} onClick={chip.onRemove}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** "+ Filter": the dimensions that have no pill yet. */
function AddFilterMenu({ options, onPick }: { options: { key: FilterKey; label: string }[]; onPick: (k: FilterKey) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  useMenuAutofocus(open, menuId);
  return (
    <>
      <Button ref={ref} variant="ghost" size="sm" icon={<Plus size={14} />} onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}>
        Filter
      </Button>
      <Popover anchorRef={ref} open={open} onClose={() => setOpen(false)}>
        <div id={menuId} role="menu" aria-label="Add a filter" className="menu-list" onKeyDown={menuKeyNav}>
          <MenuList
            items={options.map((o) => ({ key: o.key, label: o.label }))}
            onAction={(a) => { setOpen(false); onPick(a.key as FilterKey); }}
          />
        </div>
      </Popover>
    </>
  );
}

/**
 * Date range: presets marked with a check (not a primary-coloured button),
 * a single date, and a custom from/to with validation. Exported for the screens
 * that keep their own filter row (registers, audit log, job work).
 */
export function DateRangeFilter({
  dateFrom, dateTo, onApply,
}: {
  dateFrom?: string;
  dateTo?: string;
  onApply: (from?: string, to?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [fromVal, setFromVal] = useState(dateFrom ?? '');
  const [toVal, setToVal] = useState(dateTo ?? '');
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setFromVal(dateFrom ?? '');
    setToVal(dateTo ?? '');
  }, [dateFrom, dateTo]);

  const activePreset = datePresetFor(dateFrom, dateTo);
  const isInvalid = Boolean(fromVal && toVal && fromVal > toVal);
  const applied = Boolean(dateFrom || dateTo);

  const displayLabel = activePreset
    ? activePreset.label
    : dateFrom && dateTo
      ? dateFrom === dateTo ? formatDate(dateFrom) : `${formatDate(dateFrom)} – ${formatDate(dateTo)}`
      : dateFrom
        ? `From ${formatDate(dateFrom)}`
        : dateTo
          ? `Up to ${formatDate(dateTo)}`
          : 'Date range';

  const apply = (f?: string, t?: string) => { onApply(f, t); setOpen(false); triggerRef.current?.focus(); };

  return (
    <>
      <span className={`filter-pill ${applied ? 'is-applied' : ''}`}>
        <button
          ref={triggerRef}
          type="button"
          className="filter-pill-main"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <CalendarDays size={14} aria-hidden />
          <span>{applied ? `Date: ${displayLabel}` : 'Date range'}</span>
          <ChevronDown size={13} aria-hidden style={{ opacity: 0.7 }} />
        </button>
        {applied && (
          <button type="button" className="filter-pill-clear" onClick={() => onApply(undefined, undefined)} aria-label="Clear date range">
            <X size={13} />
          </button>
        )}
      </span>

      <Popover anchorRef={triggerRef} open={open} onClose={() => setOpen(false)} role="dialog" label="Date range">
        <div style={{ width: 300, padding: 'var(--space-2)' }}>
          <div className="menu-label">Presets</div>
          <div role="listbox" aria-label="Date presets" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 2 }}>
            {DATE_PRESETS.map((p) => {
              const on = activePreset?.key === p.key;
              return (
                <button
                  key={p.key}
                  type="button"
                  role="option"
                  aria-selected={on}
                  className="menu-item"
                  style={{ minHeight: 30, fontWeight: on ? 600 : 400 }}
                  onClick={() => { const f = p.from(); const t = p.to(); setFromVal(f); setToVal(t); apply(f, t); }}
                >
                  <span style={{ width: 16, display: 'grid', placeItems: 'center' }}>{on && <Check size={15} strokeWidth={2.5} style={{ color: 'var(--accent)' }} />}</span>
                  {p.label}
                </button>
              );
            })}
          </div>

          <div className="menu-sep" />
          <div className="menu-label">Single date</div>
          <div style={{ padding: '0 var(--space-2-5) var(--space-2)' }}>
            <input
              type="date"
              className="input input-sm"
              aria-label="Single date"
              value={fromVal && fromVal === toVal ? fromVal : ''}
              onChange={(e) => { const v = e.target.value; if (v) { setFromVal(v); setToVal(v); apply(v, v); } }}
            />
          </div>

          <div className="menu-sep" />
          <div className="menu-label">Custom range</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--space-2)', padding: '0 var(--space-2-5)' }}>
            <label className="field">
              <span className="field-label">From</span>
              <input type="date" className="input input-sm" value={fromVal} onChange={(e) => setFromVal(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">To</span>
              <input type="date" className="input input-sm" value={toVal} onChange={(e) => setToVal(e.target.value)} aria-invalid={isInvalid || undefined} />
            </label>
          </div>
          {isInvalid && (
            <div className="field-error" style={{ padding: '6px var(--space-2-5) 0' }} role="alert">
              <AlertCircle size={12} aria-hidden /> From date cannot be later than To date.
            </div>
          )}

          <div className="row" style={{ justifyContent: 'flex-end', gap: 'var(--space-2)', padding: 'var(--space-3) var(--space-2-5) var(--space-1)' }}>
            <Button variant="ghost" size="sm" onClick={() => { setFromVal(''); setToVal(''); apply(undefined, undefined); }}>
              Reset
            </Button>
            <Button variant="primary" size="sm" disabled={isInvalid} onClick={() => { if (!isInvalid) apply(fromVal || undefined, toVal || undefined); }}>
              Apply
            </Button>
          </div>
        </div>
      </Popover>
    </>
  );
}

/**
 * One pill per filter dimension. With a value it shows the value and an ×;
 * clicking opens a small searchable checklist under it.
 */
function FilterPill({
  label, summary, onClear, children, defaultOpen,
}: {
  label: string; summary?: string; onClear: () => void; defaultOpen?: boolean;
  /** The popover's content; a function gets `close` (a typed filter closes on Apply). */
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (defaultOpen) setOpen(true); }, [defaultOpen]);

  return (
    <>
      <span className={`filter-pill ${summary ? 'is-applied' : ''}`}>
        <button
          ref={triggerRef}
          type="button"
          className="filter-pill-main"
          onClick={() => setOpen((v) => !v)}
          aria-haspopup="dialog"
          aria-expanded={open}
        >
          <span className="truncate" style={{ maxWidth: 240 }}>{summary ? `${label}: ${summary}` : label}</span>
          <ChevronDown size={13} aria-hidden style={{ opacity: 0.7, transform: open ? 'rotate(180deg)' : undefined, transition: 'transform var(--dur-2) var(--ease-standard)' }} />
        </button>
        {summary && (
          <button type="button" className="filter-pill-clear" onClick={onClear} aria-label={`Clear ${label} filter`}>
            <X size={13} />
          </button>
        )}
      </span>

      <Popover anchorRef={triggerRef} open={open} onClose={() => setOpen(false)} minWidth={260} role="dialog" label={`${label} filter`}>
        <div style={{ padding: 'var(--space-2)', width: 300, maxWidth: 'calc(100vw - 32px)' }}>
          {typeof children === 'function' ? children(() => { setOpen(false); triggerRef.current?.focus(); }) : children}
        </div>
      </Popover>
    </>
  );
}

/** A typed filter's box: applied on Enter or Apply (one request, not one per keystroke); empty clears it. */
function TextFilterForm({
  label, placeholder, value, onApply,
}: { label: string; placeholder: string; value: string; onApply: (value: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <form
      className="field"
      style={{ margin: 0, gap: 6 }}
      onSubmit={(e) => { e.preventDefault(); onApply(draft.trim()); }}
    >
      <input
        className="input input-sm"
        placeholder={placeholder}
        aria-label={label}
        value={draft}
        maxLength={100}
        onChange={(e) => setDraft(e.target.value)}
        autoFocus
      />
      <div className="row" style={{ justifyContent: 'flex-end', gap: 'var(--space-2)' }}>
        <Button type="button" variant="ghost" size="sm" onClick={() => onApply('')}>Clear</Button>
        <Button type="submit" variant="primary" size="sm">Apply</Button>
      </div>
    </form>
  );
}

/** Compact multi-select rendered as a scrollable checkbox list, used inside a FilterPill popover. */
function MultiPicker({
  label, options, selected, onToggle, onSearch, emptyText,
}: {
  label: string;
  options: { value: string; label: string }[];
  selected: string[];
  onToggle: (value: string) => void;
  /** Search on the server instead of filtering `options` — for lists too long to preload. */
  onSearch?: (term: string) => void;
  /** What an empty list says, when the search can say more (a refusal, a failure). */
  emptyText?: string;
}) {
  const [term, setTerm] = useState('');
  const filtered = onSearch || !term
    ? options
    : options.filter((o) => o.label.toLowerCase().includes(term.toLowerCase()));

  return (
    <div className="field" style={{ margin: 0, gap: 6 }}>
      {(onSearch || options.length > 6) && (
        <div style={{ position: 'relative' }}>
          <Search size={14} aria-hidden style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-4)' }} />
          <input
            className="input input-sm"
            placeholder={`Search ${label.toLowerCase()}…`}
            aria-label={`Search ${label.toLowerCase()}`}
            value={term}
            onChange={(e) => { setTerm(e.target.value); onSearch?.(e.target.value); }}
            style={{ paddingLeft: 28 }}
            autoFocus
          />
        </div>
      )}
      <div style={{ maxHeight: 260, overflowY: 'auto' }} role="group" aria-label={label}>
        {filtered.length === 0 && (
          <div style={{ padding: 8, fontSize: 'var(--fs-13)', color: 'var(--text-3)', textAlign: 'center' }}>
            {emptyText ?? (onSearch && !term ? `Type to search ${label.toLowerCase()}` : 'No options')}
          </div>
        )}
        {filtered.map((o) => (
          <label key={o.value} className="check-row" style={{ padding: '4px 6px', fontSize: 'var(--fs-13)' }}>
            <input
              type="checkbox" className="checkbox"
              checked={selected.includes(o.value)}
              onChange={() => onToggle(o.value)}
            />
            <span className="truncate">{o.label}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** Inline debounced search box inside FilterBar; submits immediately on Enter or clear ×. */
function FilterBarSearch({
  value, onChange, placeholder = 'Search…', ariaLabel = 'Search table', width = 220,
}: {
  value?: string;
  onChange: (value: string | undefined) => void;
  placeholder?: string;
  ariaLabel?: string;
  width?: number;
}) {
  const committed = value ?? '';
  const [draft, setDraft] = useState(committed);
  useEffect(() => { setDraft(committed); }, [committed]);
  useEffect(() => {
    const trimmed = draft.trim();
    if (trimmed === committed) return;
    const t = window.setTimeout(() => onChange(trimmed || undefined), 300);
    return () => window.clearTimeout(t);
  }, [draft, committed, onChange]);

  return (
    <form
      onSubmit={(e) => { e.preventDefault(); onChange(draft.trim() || undefined); }}
      style={{ position: 'relative', width, maxWidth: '100%', flexShrink: 0 }}
    >
      <Search size={14} aria-hidden style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-4)', pointerEvents: 'none' }} />
      <input
        className="input input-sm"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        style={{ paddingLeft: 28, paddingRight: draft ? 26 : 10, height: 'var(--control-h-sm)', width: '100%' }}
      />
      {draft && (
        <button
          type="button"
          onClick={() => { setDraft(''); onChange(undefined); }}
          aria-label="Clear search"
          style={{
            position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)',
            color: 'var(--text-4)', display: 'grid', placeItems: 'center', padding: 2,
          }}
        >
          <X size={13} />
        </button>
      )}
    </form>
  );
}

/** Inline Sort selector + Asc/Desc direction toggle for FilterBar. */
function FilterBarSort({
  options, sortBy, sortDir = 'desc', onChange, label = 'Sort',
}: {
  options: { value: string; label: string }[];
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  onChange: (sortBy?: string, sortDir?: 'asc' | 'desc') => void;
  label?: string;
}) {
  const sortId = useId();
  const current = sortBy || options[0]?.value || '';
  return (
    <div className="row" style={{ gap: 4, alignItems: 'center', flexShrink: 0 }}>
      <label className="sr-only" htmlFor={sortId}>{label}</label>
      <select
        id={sortId}
        className="select select-sm"
        value={current}
        onChange={(e) => onChange(e.target.value || undefined, sortDir)}
        aria-label={label}
        style={{ height: 'var(--control-h-sm)', fontSize: 'var(--fs-13)', width: 'auto', minWidth: 135 }}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => onChange(current || undefined, sortDir === 'asc' ? 'desc' : 'asc')}
        title={sortDir === 'asc' ? 'Ascending — click to switch to descending' : 'Descending — click to switch to ascending'}
        aria-label={`Sort direction: ${sortDir === 'asc' ? 'ascending' : 'descending'}`}
        style={{ height: 'var(--control-h-sm)', paddingInline: 8 }}
      >
        {sortDir === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />}
      </button>
    </div>
  );
}
