/**
 * Item and supplier pickers that search the WHOLE master, not a preloaded slice.
 *
 * Every form used to fetch the first 50 items (or suppliers) once and let the
 * search box filter only those. With 12,000+ items and 1,400 suppliers that
 * meant a user could type an exact item code and be told "No matches": the
 * record existed, it was simply not among the 50 that had been loaded. The
 * visible symptom was that only items and suppliers early in the alphabet were
 * ever chosen.
 *
 * These wrap `SearchSelect` with a server search (`/items/search`,
 * `/suppliers/search`), debounced, and always keep the currently chosen record
 * showing even when it is not part of the latest result list. A search the server
 * refuses or that fails says so in place of "No item found" (C40).
 */
import { useMemo, useState } from 'react';
import { SearchSelect, Button, type Option } from './ui';
import { useDebounced } from './simple';
import { Maximize2 } from 'lucide-react';
import {
  useItemSearch, useSupplierSearch, useEmployees, uniqueEmployees, employeeLabel, masterSearchEmptyText, isUnclassifiedUnder,
  type ItemOption, type SupplierOption, type EmployeeOption,
} from '../lib/masters';
import { ItemPickerDialog } from './ItemPickerDialog';

export function ItemSelect({
  value, onChange, selectedCode, selectedDescription, placeholder = 'Type item code or name…',
  disabled, invalid, excludeIds, indentTypeId, allowUnclassified = false, includeUnclassified = false,
}: {
  value: number | null;
  onChange: (id: number | null, item: ItemOption | null) => void;
  /** The chosen item's own code/description, so it shows even when not in the current results. */
  selectedCode?: string;
  selectedDescription?: string;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  /** Items to leave out of the results — e.g. ones already on the document. */
  excludeIds?: ReadonlySet<number>;
  /** Only the items Item Master column L files under this Indent Type. */
  indentTypeId?: number | null;
  /** indent.item_type_rule allows items column L does not classify: the enlarged picker offers its toggle. */
  allowUnclassified?: boolean;
  /** List those unclassified items too, after the type's own (badged "Unclassified"). */
  includeUnclassified?: boolean;
}) {
  const [term, setTerm] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const settled = useDebounced(term.trim(), 250);
  const { data, isFetching, error } = useItemSearch(settled, true, indentTypeId, 250, 0, allowUnclassified && includeUnclassified);

  const options = useMemo<Option[]>(
    () => (data ?? [])
      .filter((it) => !excludeIds?.has(it.id) || it.id === value)
      .map((it) => {
        const distinctName = it.item_name && it.item_name.trim() && it.item_name.trim().toLowerCase() !== it.item_description.trim().toLowerCase()
          ? it.item_name.trim()
          : '';
        return {
          value: it.id,
          label: it.item_code,
          sublabel: distinctName ? `${distinctName} — ${it.item_description}` : it.item_description,
          meta: [
            isUnclassifiedUnder(it, indentTypeId) ? 'Unclassified' : null,
            it.uom_code, it.live_stock_qty != null ? `Stock: ${Number(it.live_stock_qty).toFixed(1)}` : null,
          ].filter(Boolean).join(' · ') || undefined,
        };
      }),
    [data, excludeIds, value, indentTypeId],
  );

  return (
    <div className="row items-center" style={{ gap: 4, width: '100%' }}>
      <div className="grow" style={{ minWidth: 0 }}>
        <SearchSelect
          value={value}
          options={options}
          onSearch={setTerm}
          searching={isFetching || term.trim() !== settled}
          selectedOption={value != null && selectedCode ? { value, label: selectedCode, sublabel: selectedDescription } : null}
          placeholder={placeholder}
          disabled={disabled}
          invalid={invalid}
          emptyText={masterSearchEmptyText('item', term.trim(), error, indentTypeId)}
          onChange={(v) => {
            if (v === null) { onChange(null, null); return; }
            const id = Number(v);
            onChange(id, (data ?? []).find((it) => it.id === id) ?? null);
          }}
        />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        title="Open enlarged item search dialog"
        icon={<Maximize2 size={13} />}
        disabled={disabled}
        onClick={() => setPickerOpen(true)}
      />
      {pickerOpen && (
        <ItemPickerDialog
          open={pickerOpen}
          onClose={() => setPickerOpen(false)}
          selectedId={value}
          indentTypeId={indentTypeId}
          allowUnclassified={allowUnclassified}
          initialUnclassified={includeUnclassified}
          excludeIds={excludeIds}
          onSelect={(it) => {
            onChange(it.id, it);
          }}
        />
      )}
    </div>
  );
}

export function SupplierSelect({
  value, onChange, selectedName, placeholder = 'Type supplier name…', disabled, invalid, verifiedOnly = false,
}: {
  value: number | null;
  onChange: (id: number | null, supplier: SupplierOption | null) => void;
  /** The chosen supplier's own name, so it shows even when not in the current results. */
  selectedName?: string;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
  verifiedOnly?: boolean;
}) {
  const [term, setTerm] = useState('');
  const settled = useDebounced(term.trim(), 250);
  const { data, isFetching, error } = useSupplierSearch(settled, true, verifiedOnly);

  const options = useMemo<Option[]>(
    () => (data ?? []).map((s) => ({
      value: s.id, label: s.supplier_name,
      sublabel: [
        s.supplier_code,
        s.city,
        s.state,
        s.verification_status && s.verification_status !== 'VERIFIED' ? `(${s.verification_status.toLowerCase()})` : null,
      ].filter(Boolean).join(' · '),
    })),
    [data],
  );

  return (
    <SearchSelect
      value={value}
      options={options}
      onSearch={setTerm}
      searching={isFetching || term.trim() !== settled}
      selectedOption={value != null && selectedName ? { value, label: selectedName } : null}
      placeholder={placeholder}
      disabled={disabled}
      invalid={invalid}
      emptyText={masterSearchEmptyText('supplier', term.trim(), error)}
      onChange={(v) => {
        if (v === null) { onChange(null, null); return; }
        const id = Number(v);
        onChange(id, (data ?? []).find((s) => s.id === id) ?? null);
      }}
    />
  );
}

/**
 * The ONE Employee / Requested By list every module uses (Indent, PO, GRN, Requisition, Issue, Job Work...).
 * Source: GET /lookups/employees through useEmployees (lib/masters.ts): each person once, active employees
 * only, shown as "Name (Employee ID)" so two people with one name never read as a duplicate. A saved value
 * that is no longer in the active list (left the company, or a name imported from a sheet) is still shown
 * exactly as saved via `selectedName`; it is never silently replaced or cleared.
 */
export function requesterOptions(users: readonly EmployeeOption[] | undefined): Option[] {
  return uniqueEmployees(users).map((u) => ({
    value: u.id, label: employeeLabel(u), sublabel: u.departmentName ?? undefined,
  }));
}

export function RequesterSelect({
  value, onChange, selectedName, placeholder = 'Type employee name or ID…', disabled, invalid,
}: {
  value: number | null;
  onChange: (userId: number | null, user: EmployeeOption | null) => void;
  /** The saved requester's own name (e.g. from the record), so it shows even when not in the active list. */
  selectedName?: string | null;
  placeholder?: string;
  disabled?: boolean;
  invalid?: boolean;
}) {
  const { data, isLoading, error } = useEmployees();
  const options = useMemo(() => requesterOptions(data), [data]);
  return (
    <SearchSelect
      value={value}
      options={options}
      selectedOption={value != null && selectedName ? { value, label: selectedName } : null}
      placeholder={placeholder}
      disabled={disabled}
      invalid={invalid}
      emptyText={error ? 'The employee list could not be loaded.' : isLoading ? 'Loading employees…' : 'No employee matches'}
      onChange={(v) => {
        if (v === null) { onChange(null, null); return; }
        const id = Number(v);
        onChange(id, (data ?? []).find((u) => u.id === id) ?? null);
      }}
    />
  );
}
