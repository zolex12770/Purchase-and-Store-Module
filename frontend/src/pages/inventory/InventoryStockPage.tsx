/**
 * Enterprise Inventory & Stock Management Module (Zeeta / Zolex ERP).
 *
 * Comprehensive multi-workspace inventory system:
 * 1. Overview & Analytics: Stock valuation, KPIs, Category distributions, Recent ledger activity
 * 2. Category Stock Register: Finished Goods (FG), Raw Material (RM), Trading, General Stores, WIP
 * 3. Stock Movement Ledger: Inward, Outward, Adjustments, Requisitions, Direct issues audit trail
 * 4. Physical Count Adjustments: Cycle count reconciliation, delta calculation, reason auditing
 * 5. Requisition Issue Queue: Approved requisitions awaiting store issue with live stock check
 * 6. Auto Indent Replenishment: Min/Max/Reorder threshold analysis & 1-click PO Indent conversion
 */
import { useState, useMemo, useEffect } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Zap, Download, CheckCircle2, XCircle, FileText,
  ArrowRight, ClipboardCheck,
  PackageSearch, Plus, PackageMinus,
  RefreshCw,
} from 'lucide-react';
import { api, downloadFile, qs, ApiError, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { PermanentDeleteButton } from '../../components/PermanentDeleteButton';
import { useFilters } from '../../lib/useFilters';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { FilterBar } from '../../components/FilterBar';
import { DataTable, type Column } from '../../components/DataTable';
import { StatTile } from '../../components/KpiCard';
import {
  Button, Card, CardBody, CardHeader, Badge, StatusBadge, MovementChip, Banner,
  Modal, Field, Textarea, Select, Input,
} from '../../components/ui';
import { qty, formatDate, formatDateTime, count, money, moneyCompact, toShortUom } from '../../lib/format';
import { LEDGER_TXN_TYPES, movementMeta, statusMeta } from '../../lib/status';
import { countAfterBookRead } from '../../lib/inventoryForms';
import { useSubmitOnce, isOutcomeUnknown } from '../../lib/submission';
import { CategoryWorkspaceView, describeSync, type InventoryCategoryKey } from './CategoryWorkspaceView';
import { StockMovementDecisionView } from './StockMovementDecisionView';
import { StockAsOf } from '../../components/health/DataStatusBadge';
import { AdvancedFilters, type AdvancedField, type AdvancedValues } from '../../components/AdvancedFilters';
import { useIsDataAdmin } from '../../components/health/useDataStatus';

/* ── Type Interfaces ────────────────────────────────────────────────────────── */

interface StockRow {
  item_id: number;
  item_code: string;
  item_description: string;
  category: 'GENERAL' | 'RM' | 'FG' | 'TRADING' | 'WIP';
  opening_stock_qty: string;
  stock_valuation: string;
  uom_id: number | null;
  uom_code: string;
  department_id: number | null;
  department_name: string;
  cost_centre_id: number | null;
  cost_centre_name: string;
  item_type_name: string;
  main_group_name: string;
  live_stock_qty: string;
  allocated_stock_qty: string;
  available_stock_qty: string;
  qc_pending_stock_qty?: string;
  qc_pending_only_qty?: string;
  qc_hold_qty?: string;
  qc_rework_qty?: string;
  qc_rejected_qty?: string;
  min_stock: string;
  max_stock: string | null;
  reorder_level: string;
  reorder_qty: string;
  pending_indent_qty: string;
  pending_po_qty: string;
  pending_grn_qty: string;
  standard_rate: string;
  qc_required: boolean;
  stock_status: 'NORMAL' | 'BELOW_REORDER' | 'CRITICAL' | 'EXCESS';
}

interface OverviewData {
  kpis: {
    totalItems: number;
    totalStockQty: number;
    totalValuation: number;
    zeroStockCount?: number;
    positiveStockCount?: number;
    normalStock: number;
    belowReorder: number;
    criticalStock: number;
    excessStock: number;
    pendingIndentsCount: number;
    pendingIndentsQty: number;
    pendingPosCount: number;
    pendingPosQty: number;
    pendingRequisitionsCount: number;
    pendingRequisitionsQty: number;
    todayInwardQty: number;
    todayOutwardQty: number;
    todayTxnsCount: number;
    quarantinedCount?: number;
    unsyncedCount?: number;
  };
  unitsSummary?: Array<{
    primary_uom: string;
    item_count: number;
    total_qty: string;
  }>;
  categoryBreakdown: Array<{
    category: string;
    item_count: number;
    sheet_items_count?: number;
    unsynced_items_count?: number;
    stock_qty: string;
    sheet_stock_qty?: string;
    total_weight_kg?: string;
    weight_ton?: string;
    valuation: string;
    zero_stock_count?: number;
    positive_stock_count?: number;
    critical_count: number;
    below_reorder_count: number;
    quarantined_count?: number;
  }>;
  recentMovements: Array<{
    id: number;
    item_id: number;
    item_code: string;
    item_description: string;
    category: string;
    uom_code: string;
    txn_type: string;
    reference_type: string;
    reference_id: number;
    reference_no: string;
    inward_qty: string;
    outward_qty: string;
    balance_qty: string;
    txn_date: string;
    created_at: string;
    created_by_name: string;
  }>;
}

interface LedgerRow {
  id: number;
  item_id: number;
  item_code: string;
  item_description: string;
  category: string;
  uom_code: string;
  txn_type: string;
  reference_type: string;
  reference_id: number;
  reference_no: string;
  inward_qty: string;
  outward_qty: string;
  balance_qty: string;
  txn_date: string;
  created_at: string;
  created_by_name: string;
}

interface AdjustmentRow {
  id: number;
  adjustment_no: string;
  adjustment_date: string;
  item_id: number;
  item_code: string;
  item_description: string;
  category: string;
  system_stock_qty: string;
  actual_stock_qty: string;
  adjustment_qty: string;
  reason: string;
  findings: string;
  remarks: string;
  approver_name: string;
  created_by_name: string;
  created_at: string;
  reversed_at?: string | null;
  reversal_reason?: string | null;
}

interface RequisitionQueueRow {
  requisition_id: number;
  requisition_no: string;
  requisition_date: string;
  department_name: string;
  cost_centre_name: string;
  requester_name: string;
  status: string;
  hod_status: string;
  requisition_line_id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_description: string;
  requested_qty: string;
  issued_qty: string;
  balance_to_issue: string;
  uom_code: string;
  category: string;
  live_stock_qty: string;
  available_stock_qty: string;
}

interface MlnLotRow {
  id: number;
  mln_no: string;
  grn_id: number;
  grn_no: string;
  grn_date: string;
  item_id: number;
  item_code: string;
  item_description: string;
  uom_code: string;
  received_qty: string;
  issued_qty: string;
  balance_qty: string;
  location: string;
  batch_no: string;
  supplier_name: string;
  qc_status: string;
  grn_status: string;
  category: string;
}

interface AutoIndentRow {
  id: number;
  item_id: number;
  item_code: string;
  item_name: string;
  eligible_stock: string;
  min_stock: string;
  max_stock: string | null;
  reorder_level: string;
  suggested_qty: string;
  uom_id: number | null;
  uom_code: string;
  department_id: number | null;
  department_name: string;
  cost_centre_id: number | null;
  cost_centre_name: string;
  reason: string;
  config_issue?: string;
  indent_type_id?: number | null;
  indent_type_name?: string;
  resolved_indent_type_name?: string;
  current_live_stock?: string;
  allocated_stock_qty?: string;
  current_available_stock?: string;
  item_reorder_qty?: string | null;
  resolved_max_stock?: string | null;
  is_imported?: boolean;
  imported_status?: string;
  pending_po_qty?: string;
  open_indent_qty?: string;
  status: 'PENDING_APPROVAL' | 'STORE_APPROVED' | 'PURCHASE_APPROVED' | 'APPROVED' | 'CONVERTED' | 'REJECTED' | 'NEEDS_CONFIG';
  approver_id: number | null;
  approver_name: string | null;
  approved_at: string | null;
  rejection_reason: string | null;
  /** The indent a converted suggestion became (auto_indents.indent_id; null once that indent is deleted). */
  indent_id: number | null;
  indent_no: string;
  /** The server's own approve, reject and convert rules for this user and row (backend inventory/routes.ts). */
  can_approve: boolean;
  can_reject: boolean;
  can_convert: boolean;
  /** Another open suggestion for the same item: approve and convert wait until one of the two is rejected. */
  open_duplicate_id: number | null;
  open_duplicate_status: string | null;
  created_at: string;
}

/** GET /inventory/adjustments/book-stock/:id — the items row a physical count is posted against. */
interface BookStock {
  item_id: number;
  item_code: string;
  is_active: boolean;
  live_stock_qty: string;
}

interface AutoIndentStats {
  pending: number;
  storeApproved: number;
  approved: number;
  converted: number;
  rejected: number;
  needsConfig?: number;
  autoReorderIndents?: number;
  autoReorderLines?: number;
  total: number;
}

interface ReorderIndentLine {
  indent_line_id: number;
  line_no: number;
  item_id: number;
  item_code: string;
  item_name: string;
  item_description: string;
  item_specification: string;
  uom_code: string;
  indent_qty: string;
  ordered_qty: string;
  pending_qty: string;
  line_status: string;
  line_source: string;
  trigger_available_stock: string | null;
  trigger_reorder_level: string | null;
  trigger_max_stock: string | null;
  trigger_pipeline_qty: string | null;
  trigger_reason: string;
  auto_generated_at: string | null;
  current_live_stock: string;
  reorder_level: string | null;
  max_stock: string | null;
  reorder_qty: string | null;
  is_imported: boolean;
  imported_status: string;
}

interface ReorderIndentHeader {
  id: number;
  indent_no: string;
  indent_date: string;
  indent_time: string;
  status: string;
  indent_source: string;
  auto_trigger_event: string;
  indent_type_id: number | null;
  indent_type_name: string;
  department_name: string;
  cost_centre_name: string;
  line_count: number;
  total_indent_qty: string;
  total_ordered_qty: string;
  total_pending_qty: string;
  created_at: string;
  lines: ReorderIndentLine[];
}

const CATEGORY_NAMES: Record<string, string> = {
  ALL: 'All Categories',
  GENERAL: 'General Store & Spares',
  RM: 'Raw Materials (RM)',
  FG: 'Finished Goods (FG)',
  TRADING: 'Trading Materials',
  WIP: 'Work in Progress (WIP)',
};

const CATEGORY_TONES: Record<string, 'neutral' | 'success' | 'warning' | 'info'> = {
  GENERAL: 'neutral',
  RM: 'info',
  FG: 'success',
  TRADING: 'warning',
  WIP: 'neutral',
};

/** p3-invsync: the Store Requisition Queue's advanced filters. */
const REQ_QUEUE_FIELDS: AdvancedField[] = [
  { key: 'requisitionNo', label: 'Requisition no.', placeholder: 'Starts with…' },
  { key: 'itemCode', label: 'Item code', placeholder: 'Starts with…' },
  { key: 'requester', label: 'Requested by', placeholder: 'Name or code' },
  { key: 'department', label: 'Department', placeholder: 'Department' },
  {
    key: 'category', label: 'Stock group', type: 'select',
    options: [{ value: 'GENERAL', label: 'General' }, { value: 'RM', label: 'RM' }, { value: 'FG', label: 'FG' }, { value: 'TRADING', label: 'Trading' }, { value: 'WIP', label: 'WIP' }],
  },
  { key: 'dateFrom', label: 'Requisition from', type: 'date' },
  { key: 'dateTo', label: 'Requisition to', type: 'date' },
];

/** p3-invsync: the Stock Movement Ledger's advanced filters — each on what a ledger row holds. */
const LEDGER_FIELDS: AdvancedField[] = [
  { key: 'itemCode', label: 'Item code', placeholder: 'Starts with…' },
  { key: 'referenceNo', label: 'Document no. (GRN / issue / slip)', placeholder: 'Starts with…' },
  { key: 'mln', label: 'MLN / lot no.', placeholder: 'Starts with…' },
  { key: 'poNo', label: 'PO no.', placeholder: 'Starts with…' },
  { key: 'indentNo', label: 'Indent no.', placeholder: 'Starts with…' },
  { key: 'supplier', label: 'Supplier', placeholder: 'Supplier name' },
  { key: 'direction', label: 'Inward / outward', type: 'select', options: [{ value: 'IN', label: 'Inward' }, { value: 'OUT', label: 'Outward' }] },
  { key: 'location', label: 'Location / store', placeholder: 'Location' },
  { key: 'employee', label: 'Posted by (employee)', placeholder: 'Name or ID' },
  { key: 'dateFrom', label: 'From date', type: 'date' },
  { key: 'dateTo', label: 'To date', type: 'date' },
];

const STOCK_FIELDS: AdvancedField[] = [
  { key: 'itemCode', label: 'Item code', placeholder: 'Starts with…' },
  { key: 'dateFrom', label: 'From date', type: 'date' },
  { key: 'dateTo', label: 'To date', type: 'date' },
];

const ADJUSTMENT_FIELDS: AdvancedField[] = [
  { key: 'dateFrom', label: 'From date', type: 'date' },
  { key: 'dateTo', label: 'To date', type: 'date' },
];

const MLN_FIELDS: AdvancedField[] = [
  { key: 'mlnNo', label: 'MLN / Lot no.', placeholder: 'Starts with…' },
  { key: 'itemCode', label: 'Item code', placeholder: 'Starts with…' },
  { key: 'batchNo', label: 'Batch no.', placeholder: 'Batch…' },
  { key: 'location', label: 'Location', placeholder: 'Location…' },
  { key: 'status', label: 'Stock status', type: 'select', options: [{ value: 'ALL', label: 'All lots' }, { value: 'IN_STOCK', label: 'In stock (> 0)' }, { value: 'EXHAUSTED', label: 'Exhausted (0)' }] },
  { key: 'dateFrom', label: 'Inward from', type: 'date' },
  { key: 'dateTo', label: 'Inward to', type: 'date' },
];

/** The tabs that open a category workspace (CategoryWorkspaceView). */
const CATEGORY_TABS = ['rm', 'fg', 'wip', 'trading', 'general'];

/** `businessSubtitle`: the words for a user who does not see the sheet details (not sync.admin or system.admin). */
const PAGE_INFO: Record<string, { title: string; subtitle: string; businessSubtitle?: string }> = {
  overview: {
    title: 'Inventory Overview & Analytics',
    subtitle: 'Live stock valuation, operational KPIs, pipeline tracking and sync checkpoints',
    businessSubtitle: 'Live stock valuation, operational KPIs and pipeline tracking',
  },
  'movement-decision': {
    title: 'Stock Movement & Decision Management',
    subtitle: 'Track real stock movements, ageing bands, demand reservations, and review decisions',
  },
  rm: {
    title: 'Raw Material (RM)',
    subtitle: 'RM live stock, GRN inward, RM outward and production inward movements',
  },
  fg: {
    title: 'Finished Goods (FG)',
    subtitle: 'FG live stock, packing inward and sales/dispatch outward movements',
  },
  wip: {
    title: 'Work in Progress (WIP)',
    subtitle: 'WIP live stage stock, stage inward and stage outward movements',
  },
  trading: {
    title: 'Trading Materials',
    subtitle: 'Trading live stock, purchase inward and trading outward issues',
  },
  general: {
    title: 'General Stores & Spares',
    subtitle: 'General consumables live stock, GRN inward register and issue outward register',
  },
  stock: {
    title: 'Unified Stock Register',
    subtitle: 'Authoritative stock balances across all materials and finished goods',
  },
  ledger: {
    title: 'Stock Movement Ledger',
    subtitle: 'Complete chronological audit trail of inward receipts, store issues and adjustments',
  },
  mln: {
    title: 'MLN / Lot Register',
    subtitle: 'Material Lot Number (MLN) register with batch, location, receipt date and FIFO availability',
  },
  adjustments: {
    title: 'Physical Count Adjustments',
    subtitle: 'Cycle count physical reconciliation, variance tracking and findings audit',
  },
  'requisition-queue': {
    title: 'Store Requisition Queue',
    subtitle: 'Approved material requisitions awaiting issue from stores with real-time stock availability',
  },
  'auto-indent': {
    title: 'Auto Indent Replenishment',
    subtitle: 'Automated replenishment recommendations based on min/max and reorder thresholds',
  },
};

export default function InventoryStockPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const currentTab = searchParams.get('tab') || 'overview';
  const initialCategory = searchParams.get('category') || 'ALL';
  const navigate = useNavigate();
  const { can } = useAuth();
  // The sheet-sync details (sync buttons, sheet and quarantine counts) are for the
  // administrator; everyone else sees when the stock was last brought up to date.
  const dataAdmin = useIsDataAdmin();
  const toast = useToast();
  const qc = useQueryClient();
  const { filters, setFilters, clearFilters, activeCount } = useFilters();

  const setTab = (tab: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', tab);
      return next;
    });
  };

  /* ── Tab State ──────────────────────────────────────────────────────────── */
  // Stock Register
  const [stockPage, setStockPage] = useState(1);
  const [stockPageSize, setStockPageSize] = useState(25);
  const [stockSearch, setStockSearch] = useState('');
  const [stockCategory, setStockCategory] = useState<string>(initialCategory);
  const [stockStatusFilter, setStockStatusFilter] = useState('ALL');
  const [stockAdv, setStockAdv] = useState<AdvancedValues>({});
  const [stockSortBy, setStockSortBy] = useState<string | undefined>(undefined);
  const [stockSortDir, setStockSortDir] = useState<'asc' | 'desc'>('asc');

  // Movement Ledger
  const [ledgerPage, setLedgerPage] = useState(1);
  const [ledgerPageSize, setLedgerPageSize] = useState(25);
  const [ledgerSearch, setLedgerSearch] = useState('');
  const [ledgerCategory, setLedgerCategory] = useState<string>('ALL');
  const [ledgerTxnType, setLedgerTxnType] = useState<string>('');
  const [ledgerSortBy, setLedgerSortBy] = useState<string | undefined>(undefined);
  const [ledgerSortDir, setLedgerSortDir] = useState<'asc' | 'desc'>('desc');
  // p3-invsync: the ledger's advanced filters (server-side, combinable)
  const [ledgerAdv, setLedgerAdv] = useState<AdvancedValues>({});

  // Adjustments
  const [adjPage, setAdjPage] = useState(1);
  const [adjPageSize, setAdjPageSize] = useState(25);
  const [adjSearch, setAdjSearch] = useState('');
  const [adjAdv, setAdjAdv] = useState<AdvancedValues>({});
  const [isAdjModalOpen, setIsAdjModalOpen] = useState(false);
  const [adjItemSearch, setAdjItemSearch] = useState('');
  // The item only: its book stock is loaded when the modal opens (adjBookStock below).
  const [selectedAdjItem, setSelectedAdjItem] = useState<{
    id: number;
    code: string;
    description: string;
    category: string;
    uom: string;
    /** The category workspace's own (sheet) figure, when the count was opened from a workspace row. */
    sheetStock?: number;
  } | null>(null);
  const [adjActualCount, setAdjActualCount] = useState<string>('');
  // Whether the counter typed the count; an untouched count follows the book stock (countAfterBookRead).
  const [adjCountTyped, setAdjCountTyped] = useState(false);
  // A count the server refused because the book stock moved while it was open (409).
  const [adjRefused, setAdjRefused] = useState<{ shown: number; bookStock: number } | null>(null);
  const [adjReason, setAdjReason] = useState<string>('Cycle Count Reconciliation');
  const [adjFindings, setAdjFindings] = useState<string>('');
  const [adjRemarks, setAdjRemarks] = useState<string>('');
  const [adjMode, setAdjMode] = useState<'TARGET' | 'DELTA'>('TARGET');
  const [reversingAdj, setReversingAdj] = useState<AdjustmentRow | null>(null);
  const [reverseReason, setReverseReason] = useState('');

  // MLN / Lot Register
  const [mlnPage, setMlnPage] = useState(1);
  const [mlnPageSize, setMlnPageSize] = useState(25);
  const [mlnSearch, setMlnSearch] = useState('');
  const [mlnCategory, setMlnCategory] = useState<string>('ALL');
  const [mlnAdv, setMlnAdv] = useState<AdvancedValues>({});
  const [mlnSortBy, setMlnSortBy] = useState<string | undefined>(undefined);
  const [mlnSortDir, setMlnSortDir] = useState<'asc' | 'desc'>('desc');

  // Requisition Queue
  const [reqQueueSearch, setReqQueueSearch] = useState('');
  const [reqStockFilter, setReqStockFilter] = useState<'ALL' | 'READY' | 'SHORTAGE'>('ALL');

  // Auto Indent
  const [indentPage, setIndentPage] = useState(1);
  const [indentPageSize, setIndentPageSize] = useState(25);
  const [indentSearch, setIndentSearch] = useState('');
  const [indentStatusFilter, setIndentStatusFilter] = useState('');
  const [rejectingItem, setRejectingItem] = useState<AutoIndentRow | null>(null);
  const [rejectionReason, setRejectionReason] = useState('');

  /* ── Queries ────────────────────────────────────────────────────────────── */

  // 1. Overview
  const { data: overviewData, isLoading: overviewLoading } = useQuery({
    queryKey: ['inventory-overview'],
    queryFn: () => api.get<OverviewData>('/inventory/overview'),
    enabled: currentTab === 'overview',
  });

  // 2. Stock Register
  const stockParams = {
    page: stockPage,
    pageSize: stockPageSize,
    search: (filters.search as string) || stockSearch || undefined,
    category: stockCategory !== 'ALL' ? stockCategory : undefined,
    stockStatus: stockStatusFilter !== 'ALL' ? stockStatusFilter : undefined,
    departmentId: filters.departmentId,
    costCentreId: filters.costCentreId,
    mainGroupId: filters.mainGroupId,
    itemTypeId: filters.itemTypeId,
    itemId: filters.itemId,
    uomId: filters.uomId,
    hodId: filters.hodId,
    ...(stockSortBy ? { sortBy: stockSortBy, sortDir: stockSortDir } : {}),
    ...stockAdv,
  };

  const { data: stockData, isLoading: stockLoading } = useQuery({
    queryKey: ['inventory-stock', stockParams],
    queryFn: () =>
      api.getWithMeta<
        StockRow[],
        PageMeta & {
          summary?: {
            totalActive: number;
            normalStock: number;
            belowReorder: number;
            criticalStock: number;
            excessStock: number;
            totalValuation: number;
            categories?: Record<string, number>;
          };
        }
      >(`/inventory/stock${qs(stockParams)}`),
    enabled: currentTab === 'stock',
  });

  // 3. Movement Ledger
  const ledgerParams = {
    page: ledgerPage,
    pageSize: ledgerPageSize,
    search: ledgerSearch || undefined,
    category: ledgerCategory !== 'ALL' ? ledgerCategory : undefined,
    txnType: ledgerTxnType || undefined,
    uomId: filters.uomId,
    fromDate: filters.dateFrom,
    toDate: filters.dateTo,
    ...(ledgerSortBy ? { sortBy: ledgerSortBy, sortDir: ledgerSortDir } : {}),
    ...ledgerAdv,
  };

  const { data: ledgerData, isLoading: ledgerLoading } = useQuery({
    queryKey: ['inventory-ledger', ledgerParams],
    queryFn: () =>
      api.getWithMeta<
        LedgerRow[],
        PageMeta & {
          summary?: {
            totalMovements: number;
            totalInward: number;
            totalOutward: number;
          };
        }
      >(`/inventory/ledger${qs(ledgerParams)}`),
    enabled: currentTab === 'ledger',
  });

  // 4. Adjustments History
  const adjParams = {
    page: adjPage,
    pageSize: adjPageSize,
    search: adjSearch || undefined,
    fromDate: filters.dateFrom,
    toDate: filters.dateTo,
    ...adjAdv,
  };

  const { data: adjData, isLoading: adjLoading } = useQuery({
    queryKey: ['inventory-adjustments', adjParams],
    queryFn: () => api.getWithMeta<AdjustmentRow[], PageMeta>(`/inventory/adjustments${qs(adjParams)}`),
    enabled: currentTab === 'adjustments',
  });

  // 5. MLN / Lot Register
  const mlnParams = {
    page: mlnPage,
    pageSize: mlnPageSize,
    search: mlnSearch || undefined,
    category: mlnCategory !== 'ALL' ? mlnCategory : undefined,
    ...(mlnSortBy ? { sortBy: mlnSortBy, sortDir: mlnSortDir } : {}),
    ...mlnAdv,
  };

  const { data: mlnData, isLoading: mlnLoading } = useQuery({
    queryKey: ['inventory-mln', mlnParams],
    queryFn: () =>
      api.getWithMeta<
        MlnLotRow[],
        PageMeta & {
          summary?: {
            totalMlns: number;
            totalReceivedQty: number;
            totalIssuedQty: number;
            totalBalanceQty: number;
          };
        }
      >(`/inventory/mln-lots${qs(mlnParams)}`),
    enabled: currentTab === 'mln',
  });

  // Items search for adjustment modal
  const { data: adjItemCandidates } = useQuery({
    queryKey: ['inventory-adj-candidates', adjItemSearch],
    queryFn: () => api.getWithMeta<StockRow[], PageMeta>(`/inventory/stock?search=${encodeURIComponent(adjItemSearch)}&pageSize=10`),
    enabled: isAdjModalOpen && adjItemSearch.length >= 2,
  });

  // The book stock the count is posted against: the item's ERP stock, read fresh whenever the
  // modal opens on an item, from whichever screen. A category workspace passed its own sheet
  // figure instead, so the modal showed 6 as the book stock while the server posted against 26,
  // and the pre-filled count took the stock from 26 to 6 (E2E S5-18). Read from the very row the
  // count is posted against, active or not: the stock register lists active items only, and a
  // workspace row of an inactive item could not be counted at all (T2 review).
  const adjItemId = isAdjModalOpen ? selectedAdjItem?.id : undefined;
  const adjBookQuery = useQuery({
    queryKey: ['inventory-adj-book-stock', adjItemId],
    queryFn: () => api.get<BookStock>(`/inventory/adjustments/book-stock/${adjItemId}`),
    enabled: adjItemId !== undefined,
    // Never an earlier read: a count reopened later must not be pre-filled with an old figure.
    staleTime: 0,
    gcTime: 0,
  });
  const adjBookStock = adjBookQuery.data ? Number(adjBookQuery.data.live_stock_qty || 0) : null;

  // Pre-fill the count with the book stock once it is known, and again whenever it is read anew
  // while the counter has typed nothing; a typed figure is never overwritten.
  useEffect(() => {
    if (adjItemId === undefined) return;
    setAdjActualCount((c) => countAfterBookRead(c, adjCountTyped, adjBookStock));
  }, [adjItemId, adjBookStock, adjCountTyped]);

  // 5. Requisition Queue (p3-invsync: its advanced filters are applied by the server, around the queue's
  // own availability order, so an item's available stock still counts every earlier claim on it)
  const [reqQueueAdv, setReqQueueAdv] = useState<AdvancedValues>({});
  const { data: reqQueueData, isLoading: reqQueueLoading } = useQuery({
    queryKey: ['inventory-requisition-queue', reqQueueAdv],
    queryFn: () => api.get<RequisitionQueueRow[]>(`/inventory/requisition-queue${qs(reqQueueAdv)}`),
    enabled: currentTab === 'requisition-queue',
  });

  // 6. Auto Indent
  const indentParams = {
    page: filters.page ?? indentPage,
    pageSize: filters.pageSize ?? indentPageSize,
    search: (filters.search as string) || indentSearch || undefined,
    status: indentStatusFilter || undefined,
    dateFrom: filters.dateFrom,
    dateTo: filters.dateTo,
    userId: filters.userId,
    departmentId: filters.departmentId,
    costCentreId: filters.costCentreId,
    itemId: filters.itemId,
    hodId: filters.hodId,
  };

  const { data: autoIndentData, isLoading: autoIndentLoading } = useQuery({
    queryKey: ['auto-indents', indentParams],
    queryFn: () => api.getWithMeta<AutoIndentRow[], PageMeta & { totals?: { totalQty: number } }>(`/inventory/auto-indents${qs(indentParams)}`),
    enabled: currentTab === 'auto-indent',
  });

  const { data: autoIndentStats } = useQuery({
    queryKey: ['auto-indents-stats'],
    queryFn: () => api.get<AutoIndentStats>('/inventory/auto-indents/stats'),
  });

  const { data: reorderIndentsData, isLoading: reorderIndentsLoading } = useQuery({
    queryKey: ['reorder-indents', indentSearch],
    queryFn: () =>
      api.getWithMeta<ReorderIndentHeader[], PageMeta>(
        `/inventory/reorder-indents${qs({ page: 1, pageSize: 25, search: indentSearch || undefined })}`,
      ),
    enabled: currentTab === 'auto-indent',
  });
  const [expandedReorderIds, setExpandedReorderIds] = useState<Record<number, boolean>>({});

  /* ── Mutations ──────────────────────────────────────────────────────────── */

  // Stock Adjustment Submit. Posted once per count: a double click sends nothing more, and
  // the same count sent again (a time-out, a reload) answers with the first adjustment. The
  // book-stock check below would refuse such a repeat as "Nothing was posted" although the
  // first had posted; a count equal to the book stock it would not refuse at all.
  const adjustment = useSubmitOnce({
    formId: 'stock-count',
    send: (payload: {
      itemId: number; actualStockQty: number; adjustmentQty?: number; mode?: 'TARGET' | 'DELTA'; expectedSystemQty: number; reason: string; findings: string; remarks: string;
    }, key) =>
      api.post<{ adjustmentNo: string; deltaQty: string; message: string }>('/inventory/adjustments', payload, { idempotencyKey: key }),
    onSuccess: (res) => {
      toast.success(res.message);
      setIsAdjModalOpen(false);
      setSelectedAdjItem(null);
      setAdjActualCount('');
      setAdjFindings('');
      setAdjRemarks('');
      adjustment.reset();
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
      void qc.invalidateQueries({ queryKey: ['inventory-ledger'] });
      void qc.invalidateQueries({ queryKey: ['inventory-adjustments'] });
      void qc.invalidateQueries({ queryKey: ['inventory-overview'] });
    },
    onError: (err) => {
      toast.fromError(err, 'Failed to post physical stock adjustment');
      // A count refused because the book stock moved since it was read: the modal says so and
      // reads the figure again, and an untouched count follows it (countAfterBookRead).
      if (err instanceof ApiError && err.status === 409 && err.details?.bookStock !== undefined) {
        setAdjRefused({ shown: Number(err.details.shown), bookStock: Number(err.details.bookStock) });
      }
      // Not after an answer that may have posted (a time-out, a lost connection): the book
      // stock it would read is the one this count just set, so pressing again would post a
      // second, zero-variance count under a new key instead of finding the first.
      if (!isOutcomeUnknown(err)) void qc.invalidateQueries({ queryKey: ['inventory-adj-book-stock'] });
    },
  });

  // Stock Adjustment Reverse — undoes the count through its own reversal ledger entry, once.
  const reverseAdj = useSubmitOnce({
    formId: 'stock-count-reverse',
    send: ({ id, reason }: { id: number; reason: string }, key) =>
      api.post<{ message: string }>(`/inventory/adjustments/${id}/reverse`, { reason }, { idempotencyKey: key }),
    onSuccess: (res) => {
      toast.success(res.message);
      setReversingAdj(null);
      setReverseReason('');
      reverseAdj.reset();
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
      void qc.invalidateQueries({ queryKey: ['inventory-ledger'] });
      void qc.invalidateQueries({ queryKey: ['inventory-adjustments'] });
      void qc.invalidateQueries({ queryKey: ['inventory-overview'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to reverse the adjustment'),
  });

  // Reorder Auto-Indent Check (Priority 1 — generates/updates merged Indent Type indents)
  const reorderRunMutation = useMutation({
    mutationFn: () =>
      api.post<{
        evaluated: number;
        indentsCreated: number;
        indentsUpdated: number;
        flaggedNeedsConfig: number;
        message: string;
      }>('/inventory/reorder-indents/run'),
    onSuccess: (res) => {
      toast.success(res.message);
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents-stats'] });
      void qc.invalidateQueries({ queryKey: ['reorder-indents'] });
      void qc.invalidateQueries({ queryKey: ['indents'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to run Reorder Level indent check'),
  });

  // Auto Indent Scan
  const generateMutation = useMutation({
    mutationFn: () => api.post<{ candidates: number; generated: number; message: string }>('/inventory/auto-indent/generate'),
    onSuccess: (res) => {
      toast.success(res.message);
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents-stats'] });
      void qc.invalidateQueries({ queryKey: ['inventory-overview'] });
      setTab('auto-indent');
    },
    onError: (err) => toast.fromError(err, 'Failed to scan inventory for auto-indent'),
  });

  // Auto Indent Approve
  const approveMutation = useMutation({
    mutationFn: (id: number) => api.post(`/inventory/auto-indents/${id}/approve`, {}),
    onSuccess: () => {
      toast.success('Auto indent approved successfully.');
      void qc.invalidateQueries({ queryKey: ['auto-indents'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents-stats'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to approve auto indent'),
  });

  // Auto Indent Reject
  const rejectMutation = useMutation({
    mutationFn: ({ id, reason }: { id: number; reason: string }) =>
      api.post(`/inventory/auto-indents/${id}/reject`, { reason }),
    onSuccess: () => {
      toast.success('Auto indent suggestion rejected.');
      setRejectingItem(null);
      setRejectionReason('');
      void qc.invalidateQueries({ queryKey: ['auto-indents'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents-stats'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to reject auto indent'),
  });

  // Auto Indent Convert: creates an indent, once per press.
  const convert = useSubmitOnce({
    formId: 'auto-indent-convert',
    send: ({ id }: { id: number }, key) =>
      api.post<{ indentId: number; indentNo: string; message: string }>(`/inventory/auto-indents/${id}/convert`, undefined, { idempotencyKey: key }),
    onSuccess: (res) => {
      toast.success(res.message);
      void qc.invalidateQueries({ queryKey: ['auto-indents'] });
      void qc.invalidateQueries({ queryKey: ['auto-indents-stats'] });
      navigate(`/indents/${res.indentId}`);
    },
    onError: (err) => toast.fromError(err, 'Failed to convert suggestion to indent'),
  });

  // Sync All 5 Google Sheets
  const syncAllMutation = useMutation({
    mutationFn: () => api.post<Array<Parameters<typeof describeSync>[0]>>('/inventory/sync-all', {}),
    onSuccess: (results) => {
      const notDone = results.filter((r) => r.status !== 'SUCCESS');
      if (notDone.length === 0) {
        toast.success(`All 5 Google Sheets synced. ${results.map(describeSync).join(' ')}`);
      } else {
        toast.error(
          `${notDone.map((r) => r.category).join(', ')} not fully synced: ` +
          notDone.map((r) => r.errorMessage ?? r.status).join(' ') +
          (results.length > notDone.length ? ` The others synced: ${results.filter((r) => r.status === 'SUCCESS').map(describeSync).join(' ')}` : ''),
        );
      }
      void qc.invalidateQueries({ queryKey: ['inventory-overview'] });
      void qc.invalidateQueries({ queryKey: ['inventory-stock'] });
      void qc.invalidateQueries({ queryKey: ['inventory-category-summary'] });
      void qc.invalidateQueries({ queryKey: ['inventory-category-items'] });
    },
    onError: (err) => toast.fromError(err, 'Failed to synchronize all Google Sheets'),
  });

  /* ── Export Handlers ────────────────────────────────────────────────────── */

  const exportStockCsv = async () => {
    try {
      // The list's own parameters: the file dropped its department, group, item and HOD filters.
      const q = qs({ ...stockParams, page: undefined, pageSize: undefined });
      await downloadFile(`/inventory/stock/export${q}`, `inventory_stock_register_${stockCategory.toLowerCase()}.csv`);
      toast.success('Inventory stock register exported successfully.');
    } catch (err) {
      toast.fromError(err, 'Failed to export stock CSV');
    }
  };

  const exportLedgerCsv = async () => {
    try {
      // The list's own parameters: the file dropped the date range (2026-10-16 audit, F06).
      const q = qs({ ...ledgerParams, page: undefined, pageSize: undefined });
      await downloadFile(`/inventory/ledger/export${q}`, 'stock_movement_ledger.csv');
      toast.success('Movement ledger exported successfully.');
    } catch (err) {
      toast.fromError(err, 'Failed to export ledger CSV');
    }
  };

  const exportMlnXlsx = async () => {
    try {
      const q = qs({ ...mlnParams, page: undefined, pageSize: undefined });
      await downloadFile(`/inventory/mln-lots/export${q}`, `mln_lots_${mlnCategory.toLowerCase()}_${new Date().toISOString().slice(0, 10)}.xlsx`);
      toast.success('MLN lot register exported successfully.');
    } catch (err) {
      toast.fromError(err, 'Failed to export MLN lot register');
    }
  };

  /* ── Stock Adjustment Helper ────────────────────────────────────────────── */

  /** The item counted: its count starts untouched, pre-filled with its book stock once loaded. */
  const chooseAdjItem = (item: NonNullable<typeof selectedAdjItem>) => {
    setSelectedAdjItem(item);
    setAdjActualCount('');
    setAdjCountTyped(false);
    setAdjRefused(null);
    setAdjMode('TARGET');
  };

  const openAdjustment = (item: NonNullable<typeof selectedAdjItem>) => {
    chooseAdjItem(item);
    setAdjReason('Cycle Count Reconciliation');
    setAdjFindings('');
    setAdjRemarks('');
    setIsAdjModalOpen(true);
  };

  const openAdjustmentForItem = (r: StockRow) =>
    openAdjustment({ id: r.item_id, code: r.item_code, description: r.item_description, category: r.category, uom: r.uom_code });

  const { computedDelta, expectedResultStock } = useMemo(() => {
    if (adjBookStock === null || adjActualCount === '') {
      return { computedDelta: 0, expectedResultStock: adjBookStock ?? 0 };
    }
    const val = Number(adjActualCount);
    if (isNaN(val)) return { computedDelta: 0, expectedResultStock: adjBookStock ?? 0 };

    if (adjMode === 'DELTA') {
      // Live Stock = -0.05, Adjustment = -0.05 -> Expected Result = 0.00
      // Target = Current - Adjustment
      const target = Number((adjBookStock - val).toFixed(4));
      const delta = Number((target - adjBookStock).toFixed(4));
      return { computedDelta: delta, expectedResultStock: target };
    } else {
      // Target Mode:
      // If book stock is negative (e.g. -0.05) and the user typed -0.05 to offset it:
      if (adjBookStock < 0 && Math.abs(val - adjBookStock) < 0.0001) {
        return { computedDelta: -adjBookStock, expectedResultStock: 0 };
      }
      const target = val;
      const delta = Number((target - adjBookStock).toFixed(4));
      return { computedDelta: delta, expectedResultStock: target };
    }
  }, [adjBookStock, adjActualCount, adjMode]);

  /* ── Tab Columns ────────────────────────────────────────────────────────── */

  // 1. Stock Register Columns
  const stockColumns: Column<StockRow>[] = [
    {
      key: 'item_code',
      header: 'Item Code',
      width: '120px',
      render: (r) => <span className="cell-code font-medium">{r.item_code}</span>,
    },
    {
      key: 'item_description',
      header: 'Item Name & Category',
      render: (r) => (
        <div>
          <div className="cell-strong">{r.item_description}</div>
          <div className="row" style={{ gap: 6, marginTop: 2, alignItems: 'center' }}>
            <Badge tone={CATEGORY_TONES[r.category] || 'neutral'} plain>
              {r.category || 'GENERAL'}
            </Badge>
            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
              {[r.main_group_name, r.item_type_name].filter(Boolean).join(' • ')}
            </span>
          </div>
        </div>
      ),
    },
    {
      key: 'cost_centre',
      header: 'Cost Centre / Dept',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div>{r.cost_centre_name || '—'}</div>
          <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-2xs)' }}>{r.department_name}</div>
        </div>
      ),
    },
    {
      key: 'uom',
      header: 'UOM',
      align: 'center',
      width: '70px',
      render: (r) => <Badge tone="neutral" plain>{toShortUom(r.uom_code)}</Badge>,
    },
    {
      key: 'available_stock',
      header: 'Usable / Physical Stock',
      align: 'right',
      render: (r) => {
        const physical = Number(r.live_stock_qty || 0);
        const usable = Number(r.available_stock_qty || 0);
        const allocated = Number(r.allocated_stock_qty || 0);
        const qcPending = Number(r.qc_pending_only_qty ?? r.qc_pending_stock_qty ?? 0);
        const qcHold = Number(r.qc_hold_qty || 0);
        const qcRework = Number(r.qc_rework_qty || 0);
        const qcRejected = Number(r.qc_rejected_qty || 0);
        return (
          <div>
            <div className="num cell-strong" style={{ color: usable <= 0 ? 'var(--danger-600)' : 'inherit' }}>
              {qty(r.available_stock_qty)}
            </div>
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
              <span>{qty(physical)} usable</span>
              {allocated > 0 && <span style={{ color: 'var(--warning-600)', marginLeft: 4 }}>• {qty(allocated)} rsvd</span>}
              {qcPending > 0 && <span style={{ color: 'var(--brand-600)', marginLeft: 4 }}>• {qty(qcPending)} pend QC</span>}
              {qcHold > 0 && <span style={{ color: 'var(--warning-700)', marginLeft: 4 }}>• {qty(qcHold)} hold</span>}
              {qcRework > 0 && <span style={{ color: 'var(--warning-700)', marginLeft: 4 }}>• {qty(qcRework)} rework</span>}
              {qcRejected > 0 && <span style={{ color: 'var(--danger-600)', marginLeft: 4 }}>• {qty(qcRejected)} rej</span>}
            </div>
          </div>
        );
      },
    },
    {
      key: 'valuation',
      header: 'Valuation',
      align: 'right',
      render: (r) => (
        <div className="num" style={{ fontSize: 'var(--text-xs)' }}>
          <div>{money(r.stock_valuation)}</div>
          <div style={{ color: 'var(--text-faint)', fontSize: 'var(--text-2xs)' }}>@{money(r.standard_rate)}</div>
        </div>
      ),
    },
    {
      key: 'reorder_level',
      header: 'Reorder Level',
      align: 'right',
      render: (r) => <span className="num">{qty(r.reorder_level)}</span>,
    },
    {
      key: 'min_stock',
      header: 'Min / Max',
      align: 'right',
      render: (r) => (
        <div className="num" style={{ fontSize: 'var(--text-xs)' }}>
          <div>{qty(r.min_stock)} min</div>
          {r.max_stock && <div style={{ color: 'var(--text-faint)' }}>{qty(r.max_stock)} max</div>}
        </div>
      ),
    },
    {
      key: 'pipeline',
      header: 'In Pipeline',
      align: 'right',
      render: (r) => {
        const ind = Number(r.pending_indent_qty);
        const po = Number(r.pending_po_qty);
        if (ind === 0 && po === 0) return <span className="cell-muted">—</span>;
        return (
          <div className="num" style={{ fontSize: 'var(--text-xs)', color: 'var(--brand-600)' }}>
            {ind > 0 && <div>{qty(ind)} Indent</div>}
            {po > 0 && <div>{qty(po)} PO</div>}
          </div>
        );
      },
    },
    {
      key: 'status',
      header: 'Stock Status',
      align: 'center',
      render: (r) => {
        if (r.stock_status === 'CRITICAL') return <Badge tone="danger">Critical / Low</Badge>;
        if (r.stock_status === 'BELOW_REORDER') return <Badge tone="warning">Below Reorder</Badge>;
        if (r.stock_status === 'EXCESS') return <Badge tone="info">Excess Stock</Badge>;
        return <Badge tone="success">Healthy</Badge>;
      },
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      locked: true,
      render: (r) =>
        can('inventory.adjust') ? (
          <Button
            variant="ghost"
            size="sm"
            icon={<ClipboardCheck size={13} />}
            onClick={() => openAdjustmentForItem(r)}
            title="Perform physical count adjustment"
          >
            Adjust
          </Button>
        ) : null,
    },
  ];

  // 2. Movement Ledger Columns
  const ledgerColumns: Column<LedgerRow>[] = [
    {
      key: 'txn_date',
      header: 'Date & Time',
      width: '130px',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div className="cell-strong">{formatDate(r.txn_date)}</div>
          <div style={{ color: 'var(--text-faint)', fontSize: '10px' }}>
            {new Date(r.created_at).toLocaleTimeString('en-IN', { hour12: false })}
          </div>
        </div>
      ),
    },
    {
      key: 'item_code',
      header: 'Item',
      render: (r) => (
        <div>
          <span className="cell-code font-medium">{r.item_code}</span>
          <div className="cell-strong" style={{ fontSize: 'var(--text-xs)' }}>{r.item_description}</div>
          <Badge tone={CATEGORY_TONES[r.category] || 'neutral'} plain>
            {r.category || 'GENERAL'}
          </Badge>
        </div>
      ),
    },
    {
      key: 'txn_type',
      header: 'Movement Type',
      align: 'center',
      // Every ledger type in words (lib/status.ts): four were mapped and the rest showed raw codes (E2E S5-15b).
      render: (r) => <MovementChip type={r.txn_type} direction={Number(r.inward_qty || 0) > 0 ? 'IN' : 'OUT'} />,
    },
    {
      key: 'reference_no',
      header: 'Reference Doc',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <span className="cell-code">{r.reference_no || '—'}</span>
          <div style={{ color: 'var(--text-faint)', fontSize: '10px' }}>{r.reference_type}</div>
        </div>
      ),
    },
    {
      key: 'inward_qty',
      header: 'Inward',
      align: 'right',
      render: (r) => {
        const val = Number(r.inward_qty || 0);
        return val > 0 ? (
          <span className="num cell-strong" style={{ color: 'var(--success-600)' }}>
            +{qty(val)}
          </span>
        ) : (
          <span className="cell-muted">—</span>
        );
      },
    },
    {
      key: 'outward_qty',
      header: 'Outward',
      align: 'right',
      render: (r) => {
        const val = Number(r.outward_qty || 0);
        return val > 0 ? (
          <span className="num cell-strong" style={{ color: 'var(--danger-600)' }}>
            -{qty(val)}
          </span>
        ) : (
          <span className="cell-muted">—</span>
        );
      },
    },
    {
      key: 'balance_qty',
      header: 'Balance Stock',
      align: 'right',
      render: (r) => (
        <span className="num cell-strong" style={{ fontSize: 'var(--text-sm)' }}>
          {qty(r.balance_qty)} <span style={{ fontSize: '10px', color: 'var(--text-faint)' }}>{toShortUom(r.uom_code)}</span>
        </span>
      ),
    },
    {
      key: 'created_by_name',
      header: 'Recorded By',
      render: (r) => <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>{r.created_by_name || 'System'}</span>,
    },
  ];

  // 3. Stock Adjustments Columns
  const adjColumns: Column<AdjustmentRow>[] = [
    {
      key: 'adjustment_no',
      header: 'Adjustment No',
      render: (r) => (
        <div>
          <span className="cell-code font-medium">{r.adjustment_no}</span>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{formatDate(r.adjustment_date)}</div>
        </div>
      ),
    },
    {
      key: 'item',
      header: 'Item',
      render: (r) => (
        <div>
          <div className="cell-strong">{r.item_code}</div>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.item_description}</div>
          <Badge tone={CATEGORY_TONES[r.category] || 'neutral'} plain>
            {r.category}
          </Badge>
        </div>
      ),
    },
    {
      key: 'system_stock_qty',
      header: 'System Stock',
      align: 'right',
      render: (r) => <span className="num">{qty(r.system_stock_qty)}</span>,
    },
    {
      key: 'actual_stock_qty',
      header: 'Actual Count',
      align: 'right',
      render: (r) => <span className="num cell-strong">{qty(r.actual_stock_qty)}</span>,
    },
    {
      key: 'adjustment_qty',
      header: 'Variance (Delta)',
      align: 'right',
      render: (r) => {
        const delta = Number(r.adjustment_qty || 0);
        const isPositive = delta > 0;
        return (
          <span
            className="num cell-strong"
            style={{ color: isPositive ? 'var(--success-600)' : delta < 0 ? 'var(--danger-600)' : 'inherit' }}
          >
            {isPositive ? `+${qty(delta)}` : qty(delta)}
          </span>
        );
      },
    },
    {
      key: 'reason',
      header: 'Reason & Findings',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div className="cell-strong">{r.reason}</div>
          {r.findings && <div style={{ color: 'var(--text-faint)' }}>{r.findings}</div>}
        </div>
      ),
    },
    {
      key: 'approver_name',
      header: 'Auditor / Approver',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div>{r.approver_name || r.created_by_name}</div>
          <div style={{ color: 'var(--text-faint)', fontSize: '10px' }}>{formatDateTime(r.created_at)}</div>
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (r) =>
        r.reversed_at ? (
          <div style={{ fontSize: 'var(--text-xs)' }}>
            <Badge tone="neutral">Reversed</Badge>
            {r.reversal_reason && <div style={{ color: 'var(--text-faint)', marginTop: 2 }}>{r.reversal_reason}</div>}
          </div>
        ) : can('inventory.adjust') ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setReversingAdj(r);
              setReverseReason('');
            }}
          >
            Reverse
          </Button>
        ) : (
          <Badge tone="success">Posted</Badge>
        ),
    },
  ];

  // 4. Requisition Queue Columns
  const reqQueueColumns: Column<RequisitionQueueRow>[] = [
    {
      key: 'requisition_no',
      header: 'Requisition',
      render: (r) => (
        <div>
          <Link to={`/requisitions/${r.requisition_id}`} className="cell-code font-medium hover:underline">
            {r.requisition_no}
          </Link>
          <div style={{ fontSize: '10px', color: 'var(--text-faint)' }}>{formatDate(r.requisition_date)}</div>
        </div>
      ),
    },
    {
      key: 'requester_name',
      header: 'Requester / Dept',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          <div className="cell-strong">{r.requester_name}</div>
          <div style={{ color: 'var(--text-faint)' }}>{[r.department_name, r.cost_centre_name].filter(Boolean).join(' • ')}</div>
        </div>
      ),
    },
    {
      key: 'item',
      header: 'Item',
      render: (r) => (
        <div>
          <span className="cell-code">{r.item_code}</span>
          <div className="cell-strong" style={{ fontSize: 'var(--text-xs)' }}>{r.item_description}</div>
          <Badge tone={CATEGORY_TONES[r.category] || 'neutral'} plain>
            {r.category}
          </Badge>
        </div>
      ),
    },
    {
      key: 'requested_qty',
      header: 'Requested',
      align: 'right',
      render: (r) => <span className="num">{qty(r.requested_qty)} {toShortUom(r.uom_code)}</span>,
    },
    {
      key: 'issued_qty',
      header: 'Issued',
      align: 'right',
      render: (r) => <span className="num">{qty(r.issued_qty)}</span>,
    },
    {
      key: 'balance_to_issue',
      header: 'Balance to Issue',
      align: 'right',
      render: (r) => (
        <span className="num cell-strong" style={{ color: 'var(--brand-700)', fontSize: 'var(--text-sm)' }}>
          {qty(r.balance_to_issue)} {toShortUom(r.uom_code)}
        </span>
      ),
    },
    {
      key: 'available_stock',
      header: 'Available Stock',
      align: 'right',
      render: (r) => {
        const avail = Number(r.available_stock_qty || 0);
        const bal = Number(r.balance_to_issue || 0);
        const hasEnough = avail >= bal;
        return (
          <div className="num">
            <div style={{ color: hasEnough ? 'var(--success-600)' : 'var(--danger-600)', fontWeight: 600 }}>
              {qty(r.available_stock_qty)}
            </div>
            <div style={{ fontSize: '10px', color: 'var(--text-faint)' }}>
              {hasEnough ? 'Sufficient' : 'Shortage'}
            </div>
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: 'Action',
      align: 'right',
      locked: true,
      render: (r) => (
        <Link to={`/requisitions/${r.requisition_id}`}>
          <Button variant="primary" size="sm" icon={<PackageSearch size={13} />}>
            Issue
          </Button>
        </Link>
      ),
    },
  ];

  // 5. Auto Indents Columns (enriched with full stock thresholds, Indent Type, pipeline & Imported status)
  const indentColumns: Column<AutoIndentRow>[] = [
    {
      key: 'item_code',
      header: 'Item',
      render: (r) => (
        <div style={{ minWidth: 210, maxWidth: 320 }}>
          <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <Link to={`/masters/items/${r.item_id}`} className="cell-code font-medium">{r.item_code}</Link>
            {(r.resolved_indent_type_name || r.indent_type_name) && (
              <Badge tone="neutral" plain>{r.resolved_indent_type_name || r.indent_type_name}</Badge>
            )}
            {r.imported_status === 'VERIFICATION_REQUIRED'
              ? <Badge tone="warning" plain>Imported: Verify</Badge>
              : r.is_imported
                ? <Badge tone="info" plain>Imported: YES</Badge>
                : null}
          </div>
          <div className="cell-strong cell-wrap">{r.item_name}</div>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
            {[r.department_name, r.cost_centre_name].filter(Boolean).join(' • ') || '—'}
          </div>
        </div>
      ),
    },
    {
      key: 'reason',
      header: 'Trigger / Config Issue',
      render: (r) => (
        <div style={{ minWidth: 160, maxWidth: 250 }}>
          <div className="cell-muted cell-wrap">{r.reason}</div>
          {r.config_issue && (
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--warning-700)', fontWeight: 600, marginTop: 2 }}>
              {r.config_issue}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'eligible_stock',
      header: 'Stock & Thresholds',
      align: 'right',
      render: (r) => {
        const uom = toShortUom(r.uom_code);
        const curAvail = r.current_available_stock ?? r.eligible_stock;
        const maxVal = r.resolved_max_stock ?? r.max_stock;
        return (
          <div className="num" style={{ minWidth: 145 }}>
            <div style={{ color: Number(curAvail) <= 0 ? 'var(--danger-600)' : 'inherit', fontWeight: 600 }}>
              Avail: {qty(curAvail)} {uom}
            </div>
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
              ROL: {qty(r.reorder_level)} · Min: {qty(r.min_stock)} · Max: {maxVal != null ? qty(maxVal) : '—'}
              {r.item_reorder_qty != null && Number(r.item_reorder_qty) > 0 ? ` · ReorderQty: ${qty(r.item_reorder_qty)}` : ''}
            </div>
          </div>
        );
      },
    },
    {
      key: 'pipeline',
      header: 'Open Pipeline',
      align: 'right',
      render: (r) => {
        const uom = toShortUom(r.uom_code);
        const poQty = Number(r.pending_po_qty ?? 0);
        const indQty = Number(r.open_indent_qty ?? 0);
        return (
          <div className="num" style={{ fontSize: 'var(--text-xs)' }}>
            <div>PO: <span style={{ fontWeight: poQty > 0 ? 600 : 400 }}>{qty(poQty)} {uom}</span></div>
            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>Indent: {qty(indQty)} {uom}</div>
          </div>
        );
      },
    },
    {
      key: 'suggested_qty',
      header: 'Suggested Qty',
      align: 'right',
      render: (r) => (
        Number(r.suggested_qty) > 0 ? (
          <span className="num cell-strong" style={{ fontSize: 'var(--text-md)', color: 'var(--brand-700)' }}>
            {qty(r.suggested_qty)} <span style={{ fontSize: 'var(--text-xs)' }}>{toShortUom(r.uom_code)}</span>
          </span>
        ) : (
          <span className="cell-faint" style={{ fontSize: 'var(--text-xs)' }}>Configure Max/Qty</span>
        )
      ),
    },
    {
      key: 'status',
      header: 'Approval Stage',
      align: 'center',
      render: (r) => {
        if (r.status === 'CONVERTED') {
          // The indent it became, by its number. The link read generated_indent_id, a column the
          // API does not send, and opened /indents/undefined (E2E S5-11b).
          return (
            <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
              <StatusBadge status="CONVERTED" />
              {r.indent_id !== null ? (
                <Link to={`/indents/${r.indent_id}`} className="cell-code">{r.indent_no || `Indent ${r.indent_id}`}</Link>
              ) : (
                <span className="cell-muted" title="The indent it became has since been deleted">{r.indent_no || 'Indent deleted'}</span>
              )}
            </div>
          );
        }
        return <StatusBadge status={r.status} />;
      },
    },
    {
      key: 'approver',
      header: 'Decision Info',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          {r.approver_name ? (
            <div>
              <span className="cell-strong">{r.approver_name}</span>
              {r.approved_at && <div className="cell-muted">{formatDateTime(r.approved_at)}</div>}
            </div>
          ) : (
            <span className="cell-muted">Awaiting review</span>
          )}
          {r.rejection_reason && <div style={{ color: 'var(--danger-600)', marginTop: 2 }}>{r.rejection_reason}</div>}
        </div>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      locked: true,
      render: (r) => {
        // p7-del: Admin-only permanent delete of the suggestion (renders nothing for anyone else).
        const permanentDelete = (
          <PermanentDeleteButton type="auto-indent" id={r.id} docNo={`AUTO-${r.id}`}
                                 invalidate={[['auto-indents'], ['auto-indents-stats']]} size="sm" />
        );
        if (r.status === 'CONVERTED') {
          return (
            <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
              {r.indent_id !== null && (
                <Link to={`/indents/${r.indent_id}`} className="btn btn-ghost btn-sm">
                  <FileText size={13} aria-hidden /> View Indent
                </Link>
              )}
              {permanentDelete}
            </div>
          );
        }

        if (r.status === 'REJECTED') {
          return (
            <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
              <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>Closed</span>
              {permanentDelete}
            </div>
          );
        }

        if (r.status === 'NEEDS_CONFIG') {
          return (
            <div className="row" style={{ gap: 4, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <Link to={`/masters/items/${r.item_id}`} className="btn btn-secondary btn-sm">
                Configure Item
              </Link>
              {r.can_reject && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<XCircle size={13} />}
                  onClick={() => {
                    setRejectingItem(r);
                    setRejectionReason('');
                  }}
                >
                  Dismiss
                </Button>
              )}
              {permanentDelete}
            </div>
          );
        }

        return (
          <div className="row" style={{ gap: 4, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {/* Two open suggestions for one shortage (left by scans before the fix of E2E S5-13b):
                neither is approved further nor converted until one is rejected, and Reject is
                offered on both, also once approved (T2 review). */}
            {r.open_duplicate_id !== null && (
              <span className="cell-muted" style={{ fontSize: 'var(--text-xs)', flexBasis: '100%', textAlign: 'right' }}>
                No. {r.id}: no. {r.open_duplicate_id} ({statusMeta(r.open_duplicate_status).label.toLowerCase()}) is open for
                the same item. Reject one of the two.
              </span>
            )}
            {/* The server's own rules for this user and row: a store user approves a pending
                suggestion, not one the store already approved, which the server refused (E2E S5-09b). */}
            {r.can_approve && (
              <Button
                variant="success"
                size="sm"
                icon={<CheckCircle2 size={13} />}
                loading={approveMutation.isPending}
                onClick={() => approveMutation.mutate(r.id)}
              >
                Approve
              </Button>
            )}

            {r.can_reject && (
              <Button
                variant="danger"
                size="sm"
                icon={<XCircle size={13} />}
                onClick={() => {
                  setRejectingItem(r);
                  setRejectionReason('');
                }}
              >
                Reject
              </Button>
            )}

            {r.can_convert && (
              <Button
                variant="primary"
                size="sm"
                icon={<ArrowRight size={13} />}
                loading={convert.isPending}
                onClick={() => convert.submit({ id: r.id })}
              >
                Convert to Indent
              </Button>
            )}
            {permanentDelete}
          </div>
        );
      },
    },
  ];

  // 6. MLN Lots Columns
  const mlnColumns: Column<MlnLotRow>[] = [
    {
      key: 'mln_no',
      header: 'MLN / Lot No.',
      width: '140px',
      render: (r) => <span className="cell-code font-medium">{r.mln_no}</span>,
    },
    {
      key: 'grn_no',
      header: 'GRN No. & Date',
      width: '140px',
      render: (r) => (
        <div>
          <Link to={`/grn/${r.grn_id}`} className="cell-code">{r.grn_no}</Link>
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{formatDate(r.grn_date)}</div>
        </div>
      ),
    },
    {
      key: 'item_code',
      header: 'Item',
      render: (r) => (
        <div>
          <span className="cell-code font-medium">{r.item_code}</span>
          <div className="cell-strong">{r.item_description}</div>
          <div className="row" style={{ gap: 6, marginTop: 2, alignItems: 'center' }}>
            <Badge tone={CATEGORY_TONES[r.category] || 'neutral'} plain>{r.category || 'GENERAL'}</Badge>
            {r.supplier_name && <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>{r.supplier_name}</span>}
          </div>
        </div>
      ),
    },
    {
      key: 'batch_location',
      header: 'Batch & Location',
      render: (r) => (
        <div style={{ fontSize: 'var(--text-xs)' }}>
          {r.batch_no && <div>Batch: <span className="cell-code">{r.batch_no}</span></div>}
          {r.location && <div style={{ color: 'var(--text-muted)' }}>Loc: {r.location}</div>}
        </div>
      ),
    },
    {
      key: 'received_qty',
      header: 'Received',
      align: 'right',
      render: (r) => (
        <span className="num">{qty(r.received_qty)} {toShortUom(r.uom_code)}</span>
      ),
    },
    {
      key: 'issued_qty',
      header: 'Issued',
      align: 'right',
      render: (r) => (
        <span className="num cell-muted">{qty(r.issued_qty)} {toShortUom(r.uom_code)}</span>
      ),
    },
    {
      key: 'balance_qty',
      header: 'Balance',
      align: 'right',
      render: (r) => {
        const bal = Number(r.balance_qty || 0);
        return (
          <span className="num cell-strong" style={{ color: bal > 0 ? 'var(--brand-700)' : 'var(--text-faint)', fontSize: 'var(--text-sm)' }}>
            {qty(r.balance_qty)} {toShortUom(r.uom_code)}
          </span>
        );
      },
    },
    {
      key: 'status',
      header: 'Status',
      align: 'center',
      render: (r) => {
        const bal = Number(r.balance_qty || 0);
        if (bal <= 0) return <Badge tone="neutral">Exhausted</Badge>;
        return <Badge tone="success">In Stock</Badge>;
      },
    },
  ];

  /* ── Render ─────────────────────────────────────────────────────────────── */

  return (
    <div>
      <PageHeader
        title={PAGE_INFO[currentTab]?.title || 'Inventory Management'}
        subtitle={(dataAdmin ? undefined : PAGE_INFO[currentTab]?.businessSubtitle) || PAGE_INFO[currentTab]?.subtitle || 'Operational material management'}
        // A category workspace says it in its own header bar.
        meta={!dataAdmin && !CATEGORY_TABS.includes(currentTab) ? <StockAsOf /> : undefined}
        actions={
          <div className="row" style={{ gap: 'var(--sp-2)' }}>
            {currentTab === 'overview' && can('loss_destruction.view') && (
              <Button variant="secondary" size="sm" onClick={() => navigate('/inventory/loss-destruction')}>
                Loss & Destroy
              </Button>
            )}
            {currentTab === 'overview' && can('inventory.adjust') && dataAdmin && (
              <Button
                variant="primary"
                size="sm"
                icon={<RefreshCw size={14} className={syncAllMutation.isPending ? 'spin' : ''} />}
                loading={syncAllMutation.isPending}
                onClick={() => syncAllMutation.mutate()}
              >
                Sync All 5 Google Sheets
              </Button>
            )}

            {currentTab === 'stock' && can('inventory.export') && (
              <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={() => void exportStockCsv()}>
                Export Register CSV
              </Button>
            )}

            {currentTab === 'ledger' && can('inventory.export') && (
              <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={() => void exportLedgerCsv()}>
                Export Ledger CSV
              </Button>
            )}

            {currentTab === 'mln' && can('inventory.export') && (
              <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={() => void exportMlnXlsx()}>
                Export MLN Excel
              </Button>
            )}

            {currentTab === 'adjustments' && can('inventory.adjust') && (
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={14} />}
                onClick={() => {
                  setSelectedAdjItem(null);
                  setAdjItemSearch('');
                  setAdjActualCount('');
                  setIsAdjModalOpen(true);
                }}
              >
                Record Physical Count Adjustment
              </Button>
            )}

            {currentTab === 'auto-indent' && can('auto_indent.config') && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Zap size={14} />}
                  loading={reorderRunMutation.isPending}
                  onClick={() => reorderRunMutation.mutate()}
                  title="Run Priority-1 Reorder Level check & generate Indent Type-merged Auto Reorder Indents"
                >
                  Run Reorder Indent Check
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Zap size={14} />}
                  loading={generateMutation.isPending}
                  onClick={() => generateMutation.mutate()}
                >
                  Run Stock Scan
                </Button>
              </>
            )}
          </div>
        }
      />

      {/* ── 1. OVERVIEW & ANALYTICS TAB ────────────────────────────────────────── */}
      {currentTab === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
          {/* Top KPI Cards (All Clickable) */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 'var(--sp-3)',
            }}
          >
            <StatTile
              label="Total Stock Valuation"
              value={moneyCompact(overviewData?.kpis?.totalValuation ?? 0)}
              sub={`Exact: ${money(overviewData?.kpis?.totalValuation ?? 0)}`}
              tone="default"
              onClick={() => setTab('stock')}
            />
            <StatTile
              label="Total Active Items"
              value={count(overviewData?.kpis?.totalItems ?? 0)}
              sub={`${count(overviewData?.kpis?.totalStockQty ?? 0)} total units in view`}
              onClick={() => setTab('stock')}
            />
            <StatTile
              label="Critical / Zero Stock"
              value={count(overviewData?.kpis?.criticalStock ?? 0)}
              tone="danger"
              sub="Immediate replenishment required"
              onClick={() => {
                setStockStatusFilter('CRITICAL');
                setTab('stock');
              }}
            />
            <StatTile
              label="Below Reorder Level"
              value={count(overviewData?.kpis?.belowReorder ?? 0)}
              tone="warning"
              sub="Reorder threshold reached"
              onClick={() => {
                setStockStatusFilter('BELOW_REORDER');
                setTab('stock');
              }}
            />
            <StatTile
              label="Healthy Stock"
              value={count(overviewData?.kpis?.normalStock ?? 0)}
              tone="success"
              sub="Normal buffer maintained"
              onClick={() => {
                setStockStatusFilter('NORMAL');
                setTab('stock');
              }}
            />
            <StatTile
              label="Excess Stock Items"
              value={count(overviewData?.kpis?.excessStock ?? 0)}
              tone="info"
              sub="Above maximum inventory limit"
              onClick={() => {
                setStockStatusFilter('EXCESS');
                setTab('stock');
              }}
            />
          </div>

          {/* Operational Pipeline & Day Movements (Clickable Drilldown) */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: 'var(--sp-3)',
            }}
          >
            <Card
              className="card-clickable"
              onClick={() => setTab('requisition-queue')}
              style={{ cursor: 'pointer' }}
              title="Click to view Store Requisition Queue"
            >
              <CardBody>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Material to Issue (Store Queue)</div>
                <div className="num cell-strong" style={{ fontSize: 'var(--text-xl)', marginTop: 4, color: 'var(--brand-700)' }}>
                  {count(overviewData?.kpis?.pendingRequisitionsCount ?? 0)} Requisitions
                </div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                  {qty(overviewData?.kpis?.pendingRequisitionsQty ?? 0)} total units awaiting issue →
                </div>
              </CardBody>
            </Card>

            <Card
              className="card-clickable"
              onClick={() => navigate('/purchase-orders')}
              style={{ cursor: 'pointer' }}
              title="Click to view Purchase Orders pipeline"
            >
              <CardBody>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Pipeline POs (Awaiting GRN)</div>
                <div className="num cell-strong" style={{ fontSize: 'var(--text-xl)', marginTop: 4, color: 'var(--brand-600)' }}>
                  {count(overviewData?.kpis?.pendingPosCount ?? 0)} Purchase Orders
                </div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                  {qty(overviewData?.kpis?.pendingPosQty ?? 0)} units expected from suppliers →
                </div>
              </CardBody>
            </Card>

            <Card
              className="card-clickable"
              onClick={() => {
                setLedgerTxnType('GRN_INWARD');
                setTab('ledger');
              }}
              style={{ cursor: 'pointer' }}
              title="Click to view today's inward receipts in ledger"
            >
              <CardBody>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Today's Inward Receipts</div>
                <div className="num cell-strong" style={{ fontSize: 'var(--text-xl)', marginTop: 4, color: 'var(--success-600)' }}>
                  +{qty(overviewData?.kpis?.todayInwardQty ?? 0)}
                </div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                  Goods receipt receipts posted today →
                </div>
              </CardBody>
            </Card>

            <Card
              className="card-clickable"
              onClick={() => {
                setLedgerTxnType('REQUISITION_ISSUE');
                setTab('ledger');
              }}
              style={{ cursor: 'pointer' }}
              title="Click to view today's outward issues in ledger"
            >
              <CardBody>
                <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Today's Outward Issues</div>
                <div className="num cell-strong" style={{ fontSize: 'var(--text-xl)', marginTop: 4, color: 'var(--danger-600)' }}>
                  -{qty(overviewData?.kpis?.todayOutwardQty ?? 0)}
                </div>
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                  Material issued against requisitions / direct issues →
                </div>
              </CardBody>
            </Card>
          </div>

          {/* Distinct Units of Measurement Summary (Never Mix Unrelated Units) */}
          {overviewData?.unitsSummary && overviewData.unitsSummary.length > 0 && (
            <Card>
              <CardBody style={{ padding: 'var(--sp-2) var(--sp-4)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 'var(--sp-2)' }}>
                  <div style={{ fontSize: 'var(--text-xs)', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                    Physical Stock Distribution by Measurement Unit (UOM)
                  </div>
                  <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'center' }}>
                    {overviewData.unitsSummary.map((u) => (
                      <div
                        key={u.primary_uom}
                        style={{
                          fontSize: 'var(--text-xs)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          padding: '3px 8px',
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--surface-muted)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <Badge tone="neutral" plain>{toShortUom(u.primary_uom)}</Badge>
                        <strong className="num">{qty(u.total_qty)}</strong>
                        <span style={{ color: 'var(--text-faint)', fontSize: '10px' }}>({count(u.item_count)} items)</span>
                      </div>
                    ))}
                  </div>
                </div>
              </CardBody>
            </Card>
          )}

          {/* Category Breakdown Cards (Clickable Direct Access) */}
          <Card>
            <CardHeader
              title="Inventory Category Portfolios"
              subtitle={dataAdmin
                ? 'Click any category to open its full workspace with Google Sheet tabs, live stock, and transaction registers'
                : 'Click any category to open its full workspace with live stock and transaction registers'}
            />
            <CardBody>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                  gap: 'var(--sp-3)',
                }}
              >
                {(overviewData?.categoryBreakdown || []).map((cat) => (
                  <div
                    key={cat.category}
                    onClick={() => setTab(cat.category.toLowerCase())}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setTab(cat.category.toLowerCase());
                    }}
                    style={{
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-md)',
                      padding: 'var(--sp-3)',
                      backgroundColor: 'var(--surface-muted)',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.borderColor = 'var(--brand-500)';
                      e.currentTarget.style.transform = 'translateY(-2px)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.borderColor = 'var(--border-subtle)';
                      e.currentTarget.style.transform = 'none';
                    }}
                    title={`Click to open ${cat.category} workspace`}
                  >
                    <div>
                      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                        <Badge tone={CATEGORY_TONES[cat.category] || 'neutral'}>{cat.category}</Badge>
                        <span className="num cell-strong" style={{ fontSize: 'var(--text-xs)' }}>
                          {count(cat.item_count)} items
                        </span>
                      </div>
                      <div className="cell-strong" style={{ marginTop: 8, fontSize: 'var(--text-md)' }}>
                        {CATEGORY_NAMES[cat.category] || cat.category}
                      </div>
                      <div className="num" style={{ fontSize: 'var(--text-lg)', fontWeight: 700, color: 'var(--brand-800)', marginTop: 4 }}>
                        {money(cat.valuation)}
                      </div>
                      <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                        {cat.category === 'RM' || cat.category === 'FG' || cat.category === 'WIP' ? (
                          cat.weight_ton ? `${qty(cat.weight_ton)} Ton (${qty(cat.total_weight_kg || cat.stock_qty)} Kg)` : `${qty(cat.stock_qty)} Kg`
                        ) : (
                          `Stock: ${qty(cat.stock_qty)} units`
                        )}
                      </div>
                      <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                        {dataAdmin && cat.sheet_items_count !== undefined && (
                          <span style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                            ✓ {count(cat.sheet_items_count)} sheet
                          </span>
                        )}
                        {cat.critical_count > 0 && (
                          <span style={{ fontSize: '10px', color: 'var(--danger-700)', fontWeight: 600 }}>
                            ⚠ {count(cat.critical_count)} critical
                          </span>
                        )}
                        {dataAdmin && cat.quarantined_count !== undefined && cat.quarantined_count > 0 && (
                          <span style={{ fontSize: '10px', color: 'var(--warning-700)', fontWeight: 600 }}>
                            🛡 {count(cat.quarantined_count)} quarantined
                          </span>
                        )}
                      </div>
                    </div>
                    <div style={{ fontSize: 'var(--text-xs)', color: 'var(--brand-600)', marginTop: 10, fontWeight: 500 }}>
                      Open Workspace →
                    </div>
                  </div>
                ))}
              </div>
            </CardBody>
          </Card>

          {/* Recent 10 Movements Table */}
          <Card>
            <CardHeader
              title="Recent Stock Activity"
              subtitle="Live stream of recent inward receipts, outward store issues, and physical count reconciliations"
              actions={
                <Button variant="ghost" size="sm" onClick={() => setTab('ledger')}>
                  View Full Movement Ledger →
                </Button>
              }
            />
            <CardBody flush>
              <AdvancedFilters
                fields={LEDGER_FIELDS}
                values={ledgerAdv}
                onApply={(v) => { setLedgerAdv(v); setLedgerPage(1); }}
                summary={ledgerData?.meta?.summary ? (
                  <>
                    Filtered: <strong>{count(ledgerData.meta.summary.totalMovements ?? 0)}</strong> entries · inward{' '}
                    <strong>{qty(ledgerData.meta.summary.totalInward ?? 0)}</strong> · outward <strong>{qty(ledgerData.meta.summary.totalOutward ?? 0)}</strong>
                  </>
                ) : null}
              />
              <DataTable
                columns={ledgerColumns}
                rows={overviewData?.recentMovements || []}
                rowKey={(r) => r.id}
                loading={overviewLoading}
                emptyTitle="No recent movements recorded"
              />
            </CardBody>
          </Card>
        </div>
      )}

      {/* ── STOCK MOVEMENT & DECISION MANAGEMENT TAB ───────────────────────── */}
      {currentTab === 'movement-decision' && (
        <StockMovementDecisionView
          onSelectCategory={(cat) => setTab(cat.toLowerCase())}
        />
      )}

      {/* ── CATEGORY WORKSPACES (RM, FG, WIP, TRADING, GENERAL) ───────────── */}
      {CATEGORY_TABS.includes(currentTab) && (
        <CategoryWorkspaceView
          category={currentTab.toUpperCase() as InventoryCategoryKey}
          onOpenAdjustment={(item) => openAdjustment({
            id: item.id,
            code: item.code,
            description: item.description,
            category: item.category,
            uom: item.uom,
            sheetStock: item.sheetStock,
          })}
        />
      )}

      {/* ── 2. STOCK REGISTER TAB ──────────────────────────────────────────────── */}
      {currentTab === 'stock' && (
        <>
          {/* Category Switcher Pills */}
          <div className="row" style={{ gap: 'var(--sp-2)', marginBottom: 'var(--sp-3)', flexWrap: 'wrap' }}>
            {['ALL', 'GENERAL', 'RM', 'FG', 'TRADING', 'WIP'].map((catKey) => {
              const isActive = stockCategory === catKey;
              const catCounts = stockData?.meta?.summary?.categories;
              const countVal = catKey === 'ALL' ? stockData?.meta?.summary?.totalActive : catCounts?.[catKey as keyof typeof catCounts];
              return (
                <button
                  key={catKey}
                  type="button"
                  onClick={() => {
                    setStockCategory(catKey);
                    setStockPage(1);
                  }}
                  style={{
                    padding: '6px 14px',
                    borderRadius: 'var(--radius-pill)',
                    border: isActive ? '1px solid var(--brand-600)' : '1px solid var(--border-subtle)',
                    backgroundColor: isActive ? 'var(--brand-600)' : 'var(--surface)',
                    color: isActive ? '#fff' : 'var(--text)',
                    fontWeight: isActive ? 600 : 500,
                    fontSize: 'var(--text-xs)',
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                  }}
                >
                  <span>{CATEGORY_NAMES[catKey] || catKey}</span>
                  {countVal !== undefined && (
                    <span
                      style={{
                        fontSize: '10px',
                        padding: '1px 5px',
                        borderRadius: 10,
                        backgroundColor: isActive ? 'rgba(255,255,255,0.25)' : 'var(--surface-muted)',
                      }}
                    >
                      {count(countVal)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Stat Tiles (Clickable Filters) */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
              gap: 'var(--sp-3)',
              marginBottom: 'var(--sp-4)',
            }}
          >
            <StatTile
              label="Active Items in View"
              value={count(stockData?.meta?.summary?.totalActive ?? stockData?.meta?.total ?? 0)}
              onClick={() => {
                setStockStatusFilter('ALL');
                setStockSearch('');
                setStockPage(1);
              }}
            />
            <StatTile
              label="Total Valuation (View)"
              value={moneyCompact(stockData?.meta?.summary?.totalValuation ?? 0)}
              sub={`Exact: ${money(stockData?.meta?.summary?.totalValuation ?? 0)}`}
              tone="default"
              onClick={() => {
                setStockStatusFilter('NORMAL');
                setStockPage(1);
              }}
            />
            <StatTile
              label="Critical / Zero Stock"
              value={count(stockData?.meta?.summary?.criticalStock ?? 0)}
              tone="danger"
              onClick={() => {
                setStockStatusFilter('CRITICAL');
                setStockPage(1);
              }}
            />
            <StatTile
              label="Below Reorder Level"
              value={count(stockData?.meta?.summary?.belowReorder ?? 0)}
              tone="warning"
              onClick={() => {
                setStockStatusFilter('BELOW_REORDER');
                setStockPage(1);
              }}
            />
            <StatTile
              label="Excess Stock Items"
              value={count(stockData?.meta?.summary?.excessStock ?? 0)}
              tone="info"
              onClick={() => {
                setStockStatusFilter('EXCESS');
                setStockPage(1);
              }}
            />
          </div>

          <div style={{ marginBottom: 'var(--sp-4)' }}>
            <FilterBar
              filters={filters}
              setFilters={setFilters}
              clearFilters={clearFilters}
              activeCount={activeCount}
              show={['department', 'costCentre', 'hod', 'item', 'uom', 'mainGroup', 'itemType']}
              sort={{
                options: [
                  { value: 'stockStatus', label: 'Alert Status' },
                  { value: 'itemCode', label: 'Item Code' },
                  { value: 'itemDescription', label: 'Item Description' },
                  { value: 'liveStock', label: 'Physical Stock' },
                  { value: 'availableStock', label: 'Available Stock' },
                  { value: 'valuation', label: 'Valuation' },
                  { value: 'department', label: 'Department' },
                  { value: 'category', label: 'Category' },
                ],
                sortBy: stockSortBy ?? 'stockStatus',
                sortDir: stockSortDir,
                onChange: (sb, sd) => {
                  setStockSortBy(sb === 'stockStatus' && (sd ?? 'asc') === 'asc' ? undefined : sb);
                  setStockSortDir(sd ?? 'asc');
                  setStockPage(1);
                },
              }}
            />
          </div>

          <Card>
            <CardHeader
              title={`${CATEGORY_NAMES[stockCategory] || stockCategory} Stock Register`}
              subtitle="Physical count, available stock, reservation buffers, pipeline replenishment, and standard valuations"
              actions={
                <div className="row" style={{ gap: 'var(--sp-2)' }}>
                  <Select
                    value={stockStatusFilter}
                    onChange={(e) => {
                      setStockStatusFilter(e.target.value);
                      setStockPage(1);
                    }}
                    style={{ width: 175 }}
                  >
                    <option value="ALL">All Stock Levels</option>
                    <option value="CRITICAL">Critical / Zero Stock</option>
                    <option value="BELOW_REORDER">Below Reorder Level</option>
                    <option value="NORMAL">Healthy Stock</option>
                    <option value="EXCESS">Excess Stock</option>
                    {/* p3-invsync: on the live quantity itself */}
                    <option value="AVAILABLE">Available (&gt; 0)</option>
                    <option value="ZERO_STOCK">Zero stock (= 0)</option>
                    <option value="NEGATIVE_STOCK">Negative stock (&lt; 0)</option>
                  </Select>
                </div>
              }
            />
            <CardBody flush>
              <AdvancedFilters
                fields={STOCK_FIELDS}
                values={stockAdv}
                onApply={(v) => { setStockAdv(v); setStockPage(1); }}
              />
              <DataTable
                columns={stockColumns}
                rows={stockData?.data || []}
                rowKey={(r) => r.item_id}
                loading={stockLoading}
                search={stockSearch}
                onSearchChange={(s) => {
                  setStockSearch(s);
                  setStockPage(1);
                }}
                searchPlaceholder="Search item code, description, HSN…"
                sortBy={stockSortBy}
                sortDir={stockSortDir}
                onSortChange={(sb, sd) => {
                  setStockSortBy(sb);
                  setStockSortDir(sd ?? 'asc');
                  setStockPage(1);
                }}
                meta={stockData?.meta}
                onPageChange={setStockPage}
                onPageSizeChange={setStockPageSize}
                emptyTitle="No items match your criteria"
                emptyMessage="All items in this category match stock thresholds or no records correspond to search."
              />
            </CardBody>
          </Card>
        </>
      )}

      {/* ── 3. MOVEMENT LEDGER TAB ─────────────────────────────────────────────── */}
      {currentTab === 'ledger' && (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 'var(--sp-3)',
              marginBottom: 'var(--sp-4)',
            }}
          >
            <StatTile
              label="Total Movement Entries"
              value={count(ledgerData?.meta?.summary?.totalMovements ?? 0)}
              onClick={() => {
                setLedgerTxnType('');
                setLedgerCategory('ALL');
                setLedgerPage(1);
              }}
            />
            <StatTile
              label="Total Inward Quantity"
              value={qty(ledgerData?.meta?.summary?.totalInward ?? 0)}
              tone="success"
              sub="GRN receipts & positive stock audits"
              onClick={() => {
                setLedgerTxnType('GRN_INWARD');
                setLedgerPage(1);
              }}
            />
            <StatTile
              label="Total Outward Quantity"
              value={qty(ledgerData?.meta?.summary?.totalOutward ?? 0)}
              tone="warning"
              sub="Requisition issues & store issues"
              onClick={() => {
                setLedgerTxnType('REQUISITION_ISSUE');
                setLedgerPage(1);
              }}
            />
          </div>

          <div style={{ marginBottom: 'var(--sp-4)' }}>
            <FilterBar
              filters={filters}
              setFilters={setFilters}
              clearFilters={clearFilters}
              activeCount={activeCount}
              show={['dateRange', 'uom']}
              sort={{
                options: [
                  { value: 'txnDate', label: 'Transaction Date' },
                  { value: 'itemCode', label: 'Item Code' },
                  { value: 'txnType', label: 'Movement Type' },
                  { value: 'referenceNo', label: 'Reference No' },
                  { value: 'inwardQty', label: 'Inward Qty' },
                  { value: 'outwardQty', label: 'Outward Qty' },
                  { value: 'balanceQty', label: 'Balance Qty' },
                ],
                sortBy: ledgerSortBy ?? 'txnDate',
                sortDir: ledgerSortDir,
                onChange: (sb, sd) => {
                  setLedgerSortBy(sb === 'txnDate' && (sd ?? 'desc') === 'desc' ? undefined : sb);
                  setLedgerSortDir(sd ?? 'desc');
                  setLedgerPage(1);
                },
              }}
            />
          </div>

          <Card>
            <CardHeader
              title="Stock Movement Ledger"
              subtitle="Full chronological transaction history with reference documents and running balances"
              actions={
                <div className="row" style={{ gap: 'var(--sp-2)' }}>
                  <Select
                    value={ledgerCategory}
                    onChange={(e) => {
                      setLedgerCategory(e.target.value);
                      setLedgerPage(1);
                    }}
                    style={{ width: 160 }}
                  >
                    <option value="ALL">All Categories</option>
                    <option value="GENERAL">General Store</option>
                    <option value="RM">Raw Material</option>
                    <option value="FG">Finished Goods</option>
                    <option value="TRADING">Trading</option>
                    <option value="WIP">WIP</option>
                  </Select>

                  <Select
                    value={ledgerTxnType}
                    onChange={(e) => {
                      setLedgerTxnType(e.target.value);
                      setLedgerPage(1);
                    }}
                    style={{ width: 200 }}
                    aria-label="Movement type"
                  >
                    <option value="">All Movement Types</option>
                    {LEDGER_TXN_TYPES.map((t) => (
                      <option key={t} value={t}>{movementMeta(t).label}</option>
                    ))}
                  </Select>
                </div>
              }
            />
            <CardBody flush>
              <AdvancedFilters
                fields={LEDGER_FIELDS}
                values={ledgerAdv}
                onApply={(v) => { setLedgerAdv(v); setLedgerPage(1); }}
                summary={ledgerData?.meta?.summary ? (
                  <>
                    Filtered: <strong>{count(ledgerData.meta.summary.totalMovements ?? 0)}</strong> entries · inward{' '}
                    <strong>{qty(ledgerData.meta.summary.totalInward ?? 0)}</strong> · outward <strong>{qty(ledgerData.meta.summary.totalOutward ?? 0)}</strong>
                  </>
                ) : null}
              />
              <DataTable
                columns={ledgerColumns}
                rows={ledgerData?.data || []}
                rowKey={(r) => r.id}
                loading={ledgerLoading}
                search={ledgerSearch}
                onSearchChange={(s) => {
                  setLedgerSearch(s);
                  setLedgerPage(1);
                }}
                searchPlaceholder="Search item code, description, doc ref…"
                sortBy={ledgerSortBy}
                sortDir={ledgerSortDir}
                onSortChange={(sb, sd) => {
                  setLedgerSortBy(sb);
                  setLedgerSortDir(sd ?? 'desc');
                  setLedgerPage(1);
                }}
                meta={ledgerData?.meta}
                onPageChange={setLedgerPage}
                onPageSizeChange={setLedgerPageSize}
                emptyTitle="No stock movements found"
                emptyMessage="No stock movements match the selected filters or date period."
              />
            </CardBody>
          </Card>
        </>
      )}

      {/* ── 4. PHYSICAL STOCK ADJUSTMENTS TAB ─────────────────────────────────── */}
      {currentTab === 'adjustments' && (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 'var(--sp-3)',
              marginBottom: 'var(--sp-4)',
            }}
          >
            <StatTile label="Total Adjustments Posted" value={count(adjData?.meta?.total ?? 0)} />
            <StatTile
              label="Physical Count Cycle"
              value="Periodic Audit"
              tone="default"
              sub="Audited stock reconciliation"
            />
          </div>

          <div style={{ marginBottom: 'var(--sp-4)' }}>
            <FilterBar
              filters={filters}
              setFilters={setFilters}
              clearFilters={clearFilters}
              activeCount={activeCount}
              show={['dateRange', 'uom']}
              sort={{
                options: [
                  { value: 'txnDate', label: 'Transaction Date' },
                  { value: 'itemCode', label: 'Item Code' },
                  { value: 'txnType', label: 'Movement Type' },
                  { value: 'referenceNo', label: 'Reference No' },
                  { value: 'inwardQty', label: 'Inward Qty' },
                  { value: 'outwardQty', label: 'Outward Qty' },
                  { value: 'balanceQty', label: 'Balance Qty' },
                ],
                sortBy: ledgerSortBy ?? 'txnDate',
                sortDir: ledgerSortDir,
                onChange: (sb, sd) => {
                  setLedgerSortBy(sb === 'txnDate' && (sd ?? 'desc') === 'desc' ? undefined : sb);
                  setLedgerSortDir(sd ?? 'desc');
                  setLedgerPage(1);
                },
              }}
            />
          </div>

          <Card>
            <CardHeader
              title="Physical Stock Count Adjustments"
              subtitle="Audit trail of physical cycle counts, variance deltas, and book stock updates"
              actions={
                can('inventory.adjust') && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<Plus size={14} />}
                    onClick={() => {
                      setSelectedAdjItem(null);
                      setAdjItemSearch('');
                      setAdjActualCount('');
                      setIsAdjModalOpen(true);
                    }}
                  >
                    New Stock Adjustment
                  </Button>
                )
              }
            />
            <CardBody flush>
              <AdvancedFilters
                fields={ADJUSTMENT_FIELDS}
                values={adjAdv}
                onApply={(v) => { setAdjAdv(v); setAdjPage(1); }}
              />
              <DataTable
                columns={adjColumns}
                rows={adjData?.data || []}
                rowKey={(r) => r.id}
                loading={adjLoading}
                search={adjSearch}
                onSearchChange={(s) => {
                  setAdjSearch(s);
                  setAdjPage(1);
                }}
                searchPlaceholder="Search adjustment number, item code, reason…"
                meta={adjData?.meta}
                onPageChange={setAdjPage}
                onPageSizeChange={setAdjPageSize}
                emptyTitle="No stock adjustments found"
                emptyMessage="No physical stock audit adjustments have been posted yet."
              />
            </CardBody>
          </Card>
        </>
      )}

      {/* ── MLN / LOT REGISTER TAB ────────────────────────────────────────────── */}
      {currentTab === 'mln' && (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 'var(--sp-3)',
              marginBottom: 'var(--sp-4)',
            }}
          >
            <StatTile
              label="Total Material Lots"
              value={count(mlnData?.meta?.summary?.totalMlns ?? mlnData?.meta?.total ?? 0)}
              onClick={() => {
                setMlnCategory('ALL');
                setMlnPage(1);
              }}
            />
            <StatTile
              label="Total Received Qty"
              value={qty(mlnData?.meta?.summary?.totalReceivedQty ?? 0)}
              tone="info"
              sub="Total inward quantity on lots"
            />
            <StatTile
              label="Total Issued Qty"
              value={qty(mlnData?.meta?.summary?.totalIssuedQty ?? 0)}
              tone="warning"
              sub="Total issued against lots"
            />
            <StatTile
              label="Total Balance Qty"
              value={qty(mlnData?.meta?.summary?.totalBalanceQty ?? 0)}
              tone="success"
              sub="Remaining lot stock on floor"
            />
          </div>

          <Card>
            <CardHeader
              title="Material Lot Number (MLN) Register"
              subtitle="Track lot numbers, GRN inward references, batch identifiers, store locations, and real-time lot balances"
              actions={
                <div className="row" style={{ gap: 'var(--sp-2)' }}>
                  <Select
                    value={mlnCategory}
                    onChange={(e) => {
                      setMlnCategory(e.target.value);
                      setMlnPage(1);
                    }}
                    style={{ width: 160 }}
                  >
                    <option value="ALL">All Categories</option>
                    <option value="GENERAL">General Store</option>
                    <option value="RM">Raw Material</option>
                    <option value="FG">Finished Goods</option>
                    <option value="TRADING">Trading</option>
                    <option value="WIP">WIP</option>
                  </Select>
                </div>
              }
            />
            <CardBody flush>
              <AdvancedFilters
                fields={MLN_FIELDS}
                values={mlnAdv}
                onApply={(v) => { setMlnAdv(v); setMlnPage(1); }}
                summary={mlnData?.meta?.summary ? (
                  <>
                    Filtered: <strong>{count(mlnData.meta.summary.totalMlns ?? 0)}</strong> lots · balance{' '}
                    <strong>{qty(mlnData.meta.summary.totalBalanceQty ?? 0)}</strong>
                  </>
                ) : null}
              />
              <DataTable
                columns={mlnColumns}
                rows={mlnData?.data || []}
                rowKey={(r) => r.id}
                loading={mlnLoading}
                search={mlnSearch}
                onSearchChange={(s) => {
                  setMlnSearch(s);
                  setMlnPage(1);
                }}
                searchPlaceholder="Search MLN no, item code, GRN no…"
                sortBy={mlnSortBy}
                sortDir={mlnSortDir}
                onSortChange={(sb, sd) => {
                  setMlnSortBy(sb);
                  setMlnSortDir(sd ?? 'desc');
                  setMlnPage(1);
                }}
                meta={mlnData?.meta}
                onPageChange={setMlnPage}
                onPageSizeChange={setMlnPageSize}
                emptyTitle="No MLN lots found"
                emptyMessage="No material lot numbers match the selected criteria or filters."
              />
            </CardBody>
          </Card>
        </>
      )}

      {/* ── 5. STORE REQUISITION QUEUE TAB ───────────────────────────────────── */}
      {currentTab === 'requisition-queue' && (() => {
        const totalReq = reqQueueData?.length ?? 0;
        const readyReq = (reqQueueData || []).filter((r) => Number(r.available_stock_qty || 0) >= Number(r.balance_to_issue || 0)).length;
        const shortageReq = (reqQueueData || []).filter((r) => Number(r.available_stock_qty || 0) < Number(r.balance_to_issue || 0)).length;

        const filteredQueue = (reqQueueData || []).filter((r) => {
          const matchSearch =
            !reqQueueSearch ||
            r.requisition_no.toLowerCase().includes(reqQueueSearch.toLowerCase()) ||
            r.item_code.toLowerCase().includes(reqQueueSearch.toLowerCase()) ||
            r.item_description.toLowerCase().includes(reqQueueSearch.toLowerCase()) ||
            r.requester_name.toLowerCase().includes(reqQueueSearch.toLowerCase());

          if (!matchSearch) return false;

          const isReady = Number(r.available_stock_qty || 0) >= Number(r.balance_to_issue || 0);
          if (reqStockFilter === 'READY') return isReady;
          if (reqStockFilter === 'SHORTAGE') return !isReady;
          return true;
        });

        return (
          <>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: 'var(--sp-3)',
                marginBottom: 'var(--sp-4)',
              }}
            >
              <StatTile
                label="Requisition Lines in Queue"
                value={count(totalReq)}
                sub="Approved lines awaiting store issue"
                tone="default"
                onClick={() => setReqStockFilter('ALL')}
              />
              <StatTile
                label="Ready to Issue (Full Stock)"
                value={count(readyReq)}
                tone="success"
                sub="Available in physical store"
                onClick={() => setReqStockFilter('READY')}
              />
              <StatTile
                label="Stock Shortage / Blocked"
                value={count(shortageReq)}
                tone="danger"
                sub="Requires replenishment"
                onClick={() => setReqStockFilter('SHORTAGE')}
              />
            </div>

            <Card>
              <CardHeader
                title="Store Requisition Issue Queue"
                subtitle="Material requisitions approved by Department HODs ready for store issue with live stock check"
                actions={
                  <div className="row" style={{ gap: 'var(--sp-2)' }}>
                    <Select
                      value={reqStockFilter}
                      onChange={(e) => setReqStockFilter(e.target.value as any)}
                      style={{ width: 175 }}
                    >
                      <option value="ALL">All Items in Queue</option>
                      <option value="READY">Ready to Issue (Full Stock)</option>
                      <option value="SHORTAGE">Stock Shortage Only</option>
                    </Select>
                    <Link to="/inventory/direct-issue">
                      <Button variant="secondary" size="sm" icon={<PackageMinus size={14} />}>
                        Direct Issue from Store →
                      </Button>
                    </Link>
                  </div>
                }
              />
              <CardBody flush>
                <AdvancedFilters
                  fields={REQ_QUEUE_FIELDS}
                  values={reqQueueAdv}
                  onApply={setReqQueueAdv}
                  summary={<>Filtered: <strong>{count(filteredQueue.length)}</strong> lines · pending <strong>{qty(filteredQueue.reduce((a, r) => a + Number(r.balance_to_issue || 0), 0))}</strong></>}
                />
                <DataTable
                  columns={reqQueueColumns}
                  rows={filteredQueue}
                  rowKey={(r) => r.requisition_line_id}
                  loading={reqQueueLoading}
                  search={reqQueueSearch}
                  onSearchChange={setReqQueueSearch}
                  searchPlaceholder="Search requisition no, item, requester…"
                  emptyTitle="No pending requisitions in queue"
                  emptyMessage="All approved store requisitions have been fully issued or none match current filters."
                />
              </CardBody>
            </Card>
          </>
        );
      })()}

      {/* ── 6. AUTO INDENT REPLENISHMENT TAB ──────────────────────────────────── */}
      {currentTab === 'auto-indent' && (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
              gap: 'var(--sp-3)',
              marginBottom: 'var(--sp-4)',
            }}
          >
            <StatTile
              label="Merged Auto Indents"
              value={count(autoIndentStats?.autoReorderIndents ?? reorderIndentsData?.data?.length ?? 0)}
              sub={`${count(autoIndentStats?.autoReorderLines ?? 0)} item line(s)`}
              tone="info"
              onClick={() => navigate('/indents?indentSource=AUTO_REORDER')}
            />
            <StatTile
              label="Needs Config (ROL ≤ Stock)"
              value={count(autoIndentStats?.needsConfig ?? 0)}
              sub="Missing Max Stock / Type"
              tone={(autoIndentStats?.needsConfig ?? 0) > 0 ? 'warning' : 'default'}
              onClick={() => setIndentStatusFilter('NEEDS_CONFIG')}
            />
            <StatTile
              label="Pending Review"
              value={count(autoIndentStats?.pending ?? 0)}
              tone="warning"
              onClick={() => setIndentStatusFilter('PENDING_APPROVAL')}
            />
            <StatTile
              label="Ready for Purchase"
              value={count(autoIndentStats?.approved ?? 0)}
              tone="success"
              onClick={() => setIndentStatusFilter('APPROVED')}
            />
            <StatTile
              label="Converted to Indent"
              value={count(autoIndentStats?.converted ?? 0)}
              tone="default"
              onClick={() => setIndentStatusFilter('CONVERTED')}
            />
            <StatTile
              label="Total Queue Flags"
              value={count(autoIndentStats?.total ?? 0)}
              onClick={() => setIndentStatusFilter('')}
            />
          </div>

          {/* Section A: Indent-Type Merged Auto Reorder Indents */}
          <Card style={{ marginBottom: 'var(--sp-4)' }}>
            <CardHeader
              title="Auto Reorder Indents (Merged by Indent Type)"
              subtitle="Automatically raised Indents when Available Stock <= Reorder Level — grouped into one Indent per Indent Type (never auto-approved or converted to PO)"
              actions={
                <Link to="/indents?indentSource=AUTO_REORDER" className="btn btn-secondary btn-sm">
                  Open in Indent Register →
                </Link>
              }
            />
            <CardBody flush>
              {reorderIndentsLoading ? (
                <div style={{ padding: 'var(--sp-5)', textAlign: 'center', color: 'var(--text-muted)' }}>Loading auto reorder indents…</div>
              ) : (reorderIndentsData?.data ?? []).length === 0 ? (
                <div style={{ padding: 'var(--sp-5)', color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                  No Auto Reorder Indents generated yet. Any item with Available Stock &le; Reorder Level and a configured Max Stock / Reorder Qty appears here; items missing Max Stock / Indent Type appear in the Reorder Exceptions queue below.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', padding: 'var(--sp-3)' }}>
                  {(reorderIndentsData?.data ?? []).map((ri) => {
                    const isOpen = expandedReorderIds[ri.id] ?? ((reorderIndentsData?.data ?? []).length <= 5);
                    return (
                      <div key={ri.id} style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', overflow: 'hidden' }}>
                        <div
                          className="row"
                          style={{
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            padding: '10px 14px',
                            background: 'var(--surface-subtle, var(--bg-subtle))',
                            gap: 10,
                            flexWrap: 'wrap',
                            cursor: 'pointer',
                          }}
                          onClick={() => setExpandedReorderIds((p) => ({ ...p, [ri.id]: !isOpen }))}
                        >
                          <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                            <Link to={`/indents/${ri.id}`} className="cell-code cell-strong" onClick={(e) => e.stopPropagation()}>
                              {ri.indent_no}
                            </Link>
                            <Badge tone="info">AUTO REORDER INDENT</Badge>
                            {ri.indent_type_name && <Badge tone="neutral" plain>{ri.indent_type_name}</Badge>}
                            <StatusBadge status={ri.status} />
                            {ri.auto_trigger_event && (
                              <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)' }}>
                                Trigger: {ri.auto_trigger_event}
                              </span>
                            )}
                          </div>
                          <div className="row" style={{ gap: 12, alignItems: 'center', fontSize: 'var(--text-xs)' }}>
                            <span>Date: <strong>{formatDate(ri.indent_date)}</strong> {ri.indent_time}</span>
                            <span>Lines: <strong>{count(ri.line_count)}</strong></span>
                            <span>Suggested Qty: <strong>{qty(ri.total_indent_qty)}</strong></span>
                            <span>Ordered: <strong>{qty(ri.total_ordered_qty)}</strong></span>
                            <span>Pending PO: <strong>{qty(ri.total_pending_qty)}</strong></span>
                            <Link to={`/indents/${ri.id}`} className="btn btn-secondary btn-xs" onClick={(e) => e.stopPropagation()}>
                              View / Approve →
                            </Link>
                          </div>
                        </div>

                        {isOpen && ri.lines.length > 0 && (
                          <div className="table-wrap">
                            <table className="table table-compact">
                              <thead>
                                <tr>
                                  <th>#</th>
                                  <th>Item Code & Name</th>
                                  <th className="center">Imported</th>
                                  <th className="right">Avail @ Trigger</th>
                                  <th className="right">Reorder Level</th>
                                  <th className="right">Max Stock</th>
                                  <th className="right">Pipeline @ Trigger</th>
                                  <th className="right">Live Stock Now</th>
                                  <th className="right">Suggested Qty</th>
                                  <th className="right">Ordered</th>
                                  <th className="right">Pending</th>
                                  <th>Generated At</th>
                                </tr>
                              </thead>
                              <tbody>
                                {ri.lines.map((ln) => (
                                  <tr key={ln.indent_line_id}>
                                    <td className="num cell-faint">{ln.line_no}</td>
                                    <td>
                                      <Link to={`/masters/items/${ln.item_id}`} className="cell-code font-medium">{ln.item_code}</Link>
                                      <div className="cell-wrap" style={{ fontSize: 'var(--text-xs)', maxWidth: 260 }}>{ln.item_name}</div>
                                    </td>
                                    <td className="center">
                                      {ln.imported_status === 'VERIFICATION_REQUIRED'
                                        ? <Badge tone="warning" plain>Verify</Badge>
                                        : ln.is_imported ? <Badge tone="info" plain>YES</Badge> : <span className="cell-faint">NO</span>}
                                    </td>
                                    <td className="right num">{ln.trigger_available_stock != null ? qty(ln.trigger_available_stock) : '—'}</td>
                                    <td className="right num">{ln.trigger_reorder_level != null ? qty(ln.trigger_reorder_level) : (ln.reorder_level != null ? qty(ln.reorder_level) : '—')}</td>
                                    <td className="right num">{ln.trigger_max_stock != null ? qty(ln.trigger_max_stock) : (ln.max_stock != null ? qty(ln.max_stock) : '—')}</td>
                                    <td className="right num">{ln.trigger_pipeline_qty != null ? qty(ln.trigger_pipeline_qty) : '0'}</td>
                                    <td className="right num cell-strong">{qty(ln.current_live_stock)} {ln.uom_code}</td>
                                    <td className="right num cell-strong" style={{ color: 'var(--brand-700)' }}>{qty(ln.indent_qty)} {ln.uom_code}</td>
                                    <td className="right num">{qty(ln.ordered_qty)}</td>
                                    <td className="right num" style={{ color: Number(ln.pending_qty) > 0 ? 'var(--warning-600)' : 'var(--text-faint)' }}>{qty(ln.pending_qty)}</td>
                                    <td className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
                                      {ln.auto_generated_at ? formatDateTime(ln.auto_generated_at) : formatDateTime(ri.created_at)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </CardBody>
          </Card>

          <div style={{ marginBottom: 'var(--sp-4)' }}>
            <FilterBar
              filters={filters}
              setFilters={setFilters}
              clearFilters={clearFilters}
              activeCount={activeCount}
              show={['dateRange', 'user', 'hod', 'department', 'costCentre', 'item']}
            />
          </div>

          <Card>
            <CardHeader
              title="Reorder Exceptions & Auto Indent Queue"
              subtitle="Items flagged for missing Max Stock / Indent Type configuration, plus legacy replenishment suggestions awaiting review"
              actions={
                <Select
                  value={indentStatusFilter}
                  onChange={(e) => {
                    setIndentStatusFilter(e.target.value);
                    setIndentPage(1);
                  }}
                  style={{ width: 200 }}
                >
                  <option value="">All Statuses</option>
                  <option value="NEEDS_CONFIG">Needs Configuration (ROL Flag)</option>
                  <option value="PENDING_APPROVAL">{statusMeta('PENDING_APPROVAL').label}</option>
                  <option value="STORE_APPROVED">Store Approved</option>
                  <option value="PURCHASE_APPROVED,APPROVED">Purchase Approved</option>
                  <option value="CONVERTED">Converted to Indent</option>
                  <option value="REJECTED">Rejected / Dismissed</option>
                </Select>
              }
            />
            <CardBody flush>
              <DataTable
                columns={indentColumns}
                rows={autoIndentData?.data || []}
                rowKey={(r) => r.id}
                loading={autoIndentLoading}
                search={indentSearch}
                onSearchChange={(s) => {
                  setIndentSearch(s);
                  setIndentPage(1);
                }}
                searchPlaceholder="Search suggested item code, name, department…"
                meta={autoIndentData?.meta}
                onPageChange={setIndentPage}
                onPageSizeChange={setIndentPageSize}
                emptyTitle="No auto indent suggestions in queue"
                emptyMessage="Click 'Run Stock Scan' to evaluate live inventory and generate indents for low items."
              />
            </CardBody>
          </Card>
        </>
      )}

      {/* ── MODAL: PHYSICAL STOCK ADJUSTMENT ───────────────────────────────────── */}
      {isAdjModalOpen && (
        <Modal
          open={isAdjModalOpen}
          onClose={() => setIsAdjModalOpen(false)}
          title="Physical Stock Count Adjustment"
          subtitle="Audit and reconcile physical store stock with book ledger balance"
          footer={
            <div className="row" style={{ gap: 'var(--sp-2)', justifyContent: 'flex-end', width: '100%' }}>
              <Button variant="ghost" onClick={() => setIsAdjModalOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={!selectedAdjItem || adjBookStock === null || adjActualCount === '' || isNaN(Number(adjActualCount)) || expectedResultStock < -0.0001 || !adjReason.trim()}
                loading={adjustment.isPending}
                onClick={() => {
                  if (!selectedAdjItem || adjBookStock === null) return;
                  adjustment.submit({
                    itemId: selectedAdjItem.id,
                    actualStockQty: Number(expectedResultStock),
                    adjustmentQty: adjMode === 'DELTA' ? Number(adjActualCount) : undefined,
                    mode: adjMode,
                    // The figure shown: the server refuses the count if the stock is no longer it.
                    expectedSystemQty: adjBookStock,
                    reason: adjReason,
                    findings: adjFindings,
                    remarks: adjRemarks,
                  });
                }}
              >
                Post Adjustment
              </Button>
            </div>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            {!selectedAdjItem ? (
              <div>
                <Field label="Search & Select Item for Audit">
                  <Input
                    placeholder="Type at least 2 characters of item code or description…"
                    value={adjItemSearch}
                    onChange={(e) => setAdjItemSearch(e.target.value)}
                    autoFocus
                  />
                </Field>

                {adjItemCandidates?.data && adjItemCandidates.data.length > 0 && (
                  <div
                    style={{
                      maxHeight: 200,
                      overflowY: 'auto',
                      border: '1px solid var(--border-subtle)',
                      borderRadius: 'var(--radius-md)',
                      marginTop: 6,
                    }}
                  >
                    {adjItemCandidates.data.map((item) => (
                      <div
                        key={item.item_id}
                        onClick={() => chooseAdjItem({
                          id: item.item_id,
                          code: item.item_code,
                          description: item.item_description,
                          category: item.category,
                          uom: item.uom_code,
                        })}
                        style={{
                          padding: '8px 12px',
                          cursor: 'pointer',
                          borderBottom: '1px solid var(--border-subtle)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                        }}
                        className="hover:bg-muted"
                      >
                        <div>
                          <span className="cell-code">{item.item_code}</span>
                          <span style={{ marginLeft: 8, fontWeight: 500 }}>{item.item_description}</span>
                        </div>
                        <div className="num" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                          {qty(item.live_stock_qty)} {toShortUom(item.uom_code)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div
                style={{
                  backgroundColor: 'var(--surface-muted)',
                  padding: 'var(--sp-3)',
                  borderRadius: 'var(--radius-md)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <div>
                    <span className="cell-code font-medium">{selectedAdjItem.code}</span>
                    <span style={{ marginLeft: 8 }}>
                      <Badge tone={CATEGORY_TONES[selectedAdjItem.category] || 'neutral'} plain>
                        {selectedAdjItem.category}
                      </Badge>
                    </span>
                  </div>
                  <Button variant="ghost" size="sm" onClick={() => setSelectedAdjItem(null)}>
                    Change Item
                  </Button>
                </div>
                <div className="cell-strong" style={{ marginTop: 4 }}>
                  {selectedAdjItem.description}
                </div>
                <div className="row" style={{ gap: 16, marginTop: 8, fontSize: 'var(--text-sm)', flexWrap: 'wrap' }}>
                  {adjBookStock !== null ? (
                    <div>
                      <span style={{ color: 'var(--text-muted)' }}>Current Book Stock: </span>
                      <span className="num cell-strong">
                        {qty(adjBookStock)} {toShortUom(selectedAdjItem.uom)}
                      </span>
                    </div>
                  ) : !adjBookQuery.isError && (
                    <div style={{ color: 'var(--text-muted)' }}>Loading the book stock…</div>
                  )}
                  {selectedAdjItem.sheetStock !== undefined && (
                    <div title="The category workspace's own figure. The count is posted against the book stock, not this figure.">
                      <span style={{ color: 'var(--text-muted)' }}>{selectedAdjItem.category} {dataAdmin ? 'sheet' : 'store register'} figure: </span>
                      <span className="num">{qty(selectedAdjItem.sheetStock)} {toShortUom(selectedAdjItem.uom)}</span>
                    </div>
                  )}
                </div>
                {adjBookQuery.data?.is_active === false && (
                  <div className="cell-muted" style={{ marginTop: 6, fontSize: 'var(--text-xs)' }}>
                    Inactive in the item master: the stock register does not list it, but its stock can still be counted.
                  </div>
                )}
                {adjBookQuery.isError && (
                  <div style={{ marginTop: 8 }}>
                    <Banner tone="danger">
                      {adjBookQuery.error instanceof ApiError && adjBookQuery.error.status === 404
                        ? `${selectedAdjItem.code} is not in the item master, so its stock cannot be counted.`
                        : 'The book stock could not be loaded. Close the count and try again.'}
                    </Banner>
                  </div>
                )}
              </div>
            )}

            {selectedAdjItem && adjRefused && (
              <Banner tone="warning">
                Nothing was posted: the book stock moved from {qty(adjRefused.shown)} to {qty(adjRefused.bookStock)} while
                this count was open (a receipt or issue was posted meanwhile).{' '}
                {adjCountTyped
                  ? 'The variance below is against the new figure: check the count before posting it again.'
                  : 'The count now starts from the new book stock: enter the quantity actually counted.'}
              </Banner>
            )}

            {selectedAdjItem && (
              <>
                <div style={{ marginBottom: 'var(--sp-3)' }}>
                  <label style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--text-muted)', display: 'block', marginBottom: 6 }}>
                    COUNT MODE
                  </label>
                  <div className="row" style={{ gap: 8 }}>
                    <Button
                      type="button"
                      variant={adjMode === 'TARGET' ? 'primary' : 'secondary'}
                      size="sm"
                      onClick={() => setAdjMode('TARGET')}
                    >
                      Target Physical Count
                    </Button>
                    <Button
                      type="button"
                      variant={adjMode === 'DELTA' ? 'primary' : 'secondary'}
                      size="sm"
                      onClick={() => setAdjMode('DELTA')}
                    >
                      Adjustment Quantity (Delta)
                    </Button>
                  </div>
                </div>

                <Field
                  label={
                    adjMode === 'TARGET'
                      ? 'Physical Count (Target Actual Stock)'
                      : 'Adjustment Quantity (Offset Delta)'
                  }
                  hint={
                    adjMode === 'TARGET'
                      ? 'Enter the actual physical stock counted in store. If current stock is negative (e.g. -0.05), entering -0.05 will clear the negative balance to 0.00.'
                      : 'Enter delta to offset (e.g. Live Stock = -0.05, entering Adjustment = -0.05 will result in Expected Stock = 0.00).'
                  }
                >
                  <Input
                    type="number"
                    step="0.0001"
                    placeholder={
                      adjMode === 'TARGET'
                        ? 'Enter verified physical count…'
                        : 'Enter adjustment delta qty…'
                    }
                    value={adjActualCount}
                    onChange={(e) => {
                      setAdjActualCount(e.target.value);
                      setAdjCountTyped(true);
                    }}
                  />
                </Field>

                {adjActualCount !== '' && adjBookStock !== null && (
                  <div
                    style={{
                      padding: '10px 14px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: expectedResultStock >= 0 ? 'var(--surface-muted)' : 'var(--danger-50)',
                      border: `1px solid ${expectedResultStock >= 0 ? 'var(--border-subtle)' : 'var(--danger-200)'}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: 'var(--text-xs)', fontWeight: 500, color: 'var(--text-muted)' }}>
                        Adjustment Variance (Delta):
                      </span>
                      <span
                        className="num"
                        style={{
                          fontWeight: 700,
                          fontSize: 'var(--text-sm)',
                          color: computedDelta > 0 ? 'var(--success-700)' : computedDelta < 0 ? 'var(--danger-700)' : 'inherit',
                        }}
                      >
                        {computedDelta > 0 ? `+${qty(computedDelta)} (Surplus)` : computedDelta < 0 ? `${qty(computedDelta)} (Shortfall)` : '0.00 (No change)'}
                      </span>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-subtle)', paddingTop: 6 }}>
                      <span style={{ fontSize: 'var(--text-xs)', fontWeight: 600 }}>
                        Expected Result (New Stock):
                      </span>
                      <span
                        className="num"
                        style={{
                          fontWeight: 700,
                          fontSize: 'var(--text-md)',
                          color: expectedResultStock >= 0 ? 'var(--primary-700, #0284c7)' : 'var(--danger-700)',
                        }}
                      >
                        {qty(expectedResultStock)} {toShortUom(selectedAdjItem.uom)}
                      </span>
                    </div>
                  </div>
                )}

                <Field label="Adjustment Reason (optional)">
                  <Select value={adjReason} onChange={(e) => setAdjReason(e.target.value)}>
                    <option value="">— No reason specified —</option>
                    <option value="Cycle Count Reconciliation">Cycle Count Reconciliation</option>
                    <option value="Damaged in Store / Scrapped">Damaged in Store / Scrapped</option>
                    <option value="Found Unrecorded Physical Stock">Found Unrecorded Physical Stock</option>
                    <option value="Conversion / Packing Discrepancy">Conversion / Packing Discrepancy</option>
                    <option value="Store Receipt Correction">Store Receipt Correction</option>
                    <option value="Annual Physical Audit">Annual Physical Audit</option>
                  </Select>
                </Field>

                <Field label="Audit Findings / Investigation Notes">
                  <Input
                    placeholder="e.g. Found 2 damaged boxes in aisle 4 during weekly count"
                    value={adjFindings}
                    onChange={(e) => setAdjFindings(e.target.value)}
                  />
                </Field>

                <Field label="Approver Remarks">
                  <Textarea
                    placeholder="Verification remarks or authority note…"
                    value={adjRemarks}
                    onChange={(e) => setAdjRemarks(e.target.value)}
                    rows={2}
                  />
                </Field>
              </>
            )}
          </div>
        </Modal>
      )}

      {/* ── MODAL: REVERSE A STOCK ADJUSTMENT ─────────────────────────────────── */}
      {reversingAdj && (
        <Modal
          open={Boolean(reversingAdj)}
          onClose={() => setReversingAdj(null)}
          title={`Reverse adjustment ${reversingAdj.adjustment_no}`}
          subtitle={`${reversingAdj.item_code}: the variance of ${qty(reversingAdj.adjustment_qty)} is undone with a reversal entry. The adjustment stays on record, marked reversed.`}
          footer={
            <div className="row" style={{ gap: 'var(--sp-2)', justifyContent: 'flex-end', width: '100%' }}>
              <Button variant="ghost" onClick={() => setReversingAdj(null)}>
                Keep it
              </Button>
              <Button
                variant="danger"
                loading={reverseAdj.isPending}
                onClick={() => reverseAdj.submit({ id: reversingAdj.id, reason: reverseReason.trim() })}
              >
                Reverse adjustment
              </Button>
            </div>
          }
        >
          <Field label="Reason for reversal (optional)" hint="Optional — saved in audit log when entered.">
            <Textarea
              placeholder="Optional — e.g. Count was entered against the wrong item"
              value={reverseReason}
              onChange={(e) => setReverseReason(e.target.value)}
              rows={3}
              autoFocus
            />
          </Field>
        </Modal>
      )}

      {/* ── MODAL: AUTO INDENT REJECT ─────────────────────────────────────────── */}
      {rejectingItem && (
        <Modal
          open={Boolean(rejectingItem)}
          onClose={() => setRejectingItem(null)}
          title="Reject Auto Indent Suggestion"
          subtitle={`Rejecting suggested replenishment of ${qty(rejectingItem.suggested_qty)} ${toShortUom(rejectingItem.uom_code)} for ${rejectingItem.item_code}`}
          footer={
            <div className="row" style={{ gap: 'var(--sp-2)', justifyContent: 'flex-end', width: '100%' }}>
              <Button variant="ghost" onClick={() => setRejectingItem(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                loading={rejectMutation.isPending}
                onClick={() => rejectMutation.mutate({ id: rejectingItem.id, reason: rejectionReason })}
              >
                Confirm Rejection
              </Button>
            </div>
          }
        >
          <Field label="Rejection Reason (optional)">
            <Textarea
              placeholder="Optional — why this automated suggestion is not being ordered…"
              value={rejectionReason}
              onChange={(e) => setRejectionReason(e.target.value)}
              rows={3}
              autoFocus
            />
          </Field>
        </Modal>
      )}
    </div>
  );
}
