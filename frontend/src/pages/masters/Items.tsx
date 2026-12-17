/**
 * Item Master (SRS §7.1).
 *
 * The detail drawer shows live balances and rate history — the "live quantity"
 * and "pending GRN quantity" the SRS asks for (§10), derived from the balance
 * views rather than stored on the item.
 */
import { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Pencil, Trash2, Download, ExternalLink, CheckCircle2, Copy } from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { useDownload, listExportPath } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useFilters, filterIdentity, drilldownLink } from '../../lib/useFilters';
import { useToast } from '../../components/Toast';
import { useLookupOptions, useItemMasterIndentTypes, fetchItemProfile } from '../../lib/masters';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import {
  Button, Card, CardBody, Drawer, Modal, Field, Input, Select, SearchSelect, Textarea, Checkbox, Badge, StatusBadge, ConfirmDialog, DetailItem, DetailGrid, SectionTitle, LoadingBlock, Tabs,
} from '../../components/ui';
import { StatTile } from '../../components/KpiCard';
import { SpecCell } from '../../components/SpecModal';
import { ItemSheetCheck } from './ItemSheetCheck';
import { TrendChart } from '../../components/charts';
import { money, qty, count, formatDate, text, percent } from '../../lib/format';

interface Item {
  id: number;
  item_code: string;
  item_description: string;
  item_type_id: number | null; item_type_name: string | null;
  department_id: number | null; department_name: string | null;
  cost_centre_id: number | null; cost_centre_name: string | null;
  main_group_id: number | null; main_group_name: string | null;
  sub_main_group_id: number | null; sub_main_group_name: string | null;
  indent_type_id: number | null; indent_type_name: string | null;
  uom_id: number | null; uom_code: string | null; uom_name: string | null;
  hsn_code: string;
  item_specification: string;
  standard_rate: string | null;
  reorder_level: string | null;
  min_stock: string | null;
  max_stock: string | null;
  reorder_qty: string | null;
  live_stock_qty: string;
  qc_rejected_qty?: string;
  qc_hold_qty?: string;
  qc_rework_qty?: string;
  qc_pending_qty?: string;
  gst_rate: string | null;
  is_active: boolean;
  /** p3-items (migration 068): the sheet's own Item Name and Rack ID, the item's lead time in days. */
  item_name?: string;
  rack_id?: string;
  qc_required?: boolean;
  urs_require?: boolean;
  is_imported?: boolean;
  imported_status?: 'YES' | 'NO' | 'VERIFICATION_REQUIRED' | null;
  imported_notes?: string | null;
  lead_time_days?: number | null;
  /** Where the Indent Type came from: SHEET (Item Master tab), MANUAL (set in the ERP) or null (not recorded). */
  indent_type_source?: 'SHEET' | 'MANUAL' | null;
}

/** "Lead time" as shown: whole days, or a dash when none is recorded (never a guessed 0). */
const leadTime = (d: number | null | undefined): string => (d === null || d === undefined ? '—' : `${d} day${d === 1 ? '' : 's'}`);
const indentSource = (i: Item): string =>
  !i.indent_type_id ? '' : i.indent_type_source === 'SHEET' ? 'Item Master sheet' : i.indent_type_source === 'MANUAL' ? 'Set in the ERP' : 'Not recorded';

interface ItemDetail extends Item {
  /**
   * The value and rates come only to users who may see purchase values (purchase orders or analysis);
   * for anyone else they are absent and rateHistory and suppliers are empty (GET /items/:id).
   */
  summary: { po_count: number; total_ordered_qty: string; total_received_qty: string; pending_qty: string; total_value?: string; avg_rate?: string; min_rate?: string | null; max_rate?: string | null };
  /** open_pending_qty: what this order still has to deliver, 0 unless it is issued and open (migration 031). */
  rateHistory: { po_date: string; po_no: string; po_id: number; final_rate: string; rate: string; discount_pct: string; po_qty: string; open_pending_qty: string; supplier_name: string; supplier_id: number }[];
  suppliers: { supplier_id: number; supplier_name: string; po_count: number; total_qty: string; total_value: string; avg_rate: string }[];
  openIndents: { indent_line_id: number; indent_id: number; indent_no: string; indent_date: string; indent_qty: string; ordered_qty: string; pending_qty: string }[];
  requisitions: {
    requisition_line_id: number; requisition_id: number; requisition_no: string; requisition_date: string;
    requested_qty: string; issued_qty: string; pending_qty: string; line_status: string;
    employee_name: string; department_name: string | null; hod_name: string | null;
    hod_status: string; store_status: string;
  }[];
  issueHistory: {
    id: number; issue_slip_no: string; issue_date: string; requisition_id: number; requisition_no: string;
    issue_qty: string; previously_issued_qty: string; store_user_name: string | null;
  }[];
  stockLedger: {
    id: number; txn_type: string; reference_type: string; reference_no: string;
    inward_qty: string; outward_qty: string; balance_qty: string; txn_date: string;
    mln_no: string; created_by_name: string | null;
  }[];
}

const EMPTY: Partial<Item> = {
  item_code: '', item_name: '', item_description: '', hsn_code: '', item_specification: '', is_active: true,
};

export default function Items() {
  const { id: routeId } = useParams();
  const navigate = useNavigate();
  const { can } = useAuth();
  const toast = useToast();
  const download = useDownload();
  const qc = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters();

  const [detailId, setDetailId] = useState<number | null>(routeId ? Number(routeId) : null);
  const [editing, setEditing] = useState<Partial<Item> | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [confirmDelete, setConfirmDelete] = useState<Item | null>(null);
  const [sheetCheck, setSheetCheck] = useState(false);
  const [copySearch, setCopySearch] = useState('');
  const [copiedFrom, setCopiedFrom] = useState<{ id: number; code: string; name: string } | null>(null);
  const [copyLoading, setCopyLoading] = useState(false);
  const [itemCodeInput, setItemCodeInput] = useState(String(filters.itemCode ?? ''));
  const [itemDescInput, setItemDescInput] = useState(String(filters.itemDescription ?? ''));

  useEffect(() => { if (routeId) setDetailId(Number(routeId)); }, [routeId]);
  useEffect(() => { setItemCodeInput(String(filters.itemCode ?? '')); }, [filters.itemCode]);
  useEffect(() => { setItemDescInput(String(filters.itemDescription ?? '')); }, [filters.itemDescription]);

  useEffect(() => {
    const t = setTimeout(() => {
      const next = itemCodeInput.trim() || undefined;
      if (next !== (filters.itemCode || undefined)) setFilters({ itemCode: next });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemCodeInput]);

  useEffect(() => {
    const t = setTimeout(() => {
      const next = itemDescInput.trim() || undefined;
      if (next !== (filters.itemDescription || undefined)) setFilters({ itemDescription: next });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemDescInput]);

  // p10 (owner, 2026-12-04): the form's Indent Type is a dropdown of the Indent Type master
  // (the types Item Master column L gives, the same list the indent form offers). The type the
  // form opened with is remembered: only a type the user changed is sent, so a sync that moved
  // the item's type while the form was open is never undone by an untouched field.
  const indentTypes = useItemMasterIndentTypes(false, editing !== null);
  const editingKey = editing ? (editing.id ?? 'new') : null;
  const [opened, setOpened] = useState<{ key: number | string | null; id: number | null }>({ key: null, id: null });
  useEffect(() => {
    setOpened({ key: editingKey, id: editing?.indent_type_id ?? null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingKey]);
  // Until the effect has run for this form, nothing has been changed yet: the current value is the opened one.
  const openedIndentTypeId = opened.key === editingKey ? opened.id : (editing?.indent_type_id ?? null);
  const indentTypeOptions = (() => {
    const opts = indentTypes.options.map((o) => ({ value: o.value, label: o.label }));
    const cur = editing?.indent_type_id ?? null;
    if (cur != null && !opts.some((o) => o.value === cur)) {
      opts.push({ value: cur, label: `${editing?.indent_type_name ?? `Type #${cur}`} (not in column L)` });
    }
    return opts;
  })();

  const { options: itemTypes } = useLookupOptions('ITEM_TYPE');
  const { options: mainGroups } = useLookupOptions('MAIN_GROUP');
  const { options: uoms } = useLookupOptions('UOM');

  const copySearchQuery = useQuery({
    queryKey: ['items', 'copy-source', copySearch],
    queryFn: () => api.get<Array<{ id: number; item_code: string; item_description: string }>>(
      `/items/search${qs({ q: copySearch.trim() || undefined, limit: 30 })}`,
    ),
    enabled: editing !== null && !editing.id,
    staleTime: 30_000,
  });

  const openNewItem = () => {
    pendingMainGroupChangeRef.current = null;
    setShowUnlinkedSubGroups(false);
    setCopiedFrom(null);
    setCopySearch('');
    setErrors({});
    setEditing({ ...EMPTY });
  };

  const handleCopyFromItem = async (sourceId: number, fallbackLabel?: string) => {
    setCopyLoading(true);
    try {
      const p = await fetchItemProfile(sourceId);
      pendingMainGroupChangeRef.current = null;
      setShowUnlinkedSubGroups(false);
      setErrors({});
      setCopiedFrom({ id: p.id, code: p.itemCode, name: p.itemDescription || fallbackLabel || p.itemCode });
      setEditing({
        item_code: '',
        item_name: p.itemName ?? '',
        item_description: p.itemDescription ?? '',
        item_type_id: p.itemTypeId ?? null,
        item_type_name: p.itemTypeName ?? null,
        department_id: p.departmentId ?? null,
        department_name: p.departmentName ?? null,
        cost_centre_id: p.costCentreId ?? null,
        cost_centre_name: p.costCentreName ?? null,
        main_group_id: p.mainGroupId ?? null,
        main_group_name: p.mainGroupName ?? null,
        sub_main_group_id: p.subMainGroupId ?? null,
        sub_main_group_name: p.subMainGroupName ?? null,
        indent_type_id: p.indentTypeId ?? null,
        indent_type_name: p.indentTypeName ?? null,
        uom_id: p.uomId ?? null,
        uom_code: p.uomCode ?? null,
        uom_name: p.uomName ?? null,
        hsn_code: p.hsnCode ?? '',
        item_specification: p.itemSpecification ?? '',
        standard_rate: p.standardRate ?? null,
        gst_rate: p.gstRate != null ? String(p.gstRate) : null,
        reorder_level: p.reorderLevel ?? null,
        min_stock: p.minStock ?? null,
        max_stock: p.maxStock ?? null,
        reorder_qty: p.reorderQty ?? null,
        lead_time_days: p.leadTimeDays ?? null,
        qc_required: Boolean(p.qcRequired),
        urs_require: Boolean(p.ursRequire),
        is_imported: Boolean(p.isImported),
        imported_status: p.importedStatus ?? (p.isImported ? 'YES' : 'NO'),
        is_active: true,
      });
    } catch (err) {
      toast.fromError(err, 'Could not load source item details');
    } finally {
      setCopyLoading(false);
    }
  };

  const [showUnlinkedSubGroups, setShowUnlinkedSubGroups] = useState(false);
  const pendingMainGroupChangeRef = useRef<number | null>(null);

  useEffect(() => {
    setShowUnlinkedSubGroups(false);
    if (!editing) pendingMainGroupChangeRef.current = null;
  }, [editing?.main_group_id, editingKey]);

  const subMainGroupsQuery = useQuery({
    queryKey: ['item-sub-main-groups', editing?.main_group_id ?? null, showUnlinkedSubGroups],
    queryFn: () =>
      api.getWithMeta<
        Array<{ id: number; code: string; name: string; parentId: number | null; isMapped: boolean }>,
        { mainGroupId: number; mappedCount: number; unlinkedCount: number }
      >(
        `/items/sub-main-groups${qs({
          mainGroupId: editing!.main_group_id!,
          includeUnlinked: showUnlinkedSubGroups ? 'true' : undefined,
        })}`,
      ),
    enabled: Boolean(editing?.main_group_id),
  });

  // Reset Sub Main Group after Main Group switches only if it is NOT mapped to the new Main Group.
  useEffect(() => {
    if (!editing) {
      pendingMainGroupChangeRef.current = null;
      return;
    }
    const nextMainId = editing.main_group_id ?? null;
    if (!nextMainId || pendingMainGroupChangeRef.current !== nextMainId) return;
    if (!subMainGroupsQuery.isSuccess || subMainGroupsQuery.data.meta?.mainGroupId !== nextMainId) return;
    pendingMainGroupChangeRef.current = null;
    const validIds = new Set(subMainGroupsQuery.data.data.map((s) => s.id));
    if (editing.sub_main_group_id != null && !validIds.has(editing.sub_main_group_id)) {
      setEditing((prev) => (prev && prev.main_group_id === nextMainId
        ? { ...prev, sub_main_group_id: null, sub_main_group_name: null }
        : prev));
    }
  }, [editing, subMainGroupsQuery.isSuccess, subMainGroupsQuery.data]);

  const subGroups = (subMainGroupsQuery.data?.data ?? []).map((s) => ({
    value: s.id,
    label: s.name,
    meta: !s.isMapped ? 'Unlinked' : undefined,
  }));
  const mappedSubCount = subMainGroupsQuery.data?.meta?.mappedCount ?? 0;
  const unlinkedSubCount = subMainGroupsQuery.data?.meta?.unlinkedCount ?? 0;

  const query = qs({
    page: filters.page, pageSize: filters.pageSize, search: filters.search,
    sortBy: filters.sortBy, sortDir: filters.sortDir, isActive: filters.isActive,
    itemCode: filters.itemCode, itemDescription: filters.itemDescription,
    qcRequired: filters.qcRequired, stockStatus: filters.stockStatus,
    departmentId: filters.departmentId, costCentreId: filters.costCentreId,
    mainGroupId: filters.mainGroupId, itemTypeId: filters.itemTypeId,
    indentTypeId: filters.indentTypeId, hodId: filters.hodId,
    importedStatus: filters.importedStatus,
  });

  const list = useQuery({
    queryKey: ['items', query],
    queryFn: () => api.getWithMeta<Item[], PageMeta & {
      totals?: {
        totalItems: number;
        activeItems: number;
        inactiveItems: number;
        qcRequiredItems: number;
        importedItems?: number;
        ambiguousImportedItems?: number;
      };
    }>(`/items${query}`),
  });

  const detail = useQuery({
    queryKey: ['item', detailId],
    queryFn: () => api.get<ItemDetail>(`/items/${detailId}`),
    enabled: detailId !== null,
  });

  const save = useMutation({
    mutationFn: (b: Partial<Item>) => {
      if (b.min_stock && b.max_stock && Number(b.min_stock) > Number(b.max_stock)) {
        throw new ApiError(422, 'VALIDATION_ERROR', 'Minimum stock cannot exceed maximum stock.', [
          { field: 'minStock', message: 'Minimum stock cannot exceed maximum stock.' },
        ]);
      }
      const payload = {
        itemCode: b.item_code, itemName: b.item_name ?? '', itemDescription: b.item_description,
        itemTypeId: b.item_type_id ?? null, departmentId: b.department_id ?? null,
        costCentreId: b.cost_centre_id ?? null, mainGroupId: b.main_group_id ?? null,
        // p10: the Indent Type only when the user chose one (new item) or changed it (edit); left
        // out, the server keeps it. A chosen type is kept by the sync (MANUAL); none = column L.
        ...((b.id ? (b.indent_type_id ?? null) !== openedIndentTypeId : b.indent_type_id != null)
          ? { indentTypeId: b.indent_type_id ?? null } : {}),
        subMainGroupId: b.sub_main_group_id ?? null,
        uomId: b.uom_id ?? null, hsnCode: b.hsn_code ?? '',
        itemSpecification: b.item_specification ?? '',
        standardRate: b.standard_rate ?? null, reorderLevel: b.reorder_level ?? null,
        minStock: b.min_stock ?? null, maxStock: b.max_stock ?? null,
        reorderQty: b.reorder_qty ?? null, gstRate: b.gst_rate ?? null,
        isActive: b.is_active ?? true,
        // p3-items: the form used to leave QC Required out, and the server's default (false)
        // switched QC off on every edit. Both are sent now.
        qcRequired: b.qc_required ?? false,
        ursRequire: b.urs_require ?? false,
        isImported: b.is_imported ?? false,
        leadTimeDays: b.lead_time_days === undefined || b.lead_time_days === null || String(b.lead_time_days) === ''
          ? null : Number(b.lead_time_days),
      };
      return b.id ? api.put<Item>(`/items/${b.id}`, payload) : api.post<Item>('/items', payload);
    },
    onSuccess: (_, b) => {
      toast.success(b.id ? 'Item updated' : 'Item created', b.item_code);
      setEditing(null); setErrors({});
      void qc.invalidateQueries({ queryKey: ['items'] });
      void qc.invalidateQueries({ queryKey: ['item'] });
      void qc.invalidateQueries({ queryKey: ['item-profile'] });
      void qc.invalidateQueries({ queryKey: ['item-sub-main-groups'] });
      void qc.invalidateQueries({ queryKey: ['lookups'] });
      void qc.invalidateQueries({ queryKey: ['urs', 'new-items'] });
      void qc.invalidateQueries({ queryKey: ['indents'] });
      void qc.invalidateQueries({ queryKey: ['purchase-orders'] });
      void qc.invalidateQueries({ queryKey: ['grn-po-items-pending'] });
      void qc.invalidateQueries({ queryKey: ['requisitions'] });
    },
    onError: (err) => {
      if (err instanceof ApiError) setErrors(err.fieldErrors);
      toast.fromError(err);
    },
  });

  const remove = useMutation({
    mutationFn: (i: Item) => api.del<{ deleted: boolean; message: string }>(`/items/${i.id}`),
    onSuccess: (res) => {
      if (res.deleted) toast.success('Item deleted', res.message);
      else toast.warning('Item deactivated', res.message);
      setConfirmDelete(null); setDetailId(null);
      void qc.invalidateQueries({ queryKey: ['items'] });
    },
    onError: (err) => { toast.fromError(err); setConfirmDelete(null); },
  });

  const bulkActivate = useMutation({
    mutationFn: (payload: { ids?: number[]; activateAllInactive?: boolean }) =>
      api.post<{ activatedCount: number; message: string }>('/items/bulk-activate', payload),
    onSuccess: (res) => {
      toast.success('Items activated', res.message);
      void qc.invalidateQueries({ queryKey: ['items'] });
      void qc.invalidateQueries({ queryKey: ['item'] });
    },
    onError: (err) => toast.fromError(err, 'Could not activate items'),
  });

  const columns: Column<Item>[] = [
    { key: 'code', header: 'Item Code', sortKey: 'itemCode', width: '150px', render: (i) => <span className="cell-code">{i.item_code}</span> },
    {
      key: 'desc', header: 'Item Description', sortKey: 'itemDescription',
      render: (i) => (
        <div style={{ minWidth: 200, maxWidth: 380 }}>
          <div className="cell-strong cell-wrap">{i.item_description}</div>
          <SpecCell spec={i.item_specification} itemCode={i.item_code} itemName={i.item_name ?? i.item_description} />
        </div>
      ),
    },
    { key: 'type', header: 'Item Type', render: (i) => text(i.item_type_name) },
    { key: 'group', header: 'Main Group', sortKey: 'mainGroup', render: (i) => text(i.main_group_name) },
    { key: 'subgroup', header: 'Sub Main Group', optional: true, render: (i) => text(i.sub_main_group_name) },
    { key: 'hsn', header: 'HSN Code', optional: true, render: (i) => <span className="mono" style={{ fontSize: 'var(--text-2xs)' }}>{text(i.hsn_code)}</span> },
    { key: 'indentType', header: 'Indent Type', optional: true, render: (i) => text(i.indent_type_name) },
    { key: 'itemName', header: 'Item Name', render: (i) => text(i.item_name) },
    { key: 'rack', header: 'Rack ID', optional: true, render: (i) => <span className="mono" style={{ fontSize: 'var(--text-2xs)' }}>{text(i.rack_id)}</span> },
    { key: 'gst', header: 'GST %', align: 'right', optional: true, render: (i) => (i.gst_rate != null ? <span className="num">{Number(i.gst_rate)}%</span> : <span className="cell-faint">—</span>) },
    { key: 'qc', header: 'QC Required', align: 'center', optional: true, render: (i) => (i.qc_required ? <Badge tone="info">QC</Badge> : <span className="cell-faint">No</span>) },
    { key: 'urs', header: 'URS Require', align: 'center', optional: true, render: (i) => (i.urs_require ? <Badge tone="warning">Yes</Badge> : <span className="cell-faint">No</span>) },
    {
      key: 'imported', header: 'Imported Items', align: 'center',
      render: (i) =>
        i.imported_status === 'VERIFICATION_REQUIRED'
          ? <Badge tone="warning" title={i.imported_notes ?? 'Needs verification — INR order to foreign supplier'}>Verify</Badge>
          : i.is_imported
            ? <Badge tone="info" title={i.imported_notes ?? 'Confirmed Imported Item (Col X = YES)'}>YES</Badge>
            : <span className="cell-faint">NO</span>,
    },
    { key: 'leadTime', header: 'Lead Time', align: 'right', optional: true, render: (i) => (i.lead_time_days != null ? <span className="num">{leadTime(i.lead_time_days)}</span> : <span className="cell-faint">—</span>) },
    {
      key: 'liveStock', header: 'Live Stock', align: 'right',
      render: (i) => {
        const rej = Number(i.qc_rejected_qty ?? 0);
        const hold = Number(i.qc_hold_qty ?? 0);
        const rw = Number(i.qc_rework_qty ?? 0);
        const pend = Number(i.qc_pending_qty ?? 0);
        return (
          <div onClick={(e) => { e.stopPropagation(); navigate(`/masters/stock-reconciliation?search=${encodeURIComponent(i.item_code)}`); }}>
            <span className="num cell-strong">{qty(i.live_stock_qty)}</span>
            {(rej > 0 || hold > 0 || rw > 0 || pend > 0) && (
              <div style={{ fontSize: '10px', color: 'var(--danger-600)' }}>
                {rej > 0 && `Rej ${qty(rej)} `}
                {hold > 0 && `Hold ${qty(hold)} `}
                {rw > 0 && `Rework ${qty(rw)} `}
                {pend > 0 && `PendQC ${qty(pend)}`}
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: 'minStock', header: 'Min Stock', align: 'right', optional: true,
      render: (i) => i.min_stock != null ? <span className="num">{qty(i.min_stock)}</span> : <span className="cell-faint">—</span>,
    },
    {
      key: 'maxStock', header: 'Max Stock', align: 'right', optional: true,
      render: (i) => i.max_stock != null ? <span className="num">{qty(i.max_stock)}</span> : <span className="cell-faint">—</span>,
    },
    { key: 'uom', header: 'UOM', align: 'center', render: (i) => <Badge tone="neutral" plain>{i.uom_code ?? '—'}</Badge> },
    { key: 'status', header: 'Status', align: 'center', render: (i) => <Badge tone={i.is_active ? 'success' : 'neutral'}>{i.is_active ? 'Active' : 'Inactive'}</Badge> },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '110px',
      render: (i) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          {can('item.create') && <Button variant="ghost" size="sm" onClick={() => void handleCopyFromItem(i.id, i.item_description)} title="Copy as new item"><Copy size={13} /></Button>}
          {can('item.edit') && <Button variant="ghost" size="sm" onClick={() => { setCopiedFrom(null); setEditing(i); }} title="Edit"><Pencil size={13} /></Button>}
          {can('item.delete') && <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(i)} title="Delete"><Trash2 size={13} /></Button>}
        </div>
      ),
    },
  ];

  const rateTrend = (detail.data?.rateHistory ?? [])
    .slice()
    .reverse()
    .map((r) => ({ period: formatDate(r.po_date), rate: Number(r.final_rate) }));

  return (
    <>
      <PageHeader
        title="Item Master"
        subtitle="Items, classification, specification and purchase history"
        breadcrumbs={[{ label: 'Master', to: '/masters/items' }, { label: 'Item Master' }]}
        actions={
          <>
            {can('item.edit') && (list.data?.meta.totals?.inactiveItems ?? 0) > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon={<CheckCircle2 size={13} />}
                loading={bulkActivate.isPending}
                onClick={() => bulkActivate.mutate({ activateAllInactive: true })}
              >
                Activate All Inactive ({count(list.data?.meta.totals?.inactiveItems ?? 0)})
              </Button>
            )}
            {can('item.export') && (
              <Button variant="secondary" size="sm" icon={<Download size={13} />} onClick={() => void download(`/io/export/items?format=xlsx${query.replace('?', '&')}`, 'items.xlsx')}>
                Export
              </Button>
            )}
            {(can('sync.view') || can('item.edit')) && (
              <Button variant="secondary" size="sm" onClick={() => setSheetCheck(true)} title="Compare the Item Master sheet with the ERP items">
                Sheet check
              </Button>
            )}
            {can('item.create') && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={openNewItem}>
                New Item
              </Button>
            )}
          </>
        }
      />

      {list.data?.meta && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
          <StatTile label="Total Items" value={count(list.data.meta.totals?.totalItems ?? list.data.meta.total ?? 0)} />
          <StatTile label="Active Items" value={count(list.data.meta.totals?.activeItems ?? 0)} tone="success" />
          <StatTile label="Inactive Items" value={count(list.data.meta.totals?.inactiveItems ?? 0)} tone="default" />
          <StatTile label="QC Required Items" value={count(list.data.meta.totals?.qcRequiredItems ?? 0)} tone="info" />
          <StatTile
            label="Imported Items"
            value={count(list.data.meta.totals?.importedItems ?? 0)}
            sub={
              (list.data.meta.totals?.ambiguousImportedItems ?? 0) > 0
                ? `${count(list.data.meta.totals?.ambiguousImportedItems ?? 0)} verify`
                : 'Col X: YES'
            }
            tone="warning"
            onClick={() => setFilters({ importedStatus: filters.importedStatus === 'YES' ? undefined : 'YES' })}
          />
        </div>
      )}

      <div style={{ marginBottom: 'var(--sp-3)' }}>
        <Tabs
          tabs={[
            { key: '', label: 'All Items', count: list.data?.meta.totals?.totalItems },
            { key: 'true', label: 'Active Items', count: list.data?.meta.totals?.activeItems },
            { key: 'false', label: 'Inactive Items', count: list.data?.meta.totals?.inactiveItems },
          ]}
          active={(filters.isActive as string) ?? ''}
          onChange={(k) => setFilters({ isActive: k || undefined })}
        />
      </div>

      <div style={{ marginBottom: 'var(--sp-4)' }}>
        <FilterBar
          filters={filters} setFilters={setFilters} clearFilters={clearFilters} activeCount={activeCount}
          show={['department', 'costCentre', 'hod', 'mainGroup', 'itemType', 'indentType']}
          extra={
            <Select
              aria-label="Filter by Imported Items status"
              value={(filters.importedStatus as string) ?? ''}
              onChange={(e) => setFilters({ importedStatus: e.target.value || undefined })}
              style={{ width: 170, height: 32, fontSize: 'var(--text-xs)' }}
            >
              <option value="">Imported: All</option>
              <option value="YES">Imported: YES</option>
              <option value="NO">Imported: NO</option>
              <option value="VERIFICATION_REQUIRED">Imported: Needs Verify</option>
            </Select>
          }
        />
      </div>

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(i) => i.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="items"
        search={filters.search as string}
        onSearchChange={(v) => setFilters({ search: v || undefined })}
        searchPlaceholder="Custom search across code, description, HSN, specification…"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={list.data?.meta}
        onPageChange={(page) => setFilters({ page }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(i) => setDetailId(i.id)}
        selectedKey={detailId}
        selectable={can('item.edit') || can('item.export')}
        selectionResetKey={filterIdentity(filters)}
        selectionActions={
          can('item.edit')
            ? (selectedKeys, clearSelection) => (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<CheckCircle2 size={13} />}
                  loading={bulkActivate.isPending}
                  onClick={() => {
                    const ids = selectedKeys.map((k) => Number(k)).filter((n) => n > 0);
                    if (ids.length > 0) bulkActivate.mutate({ ids }, { onSuccess: () => clearSelection() });
                  }}
                >
                  Activate
                </Button>
              )
            : undefined
        }
        exportFormats={['xlsx', 'pdf', 'csv']}
        onExport={can('item.export') ? (format, ids) => void download(listExportPath('items', format, query, ids), `items.${format}`) : undefined}
        onPrint={() => window.print()}
        emptyTitle="No items yet"
        emptyMessage="Add your first item, or import the Item Master from Excel."
        emptyAction={can('item.create') ? <Button variant="primary" icon={<Plus size={14} />} onClick={() => setEditing({ ...EMPTY })}>New Item</Button> : undefined}
        toolbar={
          <>
            <Input
              className="input-sm"
              style={{ width: 135, height: 30 }}
              placeholder="Item Code…"
              value={itemCodeInput}
              onChange={(e) => setItemCodeInput(e.target.value)}
              aria-label="Item Code filter"
            />
            <Input
              className="input-sm"
              style={{ width: 170, height: 30 }}
              placeholder="Item Description…"
              value={itemDescInput}
              onChange={(e) => setItemDescInput(e.target.value)}
              aria-label="Item Description filter"
            />
            <Select className="input-sm" style={{ width: 140, height: 30 }}
              value={(filters.mainGroupId as string[])?.[0] ?? ''}
              onChange={(e) => setFilters({ mainGroupId: e.target.value ? [e.target.value] : undefined })}
              aria-label="Main group filter"
            >
              <option value="">All groups</option>
              {mainGroups.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
            <Select className="input-sm" style={{ width: 130, height: 30 }}
              value={(filters.itemTypeId as string[])?.[0] ?? ''}
              onChange={(e) => setFilters({ itemTypeId: e.target.value ? [e.target.value] : undefined })}
              aria-label="Item type filter"
            >
              <option value="">All types</option>
              {itemTypes.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </Select>
            <Select className="input-sm" style={{ width: 120, height: 30 }}
              value={(filters.isActive as string) ?? ''}
              onChange={(e) => setFilters({ isActive: e.target.value || undefined })}
              aria-label="Status filter"
            >
              <option value="">All status</option>
              <option value="true">Active</option>
              <option value="false">Inactive</option>
            </Select>
            <Select className="input-sm" style={{ width: 125, height: 30 }}
              value={(filters.qcRequired as string) ?? ''}
              onChange={(e) => setFilters({ qcRequired: e.target.value || undefined })}
              aria-label="QC filter"
            >
              <option value="">All QC</option>
              <option value="true">QC Required</option>
              <option value="false">No QC</option>
            </Select>
            <Select className="input-sm" style={{ width: 140, height: 30 }}
              value={(filters.stockStatus as string) ?? ''}
              onChange={(e) => setFilters({ stockStatus: e.target.value || undefined })}
              aria-label="Stock availability filter"
            >
              <option value="">All stock</option>
              <option value="IN_STOCK">In stock (&gt; 0)</option>
              <option value="ZERO_STOCK">Zero stock (= 0)</option>
              <option value="BELOW_REORDER">Below reorder</option>
              <option value="NEGATIVE_STOCK">Negative (&lt; 0)</option>
            </Select>
          </>
        }
      />

      {activeCount > 0 && (
        <div style={{ marginTop: 8, textAlign: 'right' }}>
          <Button variant="ghost" size="sm" onClick={() => clearFilters()}>Clear filters</Button>
        </div>
      )}

      {/* ── Detail drawer ─────────────────────────────────────────────────── */}
      <Drawer
        open={detailId !== null}
        onClose={() => { setDetailId(null); if (routeId) navigate('/masters/items'); }}
        wide
        title={detail.data?.item_code ?? 'Item'}
        subtitle={detail.data?.item_description}
        actions={detail.data ? (
          <div className="row" style={{ gap: 6 }}>
            {can('item.create') && (
              <Button variant="secondary" size="sm" icon={<Copy size={13} />} onClick={() => { void handleCopyFromItem(detail.data!.id, detail.data!.item_description); }}>
                Copy as New
              </Button>
            )}
            {can('item.edit') && (
              <Button variant="secondary" size="sm" icon={<Pencil size={13} />} onClick={() => { setCopiedFrom(null); setEditing(detail.data!); }}>
                Edit
              </Button>
            )}
          </div>
        ) : undefined}
      >
        {detail.isLoading ? (
          <LoadingBlock />
        ) : detail.data ? (
          <div className="stack" style={{ gap: 'var(--sp-6)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 'var(--sp-3)' }}>
              <StatTile label="Ordered qty" value={qty(detail.data.summary.total_ordered_qty)} />
              <StatTile label="Received qty" value={qty(detail.data.summary.total_received_qty)} tone="success" />
              <StatTile
                label="Pending GRN qty"
                value={qty(detail.data.summary.pending_qty)}
                tone={Number(detail.data.summary.pending_qty) > 0 ? 'warning' : 'default'}
              />
              {detail.data.summary.total_value !== undefined && (
                <StatTile label="Purchase value" value={money(detail.data.summary.total_value)} />
              )}
            </div>

            <div>
              <SectionTitle>Master information</SectionTitle>
              <DetailGrid cols={3}>
                <DetailItem label="Item code" mono>{detail.data.item_code}</DetailItem>
                <DetailItem label="Item type">{text(detail.data.item_type_name)}</DetailItem>
                <DetailItem label="UOM">{text(detail.data.uom_name ?? detail.data.uom_code)}</DetailItem>
                <DetailItem label="Indent type">{text(detail.data.indent_type_name)}</DetailItem>
                <DetailItem label="Main group">{text(detail.data.main_group_name)}</DetailItem>
                <DetailItem label="Sub main group">{text(detail.data.sub_main_group_name)}</DetailItem>
                <DetailItem label="HSN code" mono>{text(detail.data.hsn_code)}</DetailItem>
                <DetailItem label="Item name">{text(detail.data.item_name)}</DetailItem>
                <DetailItem label="Item description">{text(detail.data.item_description)}</DetailItem>
                <DetailItem label="Rack ID" mono>{text(detail.data.rack_id)}</DetailItem>
                <DetailItem label="GST %">{detail.data.gst_rate != null ? `${Number(detail.data.gst_rate)}%` : '—'}</DetailItem>
                <DetailItem label="QC required">{detail.data.qc_required ? 'Yes — the GRN line is ticked for QC' : 'No'}</DetailItem>
                <DetailItem label="URS Require">{detail.data.urs_require ? 'Yes — URS form required across all departments' : 'No'}</DetailItem>
                <DetailItem label="Imported Items (Col X)">
                  {detail.data.imported_status === 'VERIFICATION_REQUIRED'
                    ? 'Verification Required'
                    : detail.data.is_imported ? 'YES (Imported)' : 'NO (Domestic)'}
                  {detail.data.imported_notes && (
                    <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                      {detail.data.imported_notes}
                    </div>
                  )}
                </DetailItem>
                <DetailItem label="Lead time">{leadTime(detail.data.lead_time_days)}</DetailItem>
                <DetailItem label="Indent type source">{text(indentSource(detail.data))}</DetailItem>
                {detail.data.summary.avg_rate !== undefined && (
                  <>
                    <DetailItem label="Average purchase rate">{money(detail.data.summary.avg_rate)}</DetailItem>
                    <DetailItem label="Rate range">
                      {detail.data.summary.min_rate
                        ? `${money(detail.data.summary.min_rate)} – ${money(detail.data.summary.max_rate)}`
                        : '—'}
                    </DetailItem>
                  </>
                )}
                <DetailItem label="Min stock">{detail.data.min_stock != null ? qty(detail.data.min_stock) : '—'}</DetailItem>
                <DetailItem label="Max stock">{detail.data.max_stock != null ? qty(detail.data.max_stock) : '—'}</DetailItem>
                <DetailItem label="Reorder level">{detail.data.reorder_level != null ? qty(detail.data.reorder_level) : '—'}</DetailItem>
                <div style={{ gridColumn: '1 / -1' }}>
                  <DetailItem label="Item specification">
                    {detail.data.item_specification
                      ? <SpecCell spec={detail.data.item_specification} itemCode={detail.data.item_code} itemName={detail.data.item_name ?? detail.data.item_description} maxPreviewChars={120} />
                      : '—'}
                  </DetailItem>
                </div>
              </DetailGrid>
            </div>

            {rateTrend.length > 1 && (
              <div>
                <SectionTitle>Purchase rate trend</SectionTitle>
                <Card>
                  <CardBody>
                    <div style={{ height: 180 }}>
                      <TrendChart
                        data={rateTrend}
                        valueKind="currency"
                        height={180}
                        series={[{ key: 'rate', name: 'Final rate/pc', type: 'line', color: '#d97a28' }]}
                      />
                    </div>
                  </CardBody>
                </Card>
              </div>
            )}

            {detail.data.openIndents.length > 0 && (
              <div>
                <SectionTitle>Approved demand awaiting a purchase order</SectionTitle>
                <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                  <table className="table table-compact">
                    <thead><tr><th>Indent No</th><th>Date</th><th className="right">Indent qty</th><th className="right">Ordered</th><th className="right">Pending</th></tr></thead>
                    <tbody>
                      {detail.data.openIndents.map((o) => (
                        <tr key={o.indent_line_id} className="clickable" onClick={() => navigate(`/indents/${o.indent_id}`)}>
                          <td className="cell-code">{o.indent_no}</td>
                          <td>{formatDate(o.indent_date)}</td>
                          <td className="right num">{qty(o.indent_qty)}</td>
                          <td className="right num">{qty(o.ordered_qty)}</td>
                          <td className="right num cell-strong" style={{ color: 'var(--warning-600)' }}>{qty(o.pending_qty)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {detail.data.suppliers.length > 0 && (
              <div>
                <SectionTitle>Suppliers for this item</SectionTitle>
                <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                  <table className="table table-compact">
                    <thead><tr><th>Supplier</th><th className="right">POs</th><th className="right">Quantity</th><th className="right">Avg rate</th><th className="right">Value</th></tr></thead>
                    <tbody>
                      {detail.data.suppliers.map((s) => (
                        <tr key={s.supplier_id} className="clickable" onClick={() => navigate(`/masters/suppliers/${s.supplier_id}`)}>
                          <td className="cell-strong">{s.supplier_name}</td>
                          <td className="right num">{count(s.po_count)}</td>
                          <td className="right num">{qty(s.total_qty)}</td>
                          <td className="right num">{money(s.avg_rate)}</td>
                          <td className="right num cell-strong">{money(s.total_value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {detail.data.rateHistory.length > 0 && (
              <div>
                <SectionTitle
                  action={
                    <Button variant="ghost" size="sm" iconRight={<ExternalLink size={12} />}
                            onClick={() => navigate(drilldownLink('/purchase-orders', { itemId: [String(detail.data!.id)] }))}>
                      All purchase orders
                    </Button>
                  }
                >
                  Recent purchase rates
                </SectionTitle>
                <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', maxHeight: 280 }}>
                  <table className="table table-compact">
                    <thead>
                      <tr><th>PO No</th><th>Date</th><th>Supplier</th><th className="right">Qty</th><th className="right">Pending GRN</th><th className="right">Rate</th><th className="right">Disc %</th><th className="right">Final rate</th></tr>
                    </thead>
                    <tbody>
                      {detail.data.rateHistory.map((r, i) => (
                        <tr key={`${r.po_id}-${i}`} className="clickable" onClick={() => navigate(`/purchase-orders/${r.po_id}`)}>
                          <td className="cell-code">{r.po_no}</td>
                          <td>{formatDate(r.po_date)}</td>
                          <td className="cell-wrap" style={{ minWidth: 130, maxWidth: 220 }}>{r.supplier_name}</td>
                          <td className="right num">{qty(r.po_qty)}</td>
                          {/* The 'Pending GRN qty' tile's own rule: a draft, a short-closed order and a closed line show 0. */}
                          <td className="right num" style={{ color: Number(r.open_pending_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)' }}>{qty(r.open_pending_qty)}</td>
                          <td className="right num cell-muted">{money(r.rate)}</td>
                          <td className="right num">{Number(r.discount_pct) > 0 ? percent(r.discount_pct) : '—'}</td>
                          <td className="right num cell-strong">{money(r.final_rate)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {detail.data.requisitions.length > 0 && (
              <div>
                <SectionTitle
                  action={
                    <Button variant="ghost" size="sm" iconRight={<ExternalLink size={12} />}
                            onClick={() => navigate(drilldownLink('/requisitions', { itemId: [String(detail.data!.id)] }))}>
                      All requisitions
                    </Button>
                  }
                >
                  Requisitions (material requests, outward)
                </SectionTitle>
                <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', maxHeight: 280 }}>
                  <table className="table table-compact">
                    <thead>
                      <tr>
                        <th>Requisition No</th><th>Date</th><th>Requester</th><th>Department</th>
                        <th className="right">Requested</th><th className="right">Issued</th><th className="right">Pending</th>
                        <th className="center">HOD</th><th className="center">Store</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.data.requisitions.map((r) => (
                        <tr key={r.requisition_line_id} className="clickable" onClick={() => navigate(`/requisitions/${r.requisition_id}`)}>
                          <td className="cell-code">{r.requisition_no}</td>
                          <td>{formatDate(r.requisition_date)}</td>
                          <td className="truncate" style={{ maxWidth: 150 }}>{text(r.employee_name)}</td>
                          <td className="truncate" style={{ maxWidth: 130 }}>{text(r.department_name)}</td>
                          <td className="right num cell-strong">{qty(r.requested_qty)}</td>
                          <td className="right num">{qty(r.issued_qty)}</td>
                          <td className="right num" style={{ color: Number(r.pending_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)' }}>{qty(r.pending_qty)}</td>
                          <td className="center"><StatusBadge status={r.hod_status} /></td>
                          <td className="center"><StatusBadge status={r.store_status} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {detail.data.issueHistory.length > 0 && (
              <div>
                <SectionTitle>Issue transactions</SectionTitle>
                <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', maxHeight: 240 }}>
                  <table className="table table-compact">
                    <thead>
                      <tr><th>Issue Slip</th><th>Date</th><th>Requisition</th><th>Store User</th><th className="right">Issued Qty</th></tr>
                    </thead>
                    <tbody>
                      {detail.data.issueHistory.map((i) => (
                        <tr key={i.id} className="clickable" onClick={() => navigate(`/requisitions/${i.requisition_id}`)}>
                          <td className="cell-code">{i.issue_slip_no}</td>
                          <td>{formatDate(i.issue_date)}</td>
                          <td className="cell-code">{i.requisition_no}</td>
                          <td>{text(i.store_user_name)}</td>
                          <td className="right num cell-strong">{qty(i.issue_qty)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {detail.data.stockLedger.length > 0 && (
              <div>
                <SectionTitle>Stock ledger — full inward/outward reconciliation</SectionTitle>
                <div className="table-wrap" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', maxHeight: 280 }}>
                  <table className="table table-compact">
                    <thead>
                      <tr>
                        <th>Date</th><th>Type</th><th>Reference</th>
                        <th className="right">Inward</th><th className="right">Outward</th><th className="right">Balance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.data.stockLedger.map((l) => (
                        <tr key={l.id}>
                          <td>{formatDate(l.txn_date)}</td>
                          <td><Badge tone={l.txn_type.includes('REVERSAL') ? 'warning' : l.txn_type.includes('ISSUE') ? 'info' : 'success'} plain>{l.txn_type.replace(/_/g, ' ')}</Badge></td>
                          <td className="cell-code">{text(l.reference_no)}{l.mln_no ? ` · ${l.mln_no}` : ''}</td>
                          <td className="right num" style={{ color: Number(l.inward_qty) > 0 ? 'var(--success-600)' : 'var(--text-faint)' }}>
                            {Number(l.inward_qty) > 0 ? `+${qty(l.inward_qty)}` : '—'}
                          </td>
                          <td className="right num" style={{ color: Number(l.outward_qty) > 0 ? 'var(--danger-600)' : 'var(--text-faint)' }}>
                            {Number(l.outward_qty) > 0 ? `−${qty(l.outward_qty)}` : '—'}
                          </td>
                          <td className="right num cell-strong">{qty(l.balance_qty)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        ) : null}
      </Drawer>

      {/* ── Create / edit ─────────────────────────────────────────────────── */}
      <Modal
        open={editing !== null}
        onClose={() => { setEditing(null); setCopiedFrom(null); setCopySearch(''); setErrors({}); }}
        title={editing?.id ? 'Edit item' : 'New item'}
        subtitle={editing?.id ? editing.item_code : (copiedFrom ? `Copied from ${copiedFrom.code} — enter a new Item Code and adjust Name/Description` : 'Classification here drives every dropdown downstream')}
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => { setEditing(null); setCopiedFrom(null); setCopySearch(''); setErrors({}); }}>Cancel</Button>
            <Button variant="primary" loading={save.isPending} onClick={() => editing && save.mutate(editing)}>
              {editing?.id ? 'Save changes' : 'Create item'}
            </Button>
          </>
        }
      >
        {editing && (
          <div className="stack" style={{ gap: 12 }}>
            {!editing.id && (
              <div style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--border)',
                background: 'var(--surface-2)',
              }}>
                <Field
                  label="Copy existing item details"
                  hint={
                    copiedFrom
                      ? `Populated from ${copiedFrom.code}. Original item and stock balances remain untouched.`
                      : 'Optional: pick an existing item to auto-fill type, UOM, groups, indent type, HSN, stock settings & spec'
                  }
                >
                  <SearchSelect
                    clearable
                    value={copiedFrom?.id ?? null}
                    selectedOption={copiedFrom ? { value: copiedFrom.id, label: `${copiedFrom.code} — ${copiedFrom.name}` } : null}
                    placeholder="Search existing item code or description to copy…"
                    searching={copyLoading || copySearchQuery.isFetching}
                    onSearch={setCopySearch}
                    options={(copySearchQuery.data ?? []).map((x) => ({
                      value: x.id,
                      label: `${x.item_code} — ${x.item_description}`,
                    }))}
                    onChange={(v, opt) => {
                      if (v == null || v === '') { setCopiedFrom(null); return; }
                      void handleCopyFromItem(Number(v), opt?.label);
                    }}
                  />
                </Field>
              </div>
            )}
            <div className="form-grid">
            <Field label="Item code" required error={errors.itemCode} hint="Unique and searchable">
              <Input
                value={editing.item_code ?? ''}
                onChange={(e) => setEditing({ ...editing, item_code: e.target.value.toUpperCase() })}
                invalid={Boolean(errors.itemCode)}
                style={{ fontFamily: 'var(--font-mono)' }}
                autoFocus
                placeholder="CBL-CU-3C25"
              />
            </Field>
            <Field label="Item Name" error={errors.itemName} span={2} hint="Short display name of the item">
              <Input
                value={editing.item_name ?? ''}
                onChange={(e) => setEditing({ ...editing, item_name: e.target.value })}
                invalid={Boolean(errors.itemName)}
                placeholder="SS Union"
              />
            </Field>
            <Field label="Item Description" required error={errors.itemDescription} span="full" hint="Detailed description used across indents, POs, GRNs and reports">
              <Input
                value={editing.item_description ?? ''}
                onChange={(e) => setEditing({ ...editing, item_description: e.target.value })}
                invalid={Boolean(errors.itemDescription)}
                placeholder="Copper Cable 3C x 25 sq.mm Armoured"
              />
            </Field>
            <Field label="Item type" error={errors.itemTypeId}>
              <Select value={editing.item_type_id ?? ''} placeholder="Select type"
                      onChange={(e) => setEditing({ ...editing, item_type_id: e.target.value ? Number(e.target.value) : null })}
                      options={itemTypes} />
            </Field>
            <Field label="UOM" error={errors.uomId}>
              <Select value={editing.uom_id ?? ''} placeholder="Select unit"
                      onChange={(e) => setEditing({ ...editing, uom_id: e.target.value ? Number(e.target.value) : null })}
                      options={uoms} />
            </Field>
            <Field label="Main group" error={errors.mainGroupId}>
              <SearchSelect
                clearable
                value={editing.main_group_id ?? null}
                selectedOption={editing.main_group_id != null && editing.main_group_name
                  ? { value: editing.main_group_id, label: editing.main_group_name }
                  : null}
                placeholder="Select group"
                onChange={(v, opt) => {
                  const nextMainId = v != null && v !== '' ? Number(v) : null;
                  setShowUnlinkedSubGroups(false);
                  if (nextMainId === (editing.main_group_id ?? null)) return;
                  if (!nextMainId) {
                    pendingMainGroupChangeRef.current = null;
                    setEditing({
                      ...editing,
                      main_group_id: null,
                      main_group_name: null,
                      sub_main_group_id: null,
                      sub_main_group_name: null,
                    });
                    return;
                  }
                  const cached = qc.getQueryData<{ data: Array<{ id: number }>; meta?: { mainGroupId: number } }>([
                    'item-sub-main-groups',
                    nextMainId,
                    false,
                  ]);
                  const keepCurrentSub = editing.sub_main_group_id != null && cached
                    ? cached.data.some((s) => s.id === editing.sub_main_group_id)
                    : editing.sub_main_group_id != null;
                  pendingMainGroupChangeRef.current = cached ? null : nextMainId;
                  setEditing({
                    ...editing,
                    main_group_id: nextMainId,
                    main_group_name: opt?.label ?? null,
                    sub_main_group_id: keepCurrentSub ? editing.sub_main_group_id : null,
                    sub_main_group_name: keepCurrentSub ? (editing.sub_main_group_name ?? null) : null,
                  });
                }}
                options={mainGroups}
                invalid={Boolean(errors.mainGroupId)}
                emptyText="No matching main group"
              />
            </Field>
            <Field
              label="Sub main group"
              error={errors.subMainGroupId ?? (subMainGroupsQuery.isError ? 'Could not load sub main groups.' : undefined)}
              hint={
                !editing.main_group_id ? (
                  'Choose a main group first'
                ) : subMainGroupsQuery.isFetching ? (
                  'Loading mapped sub groups…'
                ) : mappedSubCount === 0 && !showUnlinkedSubGroups ? (
                  unlinkedSubCount > 0 ? (
                    <span>
                      No sub main groups mapped to this main group yet.{' '}
                      <button
                        type="button"
                        style={{
                          fontSize: 'inherit',
                          padding: 0,
                          border: 0,
                          background: 'none',
                          color: 'var(--accent)',
                          cursor: 'pointer',
                          textDecoration: 'underline',
                        }}
                        onClick={() => setShowUnlinkedSubGroups(true)}
                      >
                        Show unlinked ({unlinkedSubCount})
                      </button>
                    </span>
                  ) : 'No sub main groups mapped to this main group'
                ) : undefined
              }
            >
              <SearchSelect
                clearable
                value={editing.sub_main_group_id ?? null}
                selectedOption={
                  editing.sub_main_group_id != null
                  && editing.sub_main_group_name
                  && pendingMainGroupChangeRef.current !== editing.main_group_id
                    ? { value: editing.sub_main_group_id, label: editing.sub_main_group_name }
                    : null
                }
                placeholder={
                  !editing.main_group_id
                    ? '— Choose a main group first'
                    : subMainGroupsQuery.isFetching
                      ? 'Loading sub groups…'
                      : 'Select sub group'
                }
                disabled={!editing.main_group_id}
                searching={subMainGroupsQuery.isFetching}
                emptyText={mappedSubCount === 0 && !showUnlinkedSubGroups ? 'No mapped sub main groups' : 'No matching sub main group'}
                invalid={Boolean(errors.subMainGroupId)}
                onChange={(v, opt) => setEditing({
                  ...editing,
                  sub_main_group_id: v != null && v !== '' ? Number(v) : null,
                  sub_main_group_name: opt?.label ?? null,
                })}
                options={subGroups}
              />
            </Field>
            <Field
              label="Indent type"
              error={errors.indentTypeId ?? (indentTypes.isError ? 'The Indent Types could not be loaded.' : undefined)}
              hint={(editing.indent_type_id ?? null) !== openedIndentTypeId
                ? (editing.indent_type_id == null
                  ? 'Saved without a type: Item Master column L sets it at the next sync.'
                  : 'Saved as chosen here: the sheet sync keeps your choice.')
                : editing.indent_type_source === 'SHEET'
                  ? 'From Item Master column L. Choose another type to override it.'
                  : editing.indent_type_source === 'MANUAL'
                    ? 'Set in the ERP. Choose "Not set" to take column L\'s type again.'
                    : 'Choose the type, or leave it to Item Master column L.'}
            >
              <Select
                value={editing.indent_type_id ?? ''}
                placeholder={indentTypes.isLoading ? 'Loading Indent Types…' : 'Not set (Item Master column L)'}
                onChange={(e) => {
                  const next = e.target.value ? Number(e.target.value) : null;
                  setEditing({
                    ...editing,
                    indent_type_id: next,
                    indent_type_name: next == null ? null : (indentTypeOptions.find((o) => o.value === next)?.label ?? null),
                  });
                }}
                invalid={Boolean(errors.indentTypeId)}
                options={indentTypeOptions}
              />
            </Field>
            <Field label="HSN code" error={errors.hsnCode} hint="4 to 8 digits">
              <Input value={editing.hsn_code ?? ''}
                     onChange={(e) => setEditing({ ...editing, hsn_code: e.target.value })}
                     invalid={Boolean(errors.hsnCode)} style={{ fontFamily: 'var(--font-mono)' }} maxLength={8} />
            </Field>
            <Field label="GST %" error={errors.gstRate} hint="Default tax percentage">
              <Input
                numeric type="number" step="0.01" min="0" max="100"
                value={editing.gst_rate ?? ''}
                onChange={(e) => setEditing({ ...editing, gst_rate: e.target.value || null })}
                invalid={Boolean(errors.gstRate)}
                placeholder="18"
              />
            </Field>
            <Field label="Standard rate" error={errors.standardRate} hint="Default reference rate">
              <Input
                numeric type="number" step="0.01" min="0"
                value={editing.standard_rate ?? ''}
                onChange={(e) => setEditing({ ...editing, standard_rate: e.target.value || null })}
                invalid={Boolean(errors.standardRate)}
                placeholder="0.00"
              />
            </Field>
            <Field label="Min stock" error={errors.minStock} hint="Minimum stock threshold">
              <Input
                numeric type="number" step="0.01" min="0"
                value={editing.min_stock ?? ''}
                onChange={(e) => setEditing({ ...editing, min_stock: e.target.value })}
                invalid={Boolean(errors.minStock)}
                placeholder="0"
              />
            </Field>
            <Field label="Max stock" error={errors.maxStock} hint="Maximum stock cap">
              <Input
                numeric type="number" step="0.01" min="0"
                value={editing.max_stock ?? ''}
                onChange={(e) => setEditing({ ...editing, max_stock: e.target.value })}
                invalid={Boolean(errors.maxStock)}
                placeholder="0"
              />
            </Field>
            <Field label="Reorder level" error={errors.reorderLevel} hint="Shortage trigger level">
              <Input
                numeric type="number" step="0.01" min="0"
                value={editing.reorder_level ?? ''}
                onChange={(e) => setEditing({ ...editing, reorder_level: e.target.value })}
                invalid={Boolean(errors.reorderLevel)}
                placeholder="0"
              />
            </Field>
            <Field label="Reorder qty" error={errors.reorderQty} hint="Standard replenishment batch">
              <Input
                numeric type="number" step="0.01" min="0"
                value={editing.reorder_qty ?? ''}
                onChange={(e) => setEditing({ ...editing, reorder_qty: e.target.value })}
                invalid={Boolean(errors.reorderQty)}
                placeholder="0"
              />
            </Field>
            <Field label="Item specification" span="full" hint="Auto-fills onto indent and PO lines">
              <Textarea value={editing.item_specification ?? ''}
                        onChange={(e) => setEditing({ ...editing, item_specification: e.target.value })} rows={4} style={{ fontSize: '14px', lineHeight: 1.5 }} />
            </Field>
            <Field label="Lead time (days)" error={errors.leadTimeDays} hint="Whole days from PO date to receipt; blank = none recorded">
              <Input
                numeric type="number" step="1" min="0" max="3650"
                value={editing.lead_time_days ?? ''}
                onChange={(e) => setEditing({ ...editing, lead_time_days: e.target.value === '' ? null : Number(e.target.value) })}
                invalid={Boolean(errors.leadTimeDays)}
                placeholder="—"
              />
            </Field>
            <div className="field-span-full">
              <Checkbox label="Active — appears in item dropdowns"
                        checked={editing.is_active ?? true}
                        onChange={(v) => setEditing({ ...editing, is_active: v })} />
            </div>
            <div className="field-span-full">
              <Checkbox label="QC Required — GRN lines of this item are ticked for quality inspection"
                        checked={editing.qc_required ?? false}
                        onChange={(v) => setEditing({ ...editing, qc_required: v })} />
            </div>
            <div className="field-span-full">
              <Checkbox label="URS Require — enable and require URS form for this item across all departments (Item Master Col V)"
                        checked={editing.urs_require ?? false}
                        onChange={(v) => setEditing({ ...editing, urs_require: v })} />
            </div>
            <div className="field-span-full">
              <Checkbox label="Imported Items — Yes (checked) / No (unchecked) (Item Master Col X)"
                        checked={editing.is_imported ?? false}
                        onChange={(v) => setEditing({ ...editing, is_imported: v })} />
            </div>
          </div>
          </div>
        )}
      </Modal>

      <ItemSheetCheck open={sheetCheck} onClose={() => setSheetCheck(false)} />

      <ConfirmDialog
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => confirmDelete && remove.mutate(confirmDelete)}
        title="Delete item?"
        confirmLabel="Delete"
        loading={remove.isPending}
        message={
          <>
            <strong>{confirmDelete?.item_code}</strong> — {confirmDelete?.item_description}
            <br /><br />
            If the item appears on any indent, PO or GRN line it will be{' '}
            <strong>deactivated instead of deleted</strong> so transaction history stays intact.
          </>
        }
      />
    </>
  );
}
