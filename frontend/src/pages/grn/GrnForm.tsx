/**
 * GRN — create / edit (SRS §12; GRN module reconstruction).
 *
 * ONE entry point ("Receive Material") that first asks which of two ways the
 * user wants, each explained in a sentence, matching the backend's two modes:
 *
 *   AGAINST PURCHASE ORDER — tick what arrived. A tick on a PO takes all of its
 *     pending items; a tick on a single item takes just that item. So all three
 *     cases are the same screen, exactly as on Create Purchase Order:
 *         one PO                -> one GRN
 *         several POs           -> one GRN
 *         some items of several -> one GRN
 *     Every line still carries its own po_line_id, so the server traces and
 *     locks each one independently even when several POs are combined. A GRN
 *     is always for ONE supplier (the server refuses a mixed one), so once
 *     something is ticked the other suppliers' POs are blocked here, with the
 *     reason shown, instead of failing on save.
 *
 *   DIRECT GRN — no purchase order; items are added straight from Item Master.
 *
 * All auto-fillable data (item description/specification/UOM, PO qty,
 * previously-received qty, pending qty, rate, supplier) is fetched from the
 * server and never re-typed. Save is refused client-side the same way the
 * server refuses it — over-receipt, mixed suppliers, zero quantity — so a
 * mistake is caught before the round trip, not just after it.
 *
 * The owner's four steps run across this form and the GRN screen it opens:
 * 1. Select Items → 2. Check Quantity → 3. Confirm (the check before saving)
 * → 4. Print/View. A save is sent once (useSubmitOnce): a double click, a press
 * after a lost answer, or the same receipt entered again after a reload is
 * answered with the first GRN, never saved as a second one.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Save, Send, ArrowLeft, ArrowRight, AlertTriangle, X, ListPlus, PackagePlus, CheckSquare,
  Truck, Info, FileText, Lock, History, Search, ChevronDown, ChevronUp, ChevronRight, SlidersHorizontal, ClipboardCheck,
  Building, MapPin, ChevronsUpDown, Tag,
} from 'lucide-react';
import { LabelAllocationModal } from '../../components/LabelAllocationModal';
import { api, qs, ApiError } from '../../lib/api';
import { useSubmitOnce, isOutcomeUnknown } from '../../lib/submission';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, CardHeader, Field, Input, QtyInput, Textarea, SearchSelect,
  Modal, EmptyState, ErrorState, LoadingBlock, Badge,
} from '../../components/ui';
import { ItemHistoryModal } from '../../components/ItemHistoryModal';
import { EditConflictNotice } from '../../components/EditConflictNotice';
import { StatTile } from '../../components/KpiCard';
import {
  ChoiceCards, StepBar, HelpStrip, SelectionBar, ReviewGrid, TriCheck, useDebounced,
} from '../../components/simple';
import { ItemSelect, SupplierSelect, RequesterSelect } from '../../components/MasterSelect';
import { useLookupOptions, useItemMasterIndentTypes, fetchItemProfile, type SupplierOption } from '../../lib/masters';
import { qty, money, today, text, formatDate, count, isIntegerUom, toShortUom } from '../../lib/format';
import { QTY_PATTERN, checkLineQuantities, compareQty, minusQty, sumQty } from '../../lib/quantity';
import { useEditLoad, isStaleEdit } from '../../lib/editForm';
import {
  groupRows, groupState, toggleOne, toggleGroup, clearSelection,
} from '../../lib/pickSelection';
import { tryCategoryTokenFromText, seriesOfDocumentNo, matchLookupByToken } from '../../lib/documentTypes';
import {
  GRN_BLOCK, grnBlockReason, grnSupplierOf, selectAllPoLines, selectAllNote, grnSelectionText, grnFormStep,
  type GrnPickContext, type EligibleSupplier, groupPoSummary,
} from '../../lib/grnPick';
import { grnSaveOutcome, lineQcView, lineQcProblem, qcOnLoad, QC_WAIVER_PERMISSION } from '../../lib/grnQc';
import { refreshAfterGrnChange } from '../../lib/grnRefresh';
import { handleFormKeyDown, handleSelectableRowKeyDown } from '../../lib/keyboardNav';
import {
  grnExcessLines, excessLinesFromError, excessOf, excessWarning, withExcess, type ExcessConfirmation, type ExcessLine,
} from '../../lib/excessQty';
import { docFyOf, fyLabelOf } from '../../lib/fyLabel';
import { ExcessConfirmDialog } from '../../components/ExcessConfirmDialog';
import './grn.css';

type Mode = 'choose' | 'PO' | 'DIRECT';

export interface PoItemRow {
  po_line_id: number;
  po_id: number;
  po_no: string;
  po_date: string;
  /** The PO's financial year (migration 120), when the server sends it; else derived from po_date (lib/fyLabel). */
  financial_year?: string | null;
  supplier_id: number;
  supplier_name: string;
  po_type_id: number | null;
  po_type_name: string | null;
  item_id: number;
  item_code: string;
  item_description: string;
  item_specification: string;
  uom_id: number | null;
  uom_code: string | null;
  /** The item's own unit (Item Master): it decides whole-number entry, not the PO line's copy. */
  item_uom_code?: string | null;
  po_qty: string;
  received_qty: string;
  pending_grn_qty: string;
  rate: string;
  discount_pct?: string;
  final_rate: string;
  amount: string;
  gst_pct?: string;
  line_status: string;
  is_receivable: boolean;
  indent_no: string | null;
  po_remarks?: string | null;
  line_remarks?: string | null;
  qc_required?: boolean;
  /** The indent's Requested By (GET /grn/po-items, p3-items). */
  requested_by_name?: string | null;
}

interface LineDraft {
  uid: string;
  // Set only when editing an already-POSTED GRN's existing line (its real
  // grn_lines.id) — null for a line just added in this editing session.
  id: number | null;
  mlnNo: string | null;
  // True once a Requisition has issued stock against this item (Section 4) —
  // the received quantity can no longer be corrected; everything else on the
  // line remains editable, and the line itself can never be removed once posted.
  qtyLocked: boolean;
  poLineId: number | null;
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
  itemSpecification: string;
  indentNo: string | null;
  poNo: string | null;
  /** The PO's financial year: PO numbers restart every 1 April (lib/fyLabel). */
  poFinancialYear?: string | null;
  poTypeName: string | null;
  supplierId: number | null;
  supplierName: string | null;
  orderQty: string | null;
  previouslyReceivedQty: string | null;
  pendingGrnQty: string | null;
  invoiceQty: string;
  grnQty: string;
  rate: string;
  discountPct?: string;
  gstPct?: string;
  uomId: number | null;
  uomCode: string | null;
  /** The item's Item Master unit: a whole-number unit takes whole quantities (lines F15). */
  itemUnit: string;
  /** A saved line's received quantity as loaded: the whole-number rule applies once it is changed, as on the server. */
  savedGrnQty?: string;
  batchNo: string;
  packageCount: string;
  packingType: string;
  expiryDate: string;
  labelCount: string;
  labelQty: string;
  labelAllocations?: string[];
  location: string;
  remarks: string;
  qcRequired: boolean;
  /** The item's Item Master setting (items.qc_required), the line's starting point (lib/grnQc lineQcView). */
  itemQcRequired: boolean;
  /** Why an item the Item Master marks QC Required is received without inspection (a waiver). */
  qcOverrideReason: string;
  /** The indent's Requested By, for a PO line (read-only). */
  requestedByName: string | null;
  /** A posted line: what has left its own lot (issues) and what it holds in stock (owner 5-Dec-2026 amendments). */
  lotIssuedQty?: string;
  lineStockQty?: string;
}

/** A line removed from this posted GRN earlier: shown, never sent back (migration 147). */
interface VoidedLineView { id: number; itemCode: string; itemDescription: string; mlnNo: string | null; when: string | null; by: string | null; reason: string | null }

/**
 * What POST /grn and PUT /grn/:id take: only what the user entered or picked, so the
 * same receipt entered again carries the same idempotency key (lib/submission.ts).
 */
interface GrnPayload {
  mode: 'PO' | 'DIRECT';
  supplierId?: number | null;
  /** A Direct GRN's type only: a PO-based GRN's is derived on the server from its POs' Indent Type. */
  grnTypeId?: number | null;
  grnDate: string;
  invoiceNo: string;
  invoiceDate: string | null;
  challanNo: string;
  challanDate: string | null;
  transporterName: string;
  vehicleNo: string;
  driverName: string;
  lrNo: string;
  lrDate: string | null;
  remarks: string;
  /** Received By (Employee): the shared RequesterSelect; null keeps the recorded one on an edit. */
  receivedByUserId: number | null;
  /** Requested By: the employee who requested / indented the material. */
  requesterUserId?: number | null;
  requesterName?: string | null;
  post: boolean;
  /** PUT: the version the form was filled from (lib/editForm.ts). */
  expectedUpdatedAt?: string | null;
  /** PUT of a POSTED GRN (an amendment, owner 5-Dec-2026): the reason, the posted lines removed, and their confirmation. */
  amendReason?: string;
  removeLineIds?: number[];
  confirmAmendment?: boolean;
  lines: {
    id: number | null; poLineId: number | null; itemId: number | null;
    grnQty: string; invoiceQty: string | null; rate?: string;
    batchNo: string; packageCount: string | null; packingType: string;
    expiryDate: string | null; labelCount: string | null; labelQty: string | null;
    labelAllocations?: string[] | null;
    location: string; remarks: string;
    qcRequired?: boolean;
    qcOverrideReason?: string | null;
  }[];
}

interface GrnSaved { id: number; grn_no: string; qc_status?: string }

const newUid = () => `l-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const subtotalOf = (l: LineDraft) => round2(Number(l.grnQty || 0) * Number(l.rate || 0));
const gstAmountOf = (l: LineDraft) => round2(Number(l.grnQty || 0) * Number(l.rate || 0) * Number(l.gstPct || 0) / 100);
const amountOf = (l: LineDraft) => round2(subtotalOf(l) + gstAmountOf(l));
const poLineIdOf = (r: PoItemRow) => r.po_line_id;
const poIdOf = (r: PoItemRow) => r.po_id;

/** A fresh GRN line for one PO line — everything known is filled in; only the receipt details are left. */
const draftFromPoRow = (r: PoItemRow): LineDraft => ({
  uid: newUid(), id: null, mlnNo: null, qtyLocked: false, poLineId: r.po_line_id, itemId: r.item_id,
  itemCode: r.item_code, itemDescription: r.item_description, itemSpecification: r.item_specification,
  indentNo: r.indent_no, poNo: r.po_no, poFinancialYear: docFyOf(r), poTypeName: r.po_type_name,
  supplierId: r.supplier_id, supplierName: r.supplier_name,
  orderQty: r.po_qty, previouslyReceivedQty: r.received_qty, pendingGrnQty: r.pending_grn_qty,
  invoiceQty: '', grnQty: r.pending_grn_qty, rate: r.final_rate,
  discountPct: r.discount_pct ?? '0', gstPct: r.gst_pct ?? '0',
  uomId: r.uom_id, uomCode: r.uom_code, itemUnit: r.item_uom_code ?? '',
  batchNo: '', packageCount: '', packingType: '', expiryDate: '', labelCount: '', labelQty: '',
  labelAllocations: undefined,
  location: '', remarks: r.line_remarks ?? '',
  // The Item Master's QC Required, per line: several items with different settings in one GRN.
  qcRequired: Boolean(r.qc_required), itemQcRequired: Boolean(r.qc_required), qcOverrideReason: '',
  requestedByName: r.requested_by_name ?? null,
});

/** Whether any of the optional per-line details has been filled in. */
const hasDetails = (l: LineDraft) =>
  Boolean(l.batchNo || l.packageCount || l.packingType || l.expiryDate || l.labelCount || l.labelQty || l.labelAllocations?.length || l.location || l.remarks || l.qcRequired || l.qcOverrideReason);

/**
 * One form per GRN: editing another GRN starts afresh, its own submission key included
 * (the router keeps the same component when only :id changes).
 */
export default function GrnForm() {
  const { id } = useParams();
  return <GrnFormView key={id ?? 'new'} />;
}

function GrnFormView() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { can, user } = useAuth();
  const canWaiveQc = can(QC_WAIVER_PERMISSION);
  const toast = useToast();
  const qc = useQueryClient();

  // Deep links: `?from=po|direct` skips the choice; `?poId=…` / `?poLines=…`
  // (from a purchase order, or from the Pending Receipt list) arrive with those
  // items already ticked.
  const presetPoIds = (params.get('poId') ?? '').split(',').map(Number).filter((n) => n > 0);
  const presetPoLineIds = (params.get('poLines') ?? '').split(',').map(Number).filter((n) => n > 0);
  const hasPreset = presetPoIds.length > 0 || presetPoLineIds.length > 0;

  const [mode, setMode] = useState<Mode>(
    isEdit || params.get('from') === 'po' || hasPreset ? 'PO'
      : params.get('from') === 'direct' ? 'DIRECT'
        : 'choose',
  );
  const [step, setStep] = useState<'select' | 'build'>(isEdit ? 'build' : 'select');
  const [grnDate, setGrnDate] = useState(today());
  const [grnTypeId, setGrnTypeId] = useState<number | null>(null);
  const grnTypeManualRef = useRef(false);
  const grnTypeAutoRef = useRef<number | null>(null);
  const [invoiceNo, setInvoiceNo] = useState('');
  const [invoiceDate, setInvoiceDate] = useState('');
  const [challanNo, setChallanNo] = useState('');
  const [challanDate, setChallanDate] = useState('');
  const [transporterName, setTransporterName] = useState('');
  const [vehicleNo, setVehicleNo] = useState('');
  const [driverName, setDriverName] = useState('');
  const [lrNo, setLrNo] = useState('');
  const [lrDate, setLrDate] = useState('');
  const [remarks, setRemarks] = useState('');
  const remarksManualRef = useRef(false);
  // Received By (Employee): whoever saves a new GRN unless another employee is chosen; an
  // edit shows the recorded one (and keeps it: the server keeps it when none is sent).
  const [receivedByUserId, setReceivedByUserId] = useState<number | null>(isEdit ? null : user?.id ?? null);
  const [receivedByName, setReceivedByName] = useState<string | null>(isEdit ? null : user?.employeeName ?? null);
  // Requested By: original requester or indenter for this material
  const [requesterUserId, setRequesterUserId] = useState<number | null>(null);
  const [requesterName, setRequesterName] = useState<string | null>(null);
  const [directSupplierId, setDirectSupplierId] = useState<number | null>(null);
  const [directSupplier, setDirectSupplier] = useState<SupplierOption | null>(null);
  // Only meaningful while isEdit — a POSTED GRN stays genuinely editable
  // (Section 4), but its Save action is a plain correction, not a post/draft
  // transition, so the header actions and supplier field adapt accordingly.
  const [existingStatus, setExistingStatus] = useState<string | null>(null);
  const isPostedEdit = isEdit && existingStatus === 'POSTED';
  // Owner 5-Dec-2026: every save of a posted GRN is an amendment with a reason. With grn.adjust a posted
  // line of an ERP-made GRN can be removed (its stock is reversed) and a requisitioned item's quantity corrected.
  const [amendReason, setAmendReason] = useState('');
  const [removedLines, setRemovedLines] = useState<(LineDraft & { at: number })[]>([]);
  const [removalConfirmed, setRemovalConfirmed] = useState(false);
  const [voidedLines, setVoidedLines] = useState<VoidedLineView[]>([]);
  const [isErpGrn, setIsErpGrn] = useState(false);
  const mayAdjustPosted = isPostedEdit && can('grn.adjust');
  const mayRemovePosted = mayAdjustPosted && isErpGrn;

  const [lines, setLines] = useState<LineDraft[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const [review, setReview] = useState<{ post: boolean } | null>(null);
  // Owner rule 3-Dec-2026: a receipt over the PO's outstanding quantity is saved only after the user
  // confirms it with a reason (lib/excessQty.ts). `send` resends the save with the confirmation.
  const [excessAsk, setExcessAsk] = useState<{ lines: ExcessLine[]; send: (c: ExcessConfirmation) => void } | null>(null);
  // What the last Select All left out and why, under the list until the selection changes.
  const [pickNote, setPickNote] = useState<{ tone: 'info' | 'warning'; text: string } | null>(null);
  // A save whose answer never came: said inside the check, beside the button to press
  // again. As a toast (it stays until closed) it sat over that very button (W2 run 1).
  const [noAnswer, setNoAnswer] = useState<string | null>(null);
  const closeReview = () => { setReview(null); setNoAnswer(null); };
  // Optional per-line details (batch, packing, labels, location, remark) are
  // tucked under each line so the table shows what must be entered first.
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [transportOpen, setTransportOpen] = useState(false);
  const [labelModalLineUid, setLabelModalLineUid] = useState<string | null>(null);
  const [showPickedReview, setShowPickedReview] = useState(false);
  const activeLabelLine = lines.find((l) => l.uid === labelModalLineUid);

  /* ── PO item picker ────────────────────────────────────────────────────── */
  // What is ticked, keyed by PO LINE — not by PO — so a tick can mean a whole
  // purchase order or one item of it. The row itself is kept, so a tick
  // survives the list being searched, filtered or re-fetched.
  const [picked, setPicked] = useState<Map<number, PoItemRow>>(new Map());
  const [pickerOpen, setPickerOpen] = useState(false);     // "add more PO items" while editing
  const [pSearch, setPSearch] = useState('');
  const pTerm = useDebounced(pSearch.trim());
  const [moreFilters, setMoreFilters] = useState(false);
  const [pSupplierId, setPSupplierId] = useState<number | null>(null);
  const [pSupplierName, setPSupplierName] = useState('');
  const [pPoTypeId, setPPoTypeId] = useState<number | null>(null);
  const [pDateFrom, setPDateFrom] = useState('');
  const [pDateTo, setPDateTo] = useState('');
  const [pView, setPView] = useState<'pending' | 'all'>('pending');

  /* ── Level 1: Supplier selection (progressive dependent selection) ────── */
  const [selectedSupplier, setSelectedSupplier] = useState<EligibleSupplier | null>(null);
  const [supplierSearch, setSupplierSearch] = useState('');
  const supplierSearchTerm = useDebounced(supplierSearch.trim());
  // Collapsible PO groups in Level 2/3
  const [expandedPoIds, setExpandedPoIds] = useState<Set<number>>(new Set());

  const onSelectStep = !isEdit && mode === 'PO' && step === 'select';

  /* Every receivable PO line — the server's own definition (v_po_line_balance),
     so this list can never offer something the save would then refuse.
     When a supplier is selected (Level 2+), scope to that supplier only. */
  const poItems = useQuery({
    queryKey: ['grn', 'po-items', pTerm, selectedSupplier?.supplier_id ?? pSupplierId, pPoTypeId, pDateFrom, pDateTo, pView],
    queryFn: () => api.get<PoItemRow[]>(`/grn/po-items${qs({
      search: pTerm || undefined,
      supplierId: selectedSupplier?.supplier_id ?? pSupplierId ?? undefined,
      poTypeId: pPoTypeId ?? undefined,
      dateFrom: pDateFrom || undefined, dateTo: pDateTo || undefined, view: pView, limit: 500,
    })}`),
    enabled: (!isEdit && mode !== 'DIRECT') || pickerOpen,
    staleTime: 0,
  });
  const poRows = poItems.data ?? [];
  const poGroups = useMemo(() => groupRows(poRows, poIdOf), [poRows]);
  const poSummaryGroups = useMemo(() => groupPoSummary(poRows), [poRows]);
  const activeFilters = [pSupplierId, pPoTypeId, pDateFrom, pDateTo, pView === 'all' ? 1 : null].filter(Boolean).length;

  /* ── Level 1: Eligible suppliers (progressive dependent selection) ────── */
  const eligibleSuppliers = useQuery({
    queryKey: ['grn', 'eligible-suppliers', supplierSearchTerm],
    queryFn: () => api.get<EligibleSupplier[]>(`/grn/eligible-suppliers${qs({
      search: supplierSearchTerm || undefined,
    })}`),
    enabled: onSelectStep && selectedSupplier === null,
    staleTime: 30_000,
  });

  /** Select a supplier to proceed to Level 2 (PO items for that supplier). */
  function selectSupplier(s: EligibleSupplier) {
    setSelectedSupplier(s);
    // Scope PO items query to this supplier — clear any manual supplier filter
    setPSupplierId(s.supplier_id);
    setPSupplierName(s.supplier_name);
    // Carry over search term if user entered one
    if (supplierSearch.trim()) {
      setPSearch(supplierSearch.trim());
    }
    setExpandedPoIds(new Set());
    // Only clear picks if switching to a different supplier
    if (lockSupplierId != null && lockSupplierId !== s.supplier_id) {
      clearPicks();
    }
  }

  /** Go back to Level 1 supplier selection. Confirms if items are picked. */
  function changeSupplier() {
    if (picked.size > 0 && !window.confirm(`${picked.size} item(s) are selected. Changing the supplier will clear your selection. Continue?`)) return;
    setSelectedSupplier(null);
    setPSupplierId(null);
    setPSupplierName('');
    setPSearch('');
    setExpandedPoIds(new Set());
    clearPicks();
  }

  // Collapsible PO group helpers
  const togglePoGroup = (poId: number) => setExpandedPoIds((prev) => {
    const next = new Set(prev);
    if (next.has(poId)) next.delete(poId); else next.add(poId);
    return next;
  });
  const allPosExpanded = poSummaryGroups.length > 0 && poSummaryGroups.every((g) => expandedPoIds.has(g.poId));
  const toggleAllPos = () => setExpandedPoIds(
    allPosExpanded ? new Set() : new Set(poSummaryGroups.map((g) => g.poId)),
  );

  // The PO-items "Indent type" filter: a PO's type is its indents' Indent Type (Item Master column L,
  // plus the older types documents carry); the server also matches an older PO's legacy PO type.
  const poTypeOptions = useItemMasterIndentTypes(true, mode === 'PO');
  const grnTypeOptions = useLookupOptions('GRN_TYPE');
  const packingTypeOptions = useLookupOptions('PACKING_TYPE');
  const locationOptions = useLookupOptions('LOCATION');

  // Built ONCE, not once per row per render. These two lists are identical for
  // every line, and rebuilding them inside the row map meant a fresh array plus
  // a full filter pass per control per keystroke across up to 200 lines.
  const packingTypeChoices = useMemo(
    () => packingTypeOptions.raw.map((x) => ({ value: x.name, label: x.name })),
    [packingTypeOptions.raw],
  );
  const locationChoices = useMemo(
    () => locationOptions.raw.map((x) => ({ value: x.name, label: x.name })),
    [locationOptions.raw],
  );

  // A PO-based GRN's type is derived on the server from its POs and locked (owner, 2026-12-01
  // evening): directive 2-Dec-2026, the series of the PO NUMBER (Z/RM/00318 -> RAW MATERIAL GRN),
  // else the PO's type. The same match here only previews it before the first save.
  useEffect(() => {
    if (isEdit || mode !== 'PO' || grnTypeManualRef.current || grnTypeOptions.options.length === 0) return;
    const firstPoNo = lines.find((l) => seriesOfDocumentNo(l.poNo))?.poNo;
    const firstPoTypeName = lines.find((l) => tryCategoryTokenFromText(l.poTypeName))?.poTypeName;
    if (firstPoNo || firstPoTypeName) {
      const token = seriesOfDocumentNo(firstPoNo) ?? tryCategoryTokenFromText(firstPoTypeName);
      if (token) {
        const match = matchLookupByToken(token, grnTypeOptions.options);
        if (match != null && grnTypeId !== match) {
          grnTypeAutoRef.current = match;
          setGrnTypeId(match);
        }
      }
    }
  }, [isEdit, mode, lines, grnTypeOptions.options, grnTypeId]);

  /* ── Edit: load existing GRN ──────────────────────────────────────────── */
  const existing = useQuery({
    queryKey: ['grn-doc', id],
    queryFn: () => api.get<Record<string, unknown>>(`/grn/${id}`),
    enabled: isEdit,
    // A copy fetched now, never a cached one (lines F5/F6).
    refetchOnMount: 'always',
  });

  // Filled once from that fresh copy: a refetch used to fill the form again and wipe what the user
  // had typed; a change by someone else is now announced instead (lib/editForm.ts).
  const edit = useEditLoad(existing, id, (data) => {
    const d = data as {
      mode: Mode; status: string; grn_date: string; grn_type_id: number | null; invoice_no: string; invoice_date: string | null;
      challan_no: string; challan_date: string | null; transporter_name: string; vehicle_no: string;
      driver_name: string; lr_no: string; lr_date: string | null; remarks: string; supplier_id: number;
      supplier_name?: string; supplier_code?: string; supplier_city?: string; supplier_state?: string; supplier_gst?: string;
      received_by_user_id?: number | null; received_by_name?: string | null;
      requester_user_id?: number | null; requester_name?: string | null;
      created_by?: number | null;
      lines: Array<Record<string, unknown>>;
    };
    setExistingStatus(d.status);
    setIsErpGrn(d.created_by != null);
    setRemovedLines([]);
    setRemovalConfirmed(false);
    // Lines removed earlier stay on the GRN with quantity 0: listed apart, never sent back.
    setVoidedLines((d.lines ?? []).filter((l) => l.voided_at != null).map((l) => ({
      id: Number(l.id), itemCode: String(l.item_code ?? ''), itemDescription: String(l.item_description ?? ''),
      mlnNo: (l.mln_no as string | null) ?? null, when: (l.voided_at as string | null) ?? null,
      by: (l.voided_by_name as string | null) ?? null, reason: (l.void_reason as string | null) ?? null,
    })));
    setMode(d.mode);
    setStep('build');
    setGrnDate(String(d.grn_date).slice(0, 10));
    setGrnTypeId(d.grn_type_id);
    setInvoiceNo(d.invoice_no ?? '');
    setInvoiceDate(d.invoice_date ? String(d.invoice_date).slice(0, 10) : '');
    setChallanNo(d.challan_no ?? '');
    setChallanDate(d.challan_date ? String(d.challan_date).slice(0, 10) : '');
    setTransporterName(d.transporter_name ?? '');
    setVehicleNo(d.vehicle_no ?? '');
    setDriverName(d.driver_name ?? '');
    setLrNo(d.lr_no ?? '');
    setLrDate(d.lr_date ? String(d.lr_date).slice(0, 10) : '');
    setTransportOpen(Boolean(d.transporter_name || d.vehicle_no || d.driver_name || d.lr_no || d.lr_date));
    setRemarks(d.remarks ?? '');
    remarksManualRef.current = true;
    setReceivedByUserId(d.received_by_user_id == null ? null : Number(d.received_by_user_id));
    setReceivedByName(d.received_by_name ?? null);
    setRequesterUserId(d.requester_user_id == null ? null : Number(d.requester_user_id));
    setRequesterName(d.requester_name ?? null);
    setDirectSupplierId(d.supplier_id);
    setDirectSupplier({
      id: d.supplier_id, supplier_code: d.supplier_code ?? '', supplier_name: d.supplier_name ?? '',
      address: '', city: d.supplier_city ?? '', state: d.supplier_state ?? '', payment_terms: '',
      currency_code: '', gst_no: d.supplier_gst ?? '', mobile_no: '', email: '',
    });
    // Is this GRN's own quantity already included in the PO line's posted
    // received/pending figures? Only once it is POSTED.
    const ownQtyCounted = d.status === 'POSTED';
    const loaded = (d.lines ?? []).filter((l) => l.voided_at == null).map((l): LineDraft => {
      let allocs: unknown = l.label_allocations;
      if (typeof allocs === 'string') {
        try { allocs = JSON.parse(allocs); } catch { allocs = null; }
      }
      const labelAllocs = Array.isArray(allocs) && allocs.length > 0 ? (allocs as unknown[]).map(String) : undefined;
      return {
        uid: newUid(),
        id: l.id as number,
        mlnNo: (l.mln_no as string | null) ?? null,
        qtyLocked: Boolean(l.qty_locked),
        poLineId: l.po_line_id as number | null,
        itemId: l.item_id as number,
        itemCode: String(l.item_code), itemDescription: String(l.item_description),
        itemSpecification: String(l.item_specification ?? ''),
        indentNo: (l.indent_no as string | null) ?? null, poNo: (l.po_no as string | null) ?? null,
        poFinancialYear: (l.po_financial_year as string | null | undefined) ?? (l.po_date ? fyLabelOf(l.po_date as string) : null),
        poTypeName: null, supplierId: d.supplier_id, supplierName: d.supplier_name ?? null,
        orderQty: l.po_qty == null ? null : String(l.po_qty),
        previouslyReceivedQty: l.received_qty == null
          ? null
          : String(ownQtyCounted ? Number(l.received_qty) - Number(l.grn_qty as string) : Number(l.received_qty)),
        pendingGrnQty: l.pending_grn_qty == null
          ? null
          : String(ownQtyCounted ? Number(l.pending_grn_qty) + Number(l.grn_qty as string) : Number(l.pending_grn_qty)),
        invoiceQty: l.invoice_qty == null ? '' : String(l.invoice_qty),
        grnQty: String(l.grn_qty), rate: String(l.rate),
        discountPct: l.discount_pct == null ? '0' : String(l.discount_pct),
        gstPct: l.gst_pct == null ? '0' : String(l.gst_pct),
        uomId: l.uom_id as number | null, uomCode: (l.uom_code as string | null) ?? null,
        itemUnit: String(l.item_uom_code ?? ''),
        savedGrnQty: String(l.grn_qty),
        batchNo: String(l.batch_no ?? ''), packageCount: l.package_count == null ? '' : String(l.package_count),
        packingType: String(l.packing_type ?? ''), expiryDate: l.expiry_date ? String(l.expiry_date).slice(0, 10) : '',
        labelCount: l.label_count == null ? '' : String(l.label_count),
        labelQty: l.label_qty == null ? '' : String(l.label_qty),
        labelAllocations: labelAllocs,
        location: String(l.receipt_location ?? ''), remarks: String(l.remarks ?? ''),
        // A posted line shows what it was received under; a draft line takes the item's
        // CURRENT Item Master setting unless a waiver was given (lib/grnQc qcOnLoad).
        qcRequired: qcOnLoad({
          saved: Boolean(l.qc_required), itemQcRequired: Boolean(l.item_qc_required),
          savedReason: (l.qc_override_reason as string | null) ?? null, posted: ownQtyCounted,
        }),
        itemQcRequired: Boolean(l.item_qc_required),
        qcOverrideReason: String(l.qc_override_reason ?? ''),
        requestedByName: (l.requested_by_name as string | null) ?? null,
        lotIssuedQty: l.lot_issued_qty == null ? '0' : String(l.lot_issued_qty),
        lineStockQty: l.line_stock_qty == null ? '0' : String(l.line_stock_qty),
      };
    });
    setLines(loaded);
    // Anything already filled in must be visible, not hidden behind "More details".
    setOpenDetails(new Set(loaded.filter(hasDetails).map((l) => l.uid)));
  });

  /* Arriving from a purchase order, or from the Pending Receipt list: tick those
     items and go straight to the receipt details. */
  const presetDone = useRef(false);
  useEffect(() => {
    if (presetDone.current || isEdit || mode !== 'PO' || !hasPreset) return;
    presetDone.current = true;
    const wanted = new Set(presetPoLineIds);
    void api.get<PoItemRow[]>(`/grn/po-items${qs({
      poId: presetPoIds.length > 0 ? presetPoIds.map(String) : undefined, view: 'pending', limit: 500,
    })}`).then((rows) => {
      const take = rows.filter((r) => (wanted.size > 0 ? wanted.has(r.po_line_id) : presetPoIds.includes(r.po_id)));
      if (take.length === 0) {
        toast.error('Nothing left to receive', 'That purchase order has no material pending. Pick another below.');
        return;
      }
      // One GRN is for one supplier — keep only the first supplier's lines.
      const supplier = take[0]!.supplier_id;
      const same = take.filter((r) => r.supplier_id === supplier);
      setPicked(new Map(same.map((r) => [r.po_line_id, r])));
      setLines(same.map(draftFromPoRow));
      if (!remarksManualRef.current) {
        const poRemarks = Array.from(new Set(same.map((r) => r.po_remarks?.trim()).filter(Boolean)));
        if (poRemarks.length > 0) setRemarks(poRemarks.join('; '));
      }
      setStep('build');
    }).catch((err) => toast.fromError(err, 'Could not load the purchase order items'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, isEdit]);

  /* ── Derived ───────────────────────────────────────────────────────────── */

  const distinctSuppliers = useMemo(() => {
    if (mode !== 'PO') return [];
    const map = new Map<number, string>();
    for (const l of lines) if (l.supplierId) map.set(l.supplierId, l.supplierName ?? '');
    return [...map.entries()];
  }, [lines, mode]);
  const supplierMismatch = distinctSuppliers.length > 1;

  const distinctPoNos = useMemo(() => [...new Set(lines.map((l) => l.poNo).filter(Boolean))] as string[], [lines]);
  const distinctPoTypeNames = useMemo(() => [...new Set(lines.map((l) => l.poTypeName).filter(Boolean))] as string[], [lines]);

  /** Owner rule 3-Dec-2026: PO lines this GRN takes more of than they have outstanding (its lines together). */
  const localExcess = (): ExcessLine[] => (mode === 'PO' ? grnExcessLines(lines.map((l) => ({
    poLineId: l.poLineId, itemCode: l.itemCode, poNo: l.poNo, financialYear: l.poFinancialYear ?? null,
    grnQty: l.grnQty, orderQty: l.orderQty, pendingGrnQty: l.pendingGrnQty,
  }))) : []);

  const totals = useMemo(() => ({
    qty: sumQty(lines.map((l) => l.grnQty)),
    invoiceQty: lines.reduce((s, l) => s + Number(l.invoiceQty || 0), 0),
    amount: lines.reduce((s, l) => s + amountOf(l), 0),
    pending: lines.reduce((s, l) => s + (l.pendingGrnQty != null ? Math.max(Number(l.pendingGrnQty) - Number(l.grnQty || 0), 0) : 0), 0),
  }), [lines]);

  /* ── Picking ───────────────────────────────────────────────────────────── */

  // The one supplier this GRN is for: what is ticked, or — when adding to a
  // GRN that already has lines — the supplier those lines belong to.
  const onGrnAlready = useMemo(
    () => new Set(pickerOpen ? lines.map((l) => l.poLineId).filter((v): v is number => v != null) : []),
    [lines, pickerOpen],
  );
  const pickCtx: GrnPickContext = {
    onGrnAlready,
    grnSupplierId: pickerOpen && distinctSuppliers.length > 0 ? distinctSuppliers[0]![0] : null,
  };
  const lockSupplierId = grnSupplierOf(picked, pickCtx);
  const lockSupplierName = lockSupplierId == null ? ''
    : ([...picked.values()][0]?.supplier_name ?? distinctSuppliers.find(([sid]) => sid === lockSupplierId)?.[1] ?? '');

  /** Why a PO line cannot be ticked right now, or `null` if it can. */
  const blockReason = (r: PoItemRow): string | null => grnBlockReason(r, picked, pickCtx);
  const canPick = (r: PoItemRow) => blockReason(r) === null;

  /** A tap on another supplier's PO says why it cannot be added, and what to do instead. */
  const explainOtherSupplier = (r: PoItemRow) => toast.warning(
    `${r.po_no} cannot go on this GRN`,
    `It is from ${r.supplier_name}. One GRN is for one supplier (${lockSupplierName}). `
    + `Save this GRN first, then make a separate GRN for ${r.po_no}.`,
  );

  const pickLine = (r: PoItemRow) => {
    if (!canPick(r) && !picked.has(r.po_line_id)) {
      if (blockReason(r) === GRN_BLOCK.OTHER_SUPPLIER) explainOtherSupplier(r);
      return;
    }
    setPickNote(null);
    setPicked((prev) => toggleOne(prev, r, poLineIdOf));
  };
  const pickPo = (rows: PoItemRow[]) => {
    setPickNote(null);
    setPicked((prev) => toggleGroup(prev, rows, poLineIdOf, canPick));
  };
  /** Select All: every listed line that can go on this GRN; the note says what was left out and why. */
  const pickAllListed = () => {
    const result = selectAllPoLines(picked, poGroups, pickCtx);
    setPicked(result.picked);
    const supplier = [...result.picked.values()][0]?.supplier_name ?? lockSupplierName;
    setPickNote(selectAllNote(result, supplier));
  };
  const clearPicks = () => {
    setPicked(clearSelection<PoItemRow>());
    setPickNote(null);
  };

  const pickedPoNos = useMemo(() => [...new Set([...picked.values()].map((r) => r.po_no))], [picked]);

  /** Step 1 -> Step 2: the ticked PO lines become the GRN lines. Anything already
      typed for a line that is still ticked is kept. */
  function continueWithPicks() {
    setLines((prev) => {
      const kept = new Map(prev.filter((l) => l.poLineId != null).map((l) => [l.poLineId!, l]));
      return [...picked.values()].map((r) => kept.get(r.po_line_id) ?? draftFromPoRow(r));
    });
    if (!remarksManualRef.current) {
      const poRemarks = Array.from(new Set([...picked.values()].map((r) => r.po_remarks?.trim()).filter(Boolean)));
      if (poRemarks.length > 0) setRemarks(poRemarks.join('; '));
    }
    setErrors({});
    setStep('build');
  }

  /** "Add more PO items" while a GRN is being edited. */
  function addSelectedPoLines() {
    const already = new Set(lines.map((l) => l.poLineId));
    const added = [...picked.values()].filter((r) => !already.has(r.po_line_id)).map(draftFromPoRow);
    setLines((ls) => [...ls, ...added]);
    clearPicks();
    setPickerOpen(false);
    if (added.length > 0) toast.success(`${added.length} item(s) added`, 'Check the quantities before saving.');
  }

  async function addDirectItem(itemId: number) {
    if (lines.some((l) => l.itemId === itemId && l.poLineId === null)) {
      toast.error('Already added', 'This item is already on the GRN. Change its quantity instead.');
      return;
    }
    try {
      const p = await fetchItemProfile(itemId);
      setLines((ls) => [...ls, {
        uid: newUid(), id: null, mlnNo: null, qtyLocked: false, poLineId: null, itemId: p.id,
        itemCode: p.itemCode, itemDescription: p.itemDescription, itemSpecification: p.itemSpecification,
        indentNo: null, poNo: null, poTypeName: null, supplierId: null, supplierName: null,
        orderQty: null, previouslyReceivedQty: null, pendingGrnQty: null,
        invoiceQty: '', grnQty: '', rate: p.standardRate ?? '0',
        uomId: p.uomId, uomCode: p.uomCode, itemUnit: p.uomCode ?? '',
        batchNo: '', packageCount: '', packingType: '', expiryDate: '', labelCount: '', labelQty: '',
        labelAllocations: undefined,
        location: '', remarks: '',
        qcRequired: Boolean(p.qcRequired), itemQcRequired: Boolean(p.qcRequired), qcOverrideReason: '',
        requestedByName: null,
      }]);
    } catch (err) {
      toast.fromError(err, 'Could not load item details');
    }
  }

  function updateLine(uid: string, patch: Partial<LineDraft>) {
    setLines((ls) => ls.map((l) => (l.uid === uid ? { ...l, ...patch } : l)));
  }
  /** The line's QC state under the Item Master rule (lib/grnQc). */
  const qcViewOf = (l: LineDraft) => lineQcView({
    itemQcRequired: l.itemQcRequired, qcRequired: l.qcRequired, posted: isPostedEdit && l.id != null, canWaive: canWaiveQc,
  });
  /** Ticking or unticking QC Required; a waiver opens the line's details for its reason. */
  function setLineQc(l: LineDraft, checked: boolean) {
    updateLine(l.uid, { qcRequired: checked, ...(checked ? { qcOverrideReason: '' } : {}) });
    if (!checked && l.itemQcRequired) setOpenDetails((s) => new Set(s).add(l.uid));
  }
  function removeLine(uid: string) {
    const target = lines.find((l) => l.uid === uid);
    if (target?.id != null) {
      if (!mayRemovePosted) {
        toast.error('Cannot remove', mayAdjustPosted
          ? 'This GRN was imported from the Store GRN sheet, which remains the record of its lines: correct the sheet. Quantities can still be corrected here.'
          : 'This line has already been posted and assigned a lot number — correct its quantity instead, or cancel the GRN.');
        return;
      }
      if (Number(target.lotIssuedQty ?? 0) > 0) {
        toast.error('Cannot remove', `${qty(target.lotIssuedQty)} of lot ${target.mlnNo ?? ''} has already been issued (requisition, direct issue or job work). Reverse those issues first.`);
        return;
      }
      // Marked for removal (owner 5-Dec-2026): taken off the form, listed below with Undo; the save reverses its stock.
      const at = lines.findIndex((l) => l.uid === uid);
      setRemovedLines((rs) => [...rs, { ...target, at }]);
      setLines((ls) => ls.filter((l) => l.uid !== uid));
      setRemovalConfirmed(false);
      return;
    }
    setLines((ls) => ls.filter((l) => l.uid !== uid));
    // Keep the item list in step, so "Change items" does not show it still ticked.
    if (target?.poLineId != null) {
      setPicked((prev) => { const next = new Map(prev); next.delete(target.poLineId!); return next; });
    }
  }
  /** Puts a line marked for removal back where it was. */
  function undoRemove(uid: string) {
    const r = removedLines.find((l) => l.uid === uid);
    if (!r) return;
    const { at, ...line } = r;
    setRemovedLines((rs) => rs.filter((l) => l.uid !== uid));
    setLines((ls) => { const next = [...ls]; next.splice(Math.min(at, next.length), 0, line); return next; });
    setRemovalConfirmed(false);
  }
  const toggleDetails = (uid: string) => setOpenDetails((s) => {
    const next = new Set(s);
    if (next.has(uid)) next.delete(uid); else next.add(uid);
    return next;
  });

  function chooseMode(next: Mode) {
    setMode(next);
    setLines([]);
    clearPicks();
    setErrors({});
    setStep('select');
    setSelectedSupplier(null);
    setSupplierSearch('');
    setExpandedPoIds(new Set());
    setPSupplierId(null);
    setPSupplierName('');
  }

  /* ── Save ──────────────────────────────────────────────────────────────── */

  const buildPayload = (post: boolean): GrnPayload => ({
    mode: mode === 'DIRECT' ? 'DIRECT' : 'PO', // the form saves only once a mode is chosen
    supplierId: mode === 'DIRECT' ? directSupplierId : undefined,
    grnTypeId: mode === 'DIRECT' ? grnTypeId : undefined, grnDate, invoiceNo, invoiceDate: invoiceDate || null,
    challanNo, challanDate: challanDate || null,
    transporterName, vehicleNo, driverName, lrNo, lrDate: lrDate || null,
    remarks, receivedByUserId, requesterUserId, requesterName, post,
    // The version this form was filled from: a save over someone else's is refused (409).
    ...(isEdit ? { expectedUpdatedAt: edit.version } : {}),
    // A posted GRN's save is an amendment: its reason, and the posted lines removed (confirmed in the check).
    ...(isPostedEdit ? {
      amendReason: amendReason.trim(),
      removeLineIds: removedLines.map((l) => l.id).filter((v): v is number => v != null),
      ...(removedLines.length > 0 ? { confirmAmendment: removalConfirmed } : {}),
    } : {}),
    lines: lines.map((l) => ({
      id: l.id, poLineId: l.poLineId, itemId: l.itemId,
      grnQty: l.grnQty.trim(), invoiceQty: l.invoiceQty.trim() || null,
      rate: mode === 'DIRECT' ? l.rate : undefined,
      batchNo: l.batchNo, packageCount: l.packageCount || null, packingType: l.packingType,
      expiryDate: l.expiryDate || null, labelCount: l.labelCount || null, labelQty: l.labelQty || null,
      labelAllocations: l.labelAllocations && l.labelAllocations.length > 0 ? l.labelAllocations : null,
      location: l.location, remarks: l.remarks,
      qcRequired: l.qcRequired,
      qcOverrideReason: qcViewOf(l).waiver ? l.qcOverrideReason.trim() : null,
    })),
  });

  // A GRN without an invoice number had no duplicate check at all, and a press after
  // a lost answer (or the same receipt entered again after a reload) saved a second GRN
  // and a second stock movement. One key per receipt, kept across a reload: the server
  // answers a repeat with the first GRN.
  const save = useSubmitOnce({
    formId: isEdit ? `grn-edit-${id}` : 'grn-create',
    send: (payload: GrnPayload, key) => (isEdit
      ? api.put<GrnSaved>(`/grn/${id}`, payload, { idempotencyKey: key })
      : api.post<GrnSaved>('/grn', payload, { idempotencyKey: key })),
    onSuccess: (res, payload) => {
      closeReview();
      // 'Save changes' on a posted GRN also sends post: true; it was announced as 'GRN
      // posted'. Items that need quality inspection are held out of stock until QC
      // passes them.
      const outcome = grnSaveOutcome({ postedEdit: isPostedEdit, post: payload.post, qcStatus: res.qc_status, grnNo: res.grn_no });
      toast.success(outcome.title, outcome.detail);
      // The GRN screen, the PO screen and the QC queue as well as the lists: the GRN
      // screen showed its copy from before the save (2026-10-17 E2E run, S3-D8).
      void refreshAfterGrnChange(qc);
      // The GRN screen opens with its number, its status and what can be done next.
      navigate(`/grn/${res.id}`, { state: { justSaved: outcome.justSaved } });
    },
    onError: (err, payload) => {
      // Owner rule 3-Dec-2026: the server found lines over what their PO has outstanding. Nothing
      // was saved; the same GRN goes again once the user confirms the excess with a reason.
      const excess = excessLinesFromError(err);
      if (excess) {
        setExcessAsk({ lines: excess, send: (c) => save.submit(withExcess(payload, c) as GrnPayload) });
        return;
      }
      // No answer, or the server cannot tell yet: the check stays open with the same
      // details, so pressing its button again sends the same key and cannot save twice.
      if (isOutcomeUnknown(err)) {
        setNoAnswer(err instanceof Error ? err.message : 'No answer came back from the server.');
        return;
      }
      closeReview();
      if (isStaleEdit(err)) edit.markChanged();
      if (err instanceof ApiError) setErrors(err.fieldErrors);
      toast.fromError(err);
    },
  });

  /** Checks the form, then shows the "check before saving" summary. Nothing is saved here. */
  function attemptSave(post: boolean) {
    const issues: Record<string, string> = {};
    if (lines.length === 0) issues.lines = mode === 'PO' ? 'Tick at least one item that has arrived.' : 'Add at least one item.';
    if (mode === 'DIRECT' && !directSupplierId) issues.supplierId = 'Choose the supplier.';
    // The one quantity rule (lib/quantity.ts): digits, at most 4 decimals, more than zero, whole
    // numbers for an item counted in whole units — what the server refuses, named before saving.
    const qtyCheck = checkLineQuantities(lines.map((l) => ({
      key: l.uid, itemId: l.itemId ?? 0, itemCode: l.itemCode, qty: l.grnQty,
      wholeUnits: isIntegerUom(l.itemUnit) && !(l.savedGrnQty != null && compareQty(l.grnQty, l.savedGrnQty) === 0),
      unitLabel: toShortUom(l.itemUnit),
    })));
    if (qtyCheck.message) issues.lines = `${qtyCheck.message} If an item did not arrive, remove it from this GRN.`;
    const badBill = lines.find((l) => l.invoiceQty.trim() !== '' && !QTY_PATTERN.test(l.invoiceQty.trim()));
    if (badBill) issues.lines = `Bill quantity of ${badBill.itemCode}: use digits only, at most 4 decimals (or leave it blank).`;
    // Custom label quantities must add up to the received quantity exactly (the server checks it).
    const badLabels = lines.find((l) => l.labelAllocations?.length && compareQty(sumQty(l.labelAllocations), l.grnQty) !== 0);
    if (badLabels) {
      issues.lines = `${badLabels.itemCode}: the label quantities add up to ${qty(sumQty(badLabels.labelAllocations!))}, `
        + `not the ${qty(badLabels.grnQty)} received. Allocate the labels again.`;
    }
    // More than is pending is no longer refused (owner rule 3-Dec-2026): the line shows an amber
    // warning and saving asks for the confirmation and its reason (localExcess).
    if (supplierMismatch) issues.supplier = 'These items are from more than one supplier. One GRN is for one supplier — remove the other supplier’s items, or make a separate GRN for them.';
    // QC Required from the Item Master: a waiver needs the right and a reason (the server checks it too).
    lines.forEach((l, i) => {
      const problem = lineQcProblem({
        itemQcRequired: l.itemQcRequired, qcRequired: l.qcRequired, posted: isPostedEdit && l.id != null,
        canWaive: canWaiveQc, reason: l.qcOverrideReason, itemCode: l.itemCode,
      });
      if (problem) {
        issues[`lines.${i}.qcRequired`] = problem;
        issues.lines ??= problem;
        setOpenDetails((s) => new Set(s).add(l.uid));
      }
    });
    setErrors(issues);
    if (Object.keys(issues).length > 0) {
      toast.error('Please complete the GRN', Object.values(issues)[0]);
      return;
    }
    setNoAnswer(null);
    setReview({ post });
  }

  if (isEdit && existing.error && !edit.filled) return <ErrorState error={existing.error} onRetry={() => void existing.refetch()} />;
  if (isEdit && !edit.filled) return <LoadingBlock label="Loading GRN…" />;

  // A GRN being edited may carry a type that is no longer offered. It must
  // still show, and survive the save.
  const existingTypeName = (existing.data as { grn_type_name?: string | null } | undefined)?.grn_type_name ?? null;
  const grnTypeChoicesAll = grnTypeId != null && existingTypeName && !grnTypeOptions.options.some((o) => o.value === grnTypeId)
    ? [{ value: grnTypeId, label: existingTypeName }, ...grnTypeOptions.options]
    : grnTypeOptions.options;
  // p7: a GRN's number never changes, so an edited Direct GRN offers only GRN Types of its number's
  // series (the server refuses others: GRN_TYPE_SERIES_CHANGE).
  const grnNumberSeries = isEdit ? seriesOfDocumentNo((existing.data as { grn_no?: string } | undefined)?.grn_no) : null;
  const grnTypeChoices = grnNumberSeries
    ? grnTypeChoicesAll.filter((o) => o.value === grnTypeId || [null, grnNumberSeries].includes(tryCategoryTokenFromText(o.label)))
    : grnTypeChoicesAll;

  const showForm = isEdit || mode === 'DIRECT' || (mode === 'PO' && step === 'build');
  const lessThanPending = lines.filter(
    (l) => l.pendingGrnQty != null && compareQty(l.grnQty, 0) > 0 && compareQty(l.grnQty, l.pendingGrnQty) < 0,
  );

  /* ── The PO item list — step 1 when creating, a dialog when adding to an edit ── */
  const pickerList = (
    <>
      <div className="row" style={{ padding: 'var(--sp-3) var(--sp-4)', gap: 'var(--sp-3)', flexWrap: 'wrap' }}>
        <div style={{ position: 'relative', flex: '1 1 280px', maxWidth: 460 }}>
          <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-400)' }} aria-hidden />
          <Input
            value={pSearch}
            onChange={(e) => setPSearch(e.target.value)}
            placeholder="Search by PO no., supplier or item…"
            style={{ paddingLeft: 36, height: 42, fontSize: 'var(--text-md)' }}
            aria-label="Search purchase order items"
          />
        </div>
        <Button variant={activeFilters > 0 ? 'secondary' : 'ghost'} icon={<SlidersHorizontal size={14} />}
                onClick={() => setMoreFilters((v) => !v)}>
          More filters{activeFilters > 0 ? ` (${activeFilters})` : ''}
        </Button>
        <div className="row grn-pick-actions">
          <Button variant="secondary" icon={<CheckSquare size={15} />}
                  disabled={!poRows.some((r) => canPick(r) && !picked.has(r.po_line_id))}
                  title="Tick every item in the list that can go on this GRN"
                  onClick={pickAllListed}>
            Select All
          </Button>
          <Button variant="ghost" icon={<X size={15} />} disabled={picked.size === 0} onClick={clearPicks}>
            Clear Selection
          </Button>
        </div>
      </div>
      {pickNote && (
        <div style={{ padding: '0 var(--sp-4)' }}>
          <HelpStrip tone={pickNote.tone}>{pickNote.text}</HelpStrip>
        </div>
      )}

      {moreFilters && (
        <div className="form-grid" style={{ padding: '0 var(--sp-4) var(--sp-3)' }}>
          <Field label="Supplier">
            <SupplierSelect
              value={pSupplierId} selectedName={pSupplierName} placeholder="Any supplier"
              onChange={(sid, s) => { setPSupplierId(sid); setPSupplierName(s?.supplier_name ?? ''); }}
            />
          </Field>
          <Field label="Indent type">
            <SearchSelect
              value={pPoTypeId} onChange={(v) => setPPoTypeId(v === null ? null : Number(v))}
              options={poTypeOptions.options} placeholder="Any type" emptyText="No Indent Types"
            />
          </Field>
          <Field label="PO date from"><Input type="date" value={pDateFrom} onChange={(e) => setPDateFrom(e.target.value)} /></Field>
          <Field label="PO date to"><Input type="date" value={pDateTo} onChange={(e) => setPDateTo(e.target.value)} /></Field>
          <Field label="Show">
            <SearchSelect
              value={pView}
              onChange={(v) => setPView((v as 'pending' | 'all') ?? 'pending')}
              options={[{ value: 'pending', label: 'Pending only' }, { value: 'all', label: 'All, including completed' }]}
            />
          </Field>
          {activeFilters > 0 && (
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <Button variant="ghost" size="sm" onClick={() => {
                setPSupplierId(null); setPSupplierName(''); setPPoTypeId(null); setPDateFrom(''); setPDateTo(''); setPView('pending');
              }}>Clear filters</Button>
            </div>
          )}
        </div>
      )}

      {poItems.isLoading ? (
        <LoadingBlock height={200} label="Loading purchase orders…" />
      ) : poItems.error ? (
        <ErrorState error={poItems.error} onRetry={() => void poItems.refetch()} />
      ) : poRows.length === 0 ? (
        <EmptyState
          icon={<FileText />}
          title={pTerm || activeFilters > 0 ? 'Nothing matches' : 'No material is pending'}
          message={pTerm || activeFilters > 0
            ? 'Try a different PO number, supplier or item, or clear the filters.'
            : 'Every issued purchase order has been fully received. If material came without a PO, use Direct GRN.'}
          action={pTerm || activeFilters > 0 ? (
            <Button variant="secondary" onClick={() => {
              setPSearch(''); setPSupplierId(null); setPSupplierName(''); setPPoTypeId(null); setPDateFrom(''); setPDateTo(''); setPView('pending');
            }}>Clear search and filters</Button>
          ) : undefined}
        />
      ) : (
        <div className="pick-wrap">
          <table className="pick-table grn-pick">
            <thead>
              <tr>
                <th style={{ width: 46 }} />
                <th>Purchase order / Item</th>
                <th className="right">Ordered</th>
                <th className="right">Already received</th>
                <th className="right">Pending to receive</th>
                <th className="right">Rate</th>
              </tr>
            </thead>
            <tbody>
              {poGroups.map((g) => {
                const head = g.rows[0]!;
                const state = groupState(picked, g.rows, poLineIdOf, canPick);
                const pickable = g.rows.some((r) => canPick(r) || picked.has(r.po_line_id));
                const otherSupplier = lockSupplierId != null && head.supplier_id !== lockSupplierId;
                return [
                  <tr key={`g${g.key}`} className={`pick-group ${pickable ? '' : 'is-blocked'}`}
                      tabIndex={0}
                      onClick={() => { if (pickable) pickPo(g.rows); else if (otherSupplier) explainOtherSupplier(head); }}
                      onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                        onToggle: pickable ? () => pickPo(g.rows) : undefined,
                        disabled: !pickable,
                      })}>
                    <td>
                      <TriCheck state={state} disabled={!pickable} onChange={() => pickPo(g.rows)}
                                label={`Select all pending items of PO ${head.po_no}`} />
                    </td>
                    <td colSpan={2}>
                      <span className="cell-code" style={{ fontSize: 'var(--text-md)' }}>{head.po_no}</span>
                      {/* PO numbers restart every 1 April: the year tells two Z/RM/00275 apart (picked by PO id). */}
                      {docFyOf(head) && <Badge tone="info" plain>FY {docFyOf(head)}</Badge>}
                      <span style={{ fontWeight: 400, color: 'var(--text-muted)', marginLeft: 10 }}>
                        {formatDate(head.po_date)} · {head.supplier_name}
                        {head.po_type_name ? ` · ${head.po_type_name}` : ''}
                      </span>
                      {otherSupplier && (
                        <span className="pick-reason">
                          Different supplier. One GRN is for one supplier ({lockSupplierName}). Make a separate GRN for this PO.
                        </span>
                      )}
                    </td>
                    <td colSpan={3} className="right" style={{ fontWeight: 400, color: 'var(--text-muted)' }}>
                      {!pickable ? 'Cannot be added'
                        : state === 'all' ? 'All pending items selected'
                          : state === 'some' ? 'Some items selected'
                            : `${count(g.rows.length)} item(s) — tick to take all`}
                    </td>
                  </tr>,
                  ...g.rows.map((r) => {
                    const on = picked.has(r.po_line_id);
                    const reason = on ? null : blockReason(r);
                    return (
                      <tr key={r.po_line_id}
                          className={`pick-line ${on ? 'is-picked' : ''} ${reason ? 'is-blocked' : ''}`}
                          tabIndex={0}
                          onClick={() => pickLine(r)}
                          onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                            onToggle: () => pickLine(r),
                            disabled: Boolean(reason),
                          })}>
                        <td style={{ paddingLeft: 26 }}>
                          <input type="checkbox" className="pick-check" checked={on} disabled={Boolean(reason)}
                                 aria-label={`Select ${r.item_code} from PO ${r.po_no}`}
                                 onChange={() => pickLine(r)} onClick={(e) => e.stopPropagation()} />
                        </td>
                        <td>
                          <div className="cell-code">{r.item_code}</div>
                          <div style={{ fontWeight: 600 }}>{r.item_description}</div>
                          {/* The different-supplier reason is already stated once on the PO row. */}
                          {reason && reason !== GRN_BLOCK.OTHER_SUPPLIER && <span className="pick-reason">{reason}</span>}
                        </td>
                        <td className="right num" data-label="Ordered">{qty(r.po_qty)} {text(r.uom_code)}</td>
                        <td className="right num" data-label="Already received" style={{ color: 'var(--text-muted)' }}>{qty(r.received_qty)}</td>
                        <td className="right num" data-label="Pending to receive" style={{ fontWeight: 700, color: 'var(--warning-700)' }}>
                          {qty(r.pending_grn_qty)} {text(r.uom_code)}
                        </td>
                        <td className="right num grn-pick-rate">{money(r.final_rate, 4)}</td>
                      </tr>
                    );
                  }),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
      {poRows.length >= 500 && (
        <div style={{ padding: 'var(--sp-3) var(--sp-4)', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', borderTop: '1px solid var(--border-subtle)' }}>
          Showing the first 500 pending items. Use the search box to find others.
        </div>
      )}
    </>
  );

  return (
    <>
      <PageHeader
        title={isEdit ? 'Edit GRN' : 'Receive Material (GRN)'}
        subtitle={
          isEdit ? 'Change what is needed, then save.'
            : mode === 'choose' ? 'First choose how this material came.'
              : mode === 'PO' ? 'Against Purchase Order — receive material that was ordered on a PO.'
                : 'Direct GRN — receive material that has no purchase order.'
        }
        breadcrumbs={[{ label: 'GRN', to: '/grn' }, { label: isEdit ? 'Edit' : 'Receive' }]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/grn')}>Cancel</Button>
            {showForm && (isPostedEdit ? (
              <Button variant="primary" size="sm" icon={<Save size={13} />}
                      disabled={save.isPending}
                      onClick={() => attemptSave(true)}>
                Save amendment
              </Button>
            ) : (
              <>
                <Button variant="secondary" size="sm" icon={<Save size={13} />}
                        disabled={save.isPending}
                        onClick={() => attemptSave(false)}>
                  Save draft
                </Button>
                {can('grn.approve') && (
                  <Button variant="primary" size="sm" icon={<Send size={13} />}
                          disabled={save.isPending}
                          onClick={() => attemptSave(true)}>
                    Post GRN
                  </Button>
                )}
              </>
            ))}
          </>
        }
      />

      {edit.changedElsewhere && <EditConflictNotice what="This GRN" onReload={edit.reload} />}

      {/* ── One entry point, two clearly explained ways ───────────────────────── */}
      {!isEdit && mode === 'choose' && (
        <>
          <HelpStrip>
            <strong>How did this material come?</strong> Choose one. You can come back and choose the other.
          </HelpStrip>
          <ChoiceCards
            onChoose={(k) => chooseMode(k as Mode)}
            choices={[
              {
                key: 'PO',
                title: 'Against Purchase Order',
                text: 'Use this when the material was ordered on a PO. You can receive one PO, many POs of the same supplier, or only some items.',
                icon: <ClipboardCheck size={28} />,
                go: 'Choose what arrived',
                note: poItems.isLoading ? 'Checking what is pending…'
                  : poItems.error ? 'Could not check what is pending.'
                    : poRows.length === 0 ? 'No material is pending on any purchase order right now.'
                      : `${count(poRows.length)} item(s) on ${count(poGroups.length)} purchase order(s) are pending.`,
              },
              {
                key: 'DIRECT',
                title: 'Direct GRN',
                text: 'Use this when material came without any purchase order. You choose the supplier and the items yourself.',
                icon: <PackagePlus size={28} />,
                go: 'Add items',
              },
            ]}
          />
        </>
      )}

      {!isEdit && mode !== 'choose' && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--sp-3)', marginBottom: 'var(--sp-2)' }}>
          <div className="grow">
            {/* The owner's four steps; the fourth, Print/View, is the GRN screen a save opens. */}
            <StepBar current={grnFormStep({ mode, selecting: onSelectStep, reviewing: review !== null, lineCount: lines.length })} />
          </div>
          <Button variant="ghost" size="sm" onClick={() => chooseMode('choose')} style={{ marginBottom: 'var(--sp-4)' }}>
            {mode === 'PO' ? 'Switch to Direct GRN or go back' : 'Switch to Against PO or go back'}
          </Button>
        </div>
      )}

      {/* ── Step 1 (Against PO): progressive supplier → PO → item selection ── */}
      {onSelectStep && (
        <>
          {/* Level 1: Choose a supplier */}
          {selectedSupplier === null ? (
            <>
              <HelpStrip>
                <strong>Step 1: Choose the supplier</strong> whose material has arrived.
                Once you pick a supplier, you will see their pending purchase orders and can tick what came.
              </HelpStrip>

              <Card>
                <div style={{ padding: 'var(--sp-3) var(--sp-4)', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div style={{ position: 'relative', maxWidth: 460 }}>
                    <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-400)' }} aria-hidden />
                    <Input
                      value={supplierSearch}
                      onChange={(e) => setSupplierSearch(e.target.value)}
                      placeholder="Search supplier by name, code, or PO number…"
                      style={{ paddingLeft: 36, height: 42, fontSize: 'var(--text-md)' }}
                      aria-label="Search suppliers with pending material"
                    />
                  </div>
                </div>

                {eligibleSuppliers.isLoading ? (
                  <LoadingBlock height={200} label="Loading suppliers with pending material…" />
                ) : eligibleSuppliers.error ? (
                  <ErrorState error={eligibleSuppliers.error} onRetry={() => void eligibleSuppliers.refetch()} />
                ) : (eligibleSuppliers.data ?? []).length === 0 ? (
                  <EmptyState
                    icon={<Truck />}
                    title={supplierSearchTerm ? 'No supplier matches' : 'No material is pending'}
                    message={supplierSearchTerm
                      ? 'Try a different supplier name, code, or PO number.'
                      : 'Every issued purchase order has been fully received. If material came without a PO, use Direct GRN.'}
                    action={supplierSearchTerm ? (
                      <Button variant="secondary" onClick={() => setSupplierSearch('')}>Clear search</Button>
                    ) : undefined}
                  />
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(300px, 100%), 1fr))', gap: 'var(--sp-3)', padding: 'var(--sp-3) var(--sp-4)' }}>
                    {(eligibleSuppliers.data ?? []).map((s) => (
                      <div
                        key={s.supplier_id}
                        role="button"
                        tabIndex={0}
                        onClick={() => selectSupplier(s)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectSupplier(s); } }}
                        style={{
                          border: '1px solid var(--border)', borderRadius: 'var(--radius-md)',
                          padding: 'var(--sp-3) var(--sp-4)', cursor: 'pointer',
                          transition: 'border-color 0.15s, box-shadow 0.15s',
                          background: 'var(--bg-surface)',
                        }}
                        className="grn-supplier-card"
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 'var(--sp-3)' }}>
                          <div style={{ width: 40, height: 40, borderRadius: 'var(--radius-sm)', background: 'var(--brand-50)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                            <Building size={20} style={{ color: 'var(--brand-600)' }} />
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 700, fontSize: 'var(--text-md)', lineHeight: 1.3 }}>{s.supplier_name}</div>
                            <div style={{ display: 'flex', gap: 'var(--sp-2)', flexWrap: 'wrap', marginTop: 2, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                              {s.supplier_code && <span>{s.supplier_code}</span>}
                              {s.supplier_city && (
                                <span style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                                  <MapPin size={10} /> {s.supplier_city}
                                </span>
                              )}
                            </div>
                          </div>
                          <ChevronRight size={18} style={{ color: 'var(--ink-300)', flexShrink: 0, marginTop: 4 }} />
                        </div>
                        <div style={{ display: 'flex', gap: 'var(--sp-4)', marginTop: 'var(--sp-3)', paddingTop: 'var(--sp-2)', borderTop: '1px solid var(--border-subtle)' }}>
                          <div>
                            <div style={{ fontSize: 'var(--text-2xl)', fontWeight: 700, color: 'var(--brand-600)', lineHeight: 1 }}>{s.open_po_count}</div>
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Open PO{s.open_po_count !== 1 ? 's' : ''}</div>
                          </div>
                          <div>
                            <div style={{ fontSize: 'var(--text-2xl)', fontWeight: 700, color: 'var(--warning-700)', lineHeight: 1 }}>{s.pending_item_count}</div>
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Pending item{s.pending_item_count !== 1 ? 's' : ''}</div>
                          </div>
                          <div>
                            <div style={{ fontSize: 'var(--text-2xl)', fontWeight: 700, lineHeight: 1 }}>{qty(s.total_pending_qty)}</div>
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Pending qty</div>
                          </div>
                        </div>
                        {s.open_po_nos && (
                          <div style={{ marginTop: 'var(--sp-2)', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                            PO: {s.open_po_nos}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </>
          ) : (
            /* Level 2 & 3: PO items for the selected supplier — collapsible PO cards with item checkboxes */
            <>
              <HelpStrip>
                <strong>Tick what has arrived</strong> from <strong>{selectedSupplier.supplier_name}</strong>.
                Tick a purchase order to take all of its pending items, or tick single items.
              </HelpStrip>

              {/* Active supplier banner */}
              <div style={{
                display: 'flex', alignItems: 'center', gap: 'var(--sp-3)', flexWrap: 'wrap',
                padding: 'var(--sp-3) var(--sp-4)', marginBottom: 'var(--sp-3)',
                background: 'var(--brand-50)', border: '1px solid var(--brand-200)',
                borderRadius: 'var(--radius-sm)',
              }}>
                <Building size={16} style={{ color: 'var(--brand-600)', flexShrink: 0 }} />
                <div style={{ flex: 1 }}>
                  <span style={{ fontWeight: 700, fontSize: 'var(--text-md)' }}>{selectedSupplier.supplier_name}</span>
                  {selectedSupplier.supplier_code && (
                    <span style={{ marginLeft: 8, color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>{selectedSupplier.supplier_code}</span>
                  )}
                  {selectedSupplier.supplier_city && (
                    <span style={{ marginLeft: 8, color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>· {selectedSupplier.supplier_city}</span>
                  )}
                </div>
                <Button variant="secondary" size="sm" icon={<ArrowLeft size={13} />} onClick={changeSupplier}>
                  Change supplier
                </Button>
              </div>

              <Card>
                {/* Search bar within this supplier's POs */}
                <div className="row" style={{ padding: 'var(--sp-3) var(--sp-4)', gap: 'var(--sp-3)', flexWrap: 'wrap', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div style={{ position: 'relative', flex: '1 1 280px', maxWidth: 460 }}>
                    <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-400)' }} aria-hidden />
                    <Input
                      value={pSearch}
                      onChange={(e) => setPSearch(e.target.value)}
                      placeholder="Search by PO no. or item…"
                      style={{ paddingLeft: 36, paddingRight: pSearch ? 36 : 12, height: 42, fontSize: 'var(--text-md)' }}
                      aria-label="Search purchase order items"
                    />
                    {pSearch && (
                      <button
                        type="button"
                        onClick={() => setPSearch('')}
                        style={{
                          position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)',
                          background: 'none', border: 'none', cursor: 'pointer', padding: 4,
                          color: 'var(--ink-400)', display: 'flex', alignItems: 'center', justifyContent: 'center',
                        }}
                        title="Clear search text"
                      >
                        <X size={15} />
                      </button>
                    )}
                  </div>
                  <div className="row grn-pick-actions">
                    <Button variant="secondary" icon={<CheckSquare size={15} />}
                            disabled={!poRows.some((r) => canPick(r) && !picked.has(r.po_line_id))}
                            title="Tick every item in the list that can go on this GRN"
                            onClick={pickAllListed}>
                      Select All
                    </Button>
                    <Button variant="ghost" icon={<X size={15} />} disabled={picked.size === 0} onClick={clearPicks} title="Clear all selected items">
                      Clear Selection
                    </Button>
                    <Button variant="ghost" size="sm" icon={<ChevronsUpDown size={14} />} onClick={toggleAllPos}>
                      {allPosExpanded ? 'Collapse' : 'Expand'}
                    </Button>
                  </div>
                </div>

                {/* Selected items review drawer across repeated searches (Feature B) */}
                {picked.size > 0 && (
                  <div style={{
                    margin: 'var(--sp-2) var(--sp-4)', padding: 'var(--sp-2) var(--sp-3)',
                    background: 'var(--bg-inset)', border: '1px solid var(--brand-200)',
                    borderRadius: 'var(--radius-sm)',
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <CheckSquare size={15} style={{ color: 'var(--brand-600)' }} />
                        <span style={{ fontSize: 'var(--text-sm)', fontWeight: 600 }}>
                          {picked.size} item{picked.size !== 1 ? 's' : ''} selected across searches
                        </span>
                        <Button variant="ghost" size="xs" onClick={() => setShowPickedReview((v) => !v)}>
                          {showPickedReview ? 'Hide details' : 'Review selections'}
                        </Button>
                      </div>
                      <Button variant="ghost" size="xs" onClick={clearPicks} style={{ color: 'var(--danger-700)' }}>
                        Clear all ({picked.size})
                      </Button>
                    </div>
                    {showPickedReview && (
                      <div style={{ marginTop: 'var(--sp-2)', display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {[...picked.values()].map((r) => (
                          <div
                            key={r.po_line_id}
                            style={{
                              display: 'inline-flex', alignItems: 'center', gap: 6,
                              padding: '2px 8px', background: 'var(--bg-surface)',
                              border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)',
                              fontSize: 'var(--text-xs)',
                            }}
                          >
                            <span style={{ fontWeight: 700 }}>{r.item_code}</span>
                            <span style={{ color: 'var(--text-muted)' }}>({r.po_no})</span>
                            <span style={{ color: 'var(--warning-700)', fontWeight: 600 }}>{qty(r.pending_grn_qty)}</span>
                            <button
                              type="button"
                              onClick={() => pickLine(r)}
                              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, color: 'var(--danger-600)', display: 'flex', alignItems: 'center' }}
                              title={`Remove ${r.item_code} from selection`}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {pickNote && (
                  <div style={{ padding: '0 var(--sp-4) var(--sp-2)' }}>
                    <HelpStrip tone={pickNote.tone}>{pickNote.text}</HelpStrip>
                  </div>
                )}

                {poItems.isLoading ? (
                  <LoadingBlock height={200} label="Loading purchase order items…" />
                ) : poItems.error ? (
                  <ErrorState error={poItems.error} onRetry={() => void poItems.refetch()} />
                ) : poRows.length === 0 ? (
                  <EmptyState
                    icon={<FileText />}
                    title={pTerm ? 'Nothing matches' : 'No material is pending'}
                    message={pTerm
                      ? 'Try a different PO number or item name.'
                      : `Every purchase order from ${selectedSupplier.supplier_name} has been fully received.`}
                    action={pTerm ? (
                      <Button variant="secondary" onClick={() => setPSearch('')}>Clear search</Button>
                    ) : undefined}
                  />
                ) : (
                  <div style={{ padding: 'var(--sp-2) 0' }}>
                    {poSummaryGroups.map((g) => {
                      const isSearching = Boolean(pTerm);
                      const isOpen = isSearching || expandedPoIds.has(g.poId);
                      const state = groupState(picked, g.rows, poLineIdOf, canPick);
                      const pickable = g.rows.some((r) => canPick(r) || picked.has(r.po_line_id));
                      return (
                        <div key={g.poId} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                          {/* Collapsible PO header */}
                          <div
                            role="button"
                            tabIndex={0}
                            onClick={() => togglePoGroup(g.poId)}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePoGroup(g.poId); } }}
                            style={{
                              display: 'flex', alignItems: 'center', gap: 'var(--sp-2)',
                              padding: 'var(--sp-3) var(--sp-4)', cursor: 'pointer',
                              background: isOpen ? 'var(--bg-inset)' : 'transparent',
                              transition: 'background 0.15s',
                            }}
                          >
                            <div onClick={(e) => e.stopPropagation()} style={{ flexShrink: 0 }}>
                              <TriCheck state={state} disabled={!pickable} onChange={() => pickPo(g.rows)}
                                        label={`Select all pending items of PO ${g.poNo}`} />
                            </div>
                            {isOpen
                              ? <ChevronDown size={16} style={{ color: 'var(--ink-400)', flexShrink: 0 }} />
                              : <ChevronRight size={16} style={{ color: 'var(--ink-400)', flexShrink: 0 }} />
                            }
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                                <span className="cell-code" style={{ fontSize: 'var(--text-md)' }}>{g.poNo}</span>
                                {/* PO numbers restart every 1 April: the year tells two Z/RM/00275 apart (picked by PO id). */}
                                {docFyOf(g.rows[0]!) && <Badge tone="info" plain>FY {docFyOf(g.rows[0]!)}</Badge>}
                                <span style={{ fontWeight: 400, color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                                  {formatDate(g.poDate)} · {g.supplierName}
                                  {g.poTypeName ? ` · ${g.poTypeName}` : ''}
                                </span>
                              </div>
                              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                                {count(g.itemCount)} item(s) ·{' '}
                                <span style={{ fontWeight: 700, color: 'var(--warning-700)' }}>{qty(g.totalPendingQty)}</span> pending
                                {state === 'all' ? ' · All selected' : state === 'some' ? ' · Some selected' : ''}
                              </div>
                            </div>
                          </div>

                          {/* Expanded item rows with checkboxes */}
                          {isOpen && (
                            <div style={{ padding: '0 var(--sp-4) var(--sp-3)', paddingLeft: 'calc(var(--sp-4) + 52px)' }}>
                              <div className="table-wrap" style={{ maxHeight: '55vh' }}>
                                <table className="table table-compact" style={{ width: '100%' }}>
                                <thead>
                                  <tr>
                                    <th style={{ width: 36 }} />
                                    <th>Item</th>
                                    <th className="right">Ordered</th>
                                    <th className="right">Already received</th>
                                    <th className="right">Pending</th>
                                    <th className="right">Rate</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {g.rows.map((r) => {
                                    const on = picked.has(r.po_line_id);
                                    const reason = on ? null : blockReason(r);
                                    return (
                                      <tr key={r.po_line_id}
                                          className={`pick-line ${on ? 'is-picked' : reason ? 'is-blocked' : ''}`}
                                          style={{ cursor: reason ? 'default' : 'pointer' }}
                                          tabIndex={0}
                                          onClick={() => pickLine(r)}
                                          onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                                            onToggle: () => pickLine(r),
                                            disabled: Boolean(reason),
                                          })}>
                                        <td>
                                          <input type="checkbox" className="pick-check" checked={on} disabled={Boolean(reason)}
                                                 aria-label={`Select ${r.item_code} from PO ${r.po_no}`}
                                                 onChange={() => pickLine(r)} onClick={(e) => e.stopPropagation()} />
                                        </td>
                                        <td>
                                          <div className="cell-code">{r.item_code}</div>
                                          <div style={{ fontWeight: 600 }}>{r.item_description}</div>
                                          {reason && reason !== GRN_BLOCK.OTHER_SUPPLIER && <span className="pick-reason">{reason}</span>}
                                        </td>
                                        <td className="right num">{qty(r.po_qty)} {text(r.uom_code)}</td>
                                        <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(r.received_qty)}</td>
                                        <td className="right num" style={{ fontWeight: 700, color: 'var(--warning-700)' }}>
                                          {qty(r.pending_grn_qty)} {text(r.uom_code)}
                                        </td>
                                        <td className="right num" style={{ color: 'var(--text-muted)' }}>{money(r.final_rate, 4)}</td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                {poRows.length >= 500 && (
                  <div style={{ padding: 'var(--sp-3) var(--sp-4)', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', borderTop: '1px solid var(--border-subtle)' }}>
                    Showing the first 500 pending items. Use the search box to find others.
                  </div>
                )}
              </Card>

              {/* Level 4: Selected items review — selection bar */}
              <SelectionBar
                empty={picked.size === 0}
                text={grnSelectionText(picked)}
                sub={picked.size === 0
                  ? 'Tick a purchase order, or tick items, to continue.'
                  : `Supplier: ${selectedSupplier.supplier_name} · PO: ${pickedPoNos.join(', ')}`}
              >
                {picked.size > 0 && (
                  <Button variant="ghost" icon={<X size={14} />} onClick={clearPicks}>Clear Selection</Button>
                )}
                <Button variant="primary" size="lg" disabled={picked.size === 0} iconRight={<ArrowRight size={16} />}
                        onClick={continueWithPicks}>
                  Continue
                </Button>
              </SelectionBar>
            </>
          )}
        </>
      )}

      {showForm && (
        <div onKeyDown={handleFormKeyDown}>
      {!isEdit && mode === 'PO' && (
        <div className="row" style={{ gap: 8, marginBottom: 'var(--sp-4)', padding: 'var(--sp-3) var(--sp-4)', background: 'var(--bg-inset)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', flexWrap: 'wrap' }}>
          <ClipboardCheck size={16} style={{ color: 'var(--brand-500)', flexShrink: 0 }} />
          <span style={{ fontSize: 'var(--text-md)' }}>
            <strong>{count(lines.length)}</strong> item(s) from <strong>{count(distinctPoNos.length)}</strong> PO(s):{' '}
            {distinctPoNos.join(', ') || '—'}
          </span>
          <Button variant="secondary" size="sm" icon={<ArrowLeft size={13} />} onClick={() => setStep('select')} style={{ marginLeft: 'auto' }}>
            Change items
          </Button>
        </div>
      )}

      {supplierMismatch && (
        <HelpStrip tone="danger">
          <strong>More than one supplier:</strong> {distinctSuppliers.map(([, n]) => n).join(', ')}.
          One GRN is for one supplier — remove the other supplier’s items, or save them as a separate GRN.
        </HelpStrip>
      )}

      {/* ── Basic details ─────────────────────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader title="Receipt details" subtitle="The GRN number is given by the system when you save" />
        <CardBody>
          <div className="form-grid">
            <Field label="GRN No.">
              <Input value={isEdit ? text((existing.data as { grn_no?: string } | undefined)?.grn_no) : 'Auto-generated on save'} disabled />
            </Field>
            <Field label="GRN date" required error={errors.grnDate}>
              <Input type="date" value={grnDate} max={today()} invalid={Boolean(errors.grnDate)}
                     onChange={(e) => setGrnDate(e.target.value)}
                     title="Goods cannot be received in the future — backdating for late paperwork is fine" />
            </Field>
            {mode === 'PO' ? (
              <Field label="GRN type" hint="Inherited from the purchase orders' Indent Type series, set when saved">
                <Input
                  value={text((isEdit ? existingTypeName : grnTypeChoices.find((o) => o.value === grnTypeId)?.label) ?? null)}
                  disabled
                />
              </Field>
            ) : (
              <Field label="GRN type">
                <SearchSelect
                  value={grnTypeId} onChange={(v) => {
                    grnTypeManualRef.current = true;
                    setGrnTypeId(v === null ? null : Number(v));
                  }}
                  options={grnTypeChoices} placeholder="Select GRN type…" emptyText="No GRN types found. Ask your administrator to set up the GRN types."
                />
              </Field>
            )}

            {mode === 'PO' ? (
              <>
                <Field label="PO No.">
                  <Input value={distinctPoNos.length === 0 ? '—' : distinctPoNos.join(', ')} disabled title={distinctPoNos.join(', ')} />
                </Field>
                <Field label="Indent type">
                  <Input value={distinctPoTypeNames.length === 0 ? '—' : distinctPoTypeNames.join(', ')} disabled />
                </Field>
                <Field label="Supplier">
                  <Input value={distinctSuppliers.length === 1 ? distinctSuppliers[0]![1] : distinctSuppliers.length > 1 ? 'More than one — see above' : '—'} disabled />
                </Field>
              </>
            ) : (
              <Field label="Supplier" required error={errors.supplierId}
                     hint={isPostedEdit ? 'Already posted for this supplier — it cannot be changed on edit.' : undefined}>
                <SupplierSelect
                  value={directSupplierId} selectedName={directSupplier?.supplier_name}
                  invalid={Boolean(errors.supplierId)} disabled={isPostedEdit} verifiedOnly
                  onChange={(sid, s) => { setDirectSupplierId(sid); setDirectSupplier(s); }}
                />
              </Field>
            )}

            <Field label="Bill / Invoice No.">
              <Input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} placeholder="Number on the supplier's bill" />
            </Field>
            <Field label="Bill / Invoice date">
              <Input type="date" value={invoiceDate} max={today()} onChange={(e) => setInvoiceDate(e.target.value)} />
            </Field>
            <Field label="Challan No.">
              <Input value={challanNo} onChange={(e) => setChallanNo(e.target.value)} />
            </Field>
            <Field label="Challan date">
              <Input type="date" value={challanDate} max={today()} onChange={(e) => setChallanDate(e.target.value)} />
            </Field>
            <Field label="Received By (Employee)" error={errors.receivedByUserId}
                   hint={isEdit && receivedByUserId == null ? 'Not recorded on this GRN. Saving keeps it so unless you choose an employee.' : undefined}>
              <RequesterSelect
                value={receivedByUserId} selectedName={receivedByName}
                invalid={Boolean(errors.receivedByUserId)}
                onChange={(uid, u) => { setReceivedByUserId(uid); setReceivedByName(u?.employeeName ?? null); }}
              />
            </Field>
            <Field label="Requested By" hint="Original requester or indenter for this material">
              <RequesterSelect
                value={requesterUserId} selectedName={requesterName}
                onChange={(uid, u) => { setRequesterUserId(uid); setRequesterName(u?.employeeName ?? null); }}
              />
            </Field>
          </div>

          {mode === 'DIRECT' && directSupplier && (directSupplier.city || directSupplier.gst_no) && (
            <div style={{ marginTop: 'var(--sp-3)', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              {[directSupplier.city, directSupplier.state].filter(Boolean).join(', ')}
              {directSupplier.gst_no ? ` · GST ${directSupplier.gst_no}` : ''}
            </div>
          )}
        </CardBody>
      </Card>

      {/* ── Transport details — optional, so folded away until wanted ───────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader
          icon={<Truck size={15} />} title="Transport details"
          subtitle="Not required. Fill in what is on the delivery paper."
          actions={
            <Button variant="ghost" size="sm" icon={transportOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    onClick={() => setTransportOpen((v) => !v)}>
              {transportOpen ? 'Hide' : 'Add transport details'}
            </Button>
          }
        />
        {transportOpen && (
          <CardBody>
            <div className="form-grid">
              <Field label="Transporter"><Input value={transporterName} onChange={(e) => setTransporterName(e.target.value)} /></Field>
              <Field label="Vehicle No."><Input value={vehicleNo} onChange={(e) => setVehicleNo(e.target.value)} /></Field>
              <Field label="Driver name"><Input value={driverName} onChange={(e) => setDriverName(e.target.value)} /></Field>
              <Field label="L.R. No."><Input value={lrNo} onChange={(e) => setLrNo(e.target.value)} /></Field>
              <Field label="L.R. date"><Input type="date" value={lrDate} max={today()} onChange={(e) => setLrDate(e.target.value)} /></Field>
            </div>
          </CardBody>
        )}
      </Card>

      {/* ── Lines ─────────────────────────────────────────────────────────── */}
      <Card>
        <CardHeader
          title="Items received"
          subtitle={lines.length > 0
            ? `${lines.length} item(s) · ${qty(totals.qty)} received. Enter the quantity that actually came.`
            : 'Add items below'}
          actions={
            mode === 'PO' ? (
              // A posted GRN takes new lines too (received at once on save, owner 5-Dec-2026 amendments).
              isEdit ? (
                <Button variant="secondary" size="sm" icon={<ListPlus size={14} />} onClick={() => { clearPicks(); setPickerOpen(true); }}>
                  Add PO items
                </Button>
              ) : undefined
            ) : (
              <div style={{ width: 320 }}>
                <ItemSelect
                  value={null}
                  placeholder="Search item to add…"
                  onChange={(itemId) => { if (itemId != null) void addDirectItem(itemId); }}
                />
              </div>
            )
          }
        />
        <CardBody flush>
          {errors.lines && (
            <div role="alert" style={{ padding: 'var(--sp-3) var(--sp-4)', background: 'var(--danger-50)', color: 'var(--danger-700)', fontSize: 'var(--text-md)', borderBottom: '1px solid var(--danger-100)' }}>
              {errors.lines}
            </div>
          )}

          {lines.length === 0 ? (
            <EmptyState
              icon={mode === 'PO' ? <ListPlus /> : <PackagePlus />}
              title="No items yet"
              message={mode === 'PO' ? 'Go back and tick the items that have arrived.' : 'Search an item above to add it.'}
              action={mode === 'PO' && !isEdit
                ? <Button variant="primary" icon={<ArrowLeft size={14} />} onClick={() => setStep('select')}>Choose items</Button>
                : undefined}
            />
          ) : (
            <div className="table-wrap" style={{ maxHeight: '68vh' }}>
              <table className="table table-compact grn-lines">
                <thead>
                  <tr>
                    <th style={{ width: 34 }}>#</th>
                    {mode === 'PO' && <th style={{ minWidth: 130 }}>PO No</th>}
                    <th style={{ minWidth: 220 }}>Item</th>
                    <th className="right" style={{ width: 90 }}>Ordered</th>
                    <th className="right" style={{ width: 100 }}>Already received</th>
                    <th className="right" style={{ width: 90 }}>Pending</th>
                    <th className="right" style={{ width: 110 }}>Bill Qty</th>
                    <th className="right" style={{ width: 120 }}>Received Qty *</th>
                    <th className="right" style={{ width: 110 }}>Rate</th>
                    <th className="right" style={{ width: 110 }}>Amount</th>
                    <th className="center" style={{ width: 95 }} title="Check to send line to Quality Inspection queue">QC Required</th>
                    <th style={{ width: 130 }} />
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, idx) => {
                    const over = l.pendingGrnQty != null && compareQty(l.grnQty, l.pendingGrnQty) > 0;
                    const open = openDetails.has(l.uid);
                    const colCount = mode === 'PO' ? 12 : 11;
                    return [
                      <tr key={l.uid}>
                        <td className="cell-muted num grn-cell-index">{idx + 1}</td>
                        {mode === 'PO' && (
                          <td className="grn-cell-wide" data-label="PO No">
                            <div className="cell-code">{text(l.poNo)}</div>
                            {l.poFinancialYear && <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>FY {l.poFinancialYear}</div>}
                            {l.indentNo && <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>Indent {l.indentNo}</div>}
                          </td>
                        )}
                        <td className="grn-cell-wide" data-label={`Item ${idx + 1}`}>
                          <div className="row" style={{ gap: 4 }}>
                            <span className="cell-code">{l.itemCode}</span>
                            {l.itemId != null && (
                              <Button variant="ghost" size="sm" title="Item history" icon={<History size={13} />}
                                      onClick={() => setHistoryItemId(l.itemId)} />
                            )}
                          </div>
                          <div className="cell-wrap cell-strong">{l.itemDescription}</div>
                          <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}
                               title={l.mlnNo ? 'Assigned when this line was posted — never reissued' : 'MLN is issued automatically when this GRN is posted'}>
                            MLN: {l.mlnNo ?? 'given when posted'}
                          </div>
                        </td>
                        <td className={`right num cell-muted ${l.orderQty == null ? 'grn-cell-none' : ''}`} data-label="Ordered">
                          {l.orderQty != null ? `${qty(l.orderQty)} ${text(l.uomCode)}` : '—'}
                        </td>
                        <td className={`right num cell-muted ${l.previouslyReceivedQty == null ? 'grn-cell-none' : ''}`} data-label="Already received">
                          {l.previouslyReceivedQty != null ? qty(l.previouslyReceivedQty) : '—'}
                        </td>
                        <td className={`right num ${l.pendingGrnQty == null ? 'grn-cell-none' : ''}`} data-label="Pending"
                            style={{ fontWeight: 700, color: 'var(--warning-700)' }}>
                          {l.pendingGrnQty != null ? `${qty(l.pendingGrnQty)} ${text(l.uomCode)}` : '—'}
                        </td>
                        <td data-label="Bill Qty">
                          <QtyInput className="input-sm" value={l.invoiceQty}
                                    placeholder="0" aria-label={`Bill quantity for ${l.itemCode}`}
                                    onChange={(e) => updateLine(l.uid, { invoiceQty: e.target.value })} />
                        </td>
                        <td data-label={`Received Qty *${l.uomCode ? ` (${l.uomCode})` : ''}`}>
                          <QtyInput
                            className="input-sm" value={l.grnQty} placeholder="0"
                            invalid={Boolean(errors[`lines.${idx}.grnQty`])}
                            integerOnly={isIntegerUom(l.itemUnit)}
                            disabled={l.qtyLocked && !mayAdjustPosted}
                            aria-label={`Received quantity for ${l.itemCode}`}
                            title={l.qtyLocked && mayAdjustPosted
                              ? `Issued against a Requisition: you may correct it (amendment), but not below ${qty(l.lotIssuedQty ?? '0')} already issued from its lot`
                              : l.qtyLocked
                              ? 'Already issued against a Requisition — the received quantity can no longer be corrected'
                              : l.pendingGrnQty != null ? `${qty(l.pendingGrnQty)} pending; more asks you to confirm the excess` : undefined}
                            // Custom label quantities were split from the old quantity: they no longer add up,
                            // and the server refused the save. They go back to an equal split (lines F13).
                            onChange={(e) => updateLine(l.uid, {
                              grnQty: e.target.value,
                              ...(l.labelAllocations?.length && e.target.value !== l.grnQty ? { labelAllocations: undefined } : {}),
                            })}
                          />
                          {l.qtyLocked && (
                            <div className="row" style={{ gap: 3, marginTop: 3, fontSize: '10px', color: 'var(--text-faint)', fontWeight: 600 }}>
                              <Lock size={10} /> Requisitioned{mayAdjustPosted && Number(l.lotIssuedQty ?? 0) > 0 ? ` · ${qty(l.lotIssuedQty)} issued from lot` : ''}
                            </div>
                          )}
                          {over && (
                            <div role="status" className="row" style={{ gap: 3, marginTop: 3, fontSize: '11px', color: 'var(--warning-700)', fontWeight: 600 }}>
                              <AlertTriangle size={11} /> {excessWarning(excessOf(l.grnQty, l.pendingGrnQty)!, l.pendingGrnQty!, 'po')}
                            </div>
                          )}
                        </td>
                        <td data-label="Rate">
                          {mode === 'DIRECT' ? (
                            <Input numeric type="number" step="0.0001" min="0" className="input-sm" value={l.rate}
                                   aria-label={`Rate for ${l.itemCode}`}
                                   onChange={(e) => updateLine(l.uid, { rate: e.target.value })} />
                          ) : (
                            <>
                              <span className="cell-muted num" style={{ display: 'block', textAlign: 'right' }}>{money(l.rate, 4)}</span>
                              {Number(l.discountPct ?? 0) > 0 && (
                                <span className="cell-muted" style={{ display: 'block', textAlign: 'right', fontSize: 10 }}>
                                  after {Number(l.discountPct)}% disc
                                </span>
                              )}
                            </>
                          )}
                        </td>
                        <td className="right num cell-strong" data-label="Amount">
                          <div>{money(amountOf(l))}</div>
                          {Number(l.gstPct ?? 0) > 0 && (
                            <div className="cell-muted" style={{ fontSize: 10, fontWeight: 400 }}>
                              incl. {Number(l.gstPct)}% GST
                            </div>
                          )}
                        </td>
                        <td className="center" data-label="QC Required" style={{ textAlign: 'center' }}
                            title={qcViewOf(l).hint}>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: qcViewOf(l).editable ? 'pointer' : 'not-allowed', fontSize: 'var(--text-xs)' }}>
                            <input
                              type="checkbox"
                              checked={l.qcRequired}
                              disabled={!qcViewOf(l).editable}
                              aria-label={`QC Required for ${l.itemCode}`}
                              data-item-qc={l.itemQcRequired ? 'yes' : 'no'}
                              onChange={(e) => setLineQc(l, e.target.checked)}
                              style={{ cursor: qcViewOf(l).editable ? 'pointer' : 'not-allowed', width: 16, height: 16 }}
                            />
                            <span style={{ fontWeight: l.qcRequired ? 600 : 400, color: l.qcRequired || qcViewOf(l).waiver ? 'var(--warning-700)' : 'var(--text-muted)' }}>
                              {l.qcRequired ? 'QC' : qcViewOf(l).waiver ? 'Waived' : 'Direct'}
                            </span>
                          </label>
                          <div className="cell-muted" style={{ fontSize: 10, lineHeight: 1.2 }}>
                            {l.itemQcRequired ? 'Item Master: QC' : 'Item Master: no QC'}
                          </div>
                          {errors[`lines.${idx}.qcRequired`] && (
                            <div style={{ fontSize: 10, color: 'var(--danger-700)' }}>Reason needed</div>
                          )}
                        </td>
                        <td className="right grn-cell-actions">
                          <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }}>
                            <Button variant="ghost" size="sm" onClick={() => toggleDetails(l.uid)}
                                    icon={open ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                                    title="Batch, packing, labels, location and remark">
                              {open ? 'Less' : hasDetails(l) ? 'Details ✓' : 'More'}
                            </Button>
                            <Button
                              variant="ghost" size="sm" disabled={l.id != null && !mayRemovePosted}
                              title={l.id != null
                                ? (mayRemovePosted
                                  ? `Remove ${l.itemCode} from this posted GRN (its stock is reversed when you save)`
                                  : 'Already posted — it cannot be removed')
                                : `Remove ${l.itemCode}`}
                              onClick={() => removeLine(l.uid)}
                            >
                              <X size={14} style={{ color: l.id != null && !mayRemovePosted ? 'var(--text-faint)' : 'var(--danger-600)' }} />
                            </Button>
                          </div>
                        </td>
                      </tr>,
                      open && (
                        <tr key={`${l.uid}-d`} className="grn-line-details">
                          <td colSpan={colCount} style={{ background: 'var(--bg-inset)' }}>
                            <div className="form-grid" style={{ padding: 'var(--sp-2) 0' }}>
                              <Field label="Batch No"><Input className="input-sm" value={l.batchNo} onChange={(e) => updateLine(l.uid, { batchNo: e.target.value })} /></Field>
                              <Field label="No. of packages"><Input className="input-sm" placeholder="e.g. 10 or 10 BOXES" maxLength={120} value={l.packageCount} onChange={(e) => updateLine(l.uid, { packageCount: e.target.value })} /></Field>
                              <Field label="Packing type">
                                <SearchSelect
                                  value={l.packingType || null}
                                  onChange={(v) => updateLine(l.uid, { packingType: v == null ? '' : String(v) })}
                                  options={packingTypeChoices}
                                  placeholder="—" emptyText="None set up. Add in Master → Supporting Masters."
                                />
                              </Field>
                              <Field label="Expiry date"><Input type="date" className="input-sm" value={l.expiryDate} onChange={(e) => updateLine(l.uid, { expiryDate: e.target.value })} /></Field>
                              <Field label="No. of labels">
                                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                                  <Input numeric type="number" min="0" max="500" step="1" className="input-sm" value={l.labelCount} onChange={(e) => updateLine(l.uid, { labelCount: e.target.value })} />
                                  <Button
                                    variant={l.labelAllocations && l.labelAllocations.length > 0 ? 'secondary' : 'ghost'}
                                    size="xs"
                                    icon={<Tag size={12} />}
                                    onClick={() => setLabelModalLineUid(l.uid)}
                                    title="Configure quantity per label"
                                  >
                                    {l.labelAllocations && l.labelAllocations.length > 0 ? `Custom (${l.labelAllocations.length})` : 'Allocate'}
                                  </Button>
                                </div>
                              </Field>
                              <Field label="Qty per label">
                                <div style={{ padding: '6px 8px', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', fontWeight: 500, minHeight: 32, display: 'flex', alignItems: 'center' }}>
                                  {l.labelAllocations && l.labelAllocations.length > 0
                                    ? 'Custom allocated'
                                    : Number(l.labelCount) > 0 && Number(l.grnQty) > 0
                                      ? (Number(l.grnQty) / Number(l.labelCount)).toFixed(2)
                                      : '—'}
                                </div>
                              </Field>
                              <Field label="Location">
                                <SearchSelect
                                  value={l.location || null}
                                  onChange={(v) => updateLine(l.uid, { location: v == null ? '' : String(v) })}
                                  options={locationChoices}
                                  placeholder="—" emptyText="None set up. Add in Master → Supporting Masters."
                                />
                              </Field>
                              <Field label="Remark"><Input className="input-sm" value={l.remarks} onChange={(e) => updateLine(l.uid, { remarks: e.target.value })} /></Field>
                              <Field label="Quality Check" hint={qcViewOf(l).hint}>
                                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: qcViewOf(l).editable ? 'pointer' : 'not-allowed', paddingTop: 6 }}>
                                  <input
                                    type="checkbox"
                                    checked={l.qcRequired}
                                    disabled={!qcViewOf(l).editable}
                                    onChange={(e) => setLineQc(l, e.target.checked)}
                                    style={{ cursor: qcViewOf(l).editable ? 'pointer' : 'not-allowed', width: 16, height: 16 }}
                                  />
                                  <span style={{ fontSize: 'var(--text-sm)', fontWeight: 500 }}>
                                    QC Required (Hold line for inspection before stock inward)
                                  </span>
                                </label>
                              </Field>
                              {qcViewOf(l).waiver && (
                                <Field label="Reason for receiving without QC (optional)" error={errors[`lines.${idx}.qcRequired`]}
                                       hint="Optional — if entered, kept on the line and in the audit trail.">
                                  <Input className="input-sm" value={l.qcOverrideReason} maxLength={300}
                                         aria-label={`Reason for receiving ${l.itemCode} without QC`}
                                         onChange={(e) => updateLine(l.uid, { qcOverrideReason: e.target.value })} />
                                </Field>
                              )}
                              {l.requestedByName && (
                                <Field label="Requested By (indent)">
                                  <Input className="input-sm" value={l.requestedByName} disabled />
                                </Field>
                              )}
                            </div>
                          </td>
                        </tr>
                      ),
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>

      {/* Owner 5-Dec-2026: posted lines marked for removal (Undo until saved), and lines removed earlier. */}
      {removedLines.length > 0 && (
        <HelpStrip tone="warning">
          <strong>{count(removedLines.length)} posted line(s) will be removed when you save:</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            {removedLines.map((l) => (
              <li key={l.uid} style={{ marginBottom: 2 }}>
                <span style={{ textDecoration: 'line-through' }}><strong>{l.itemCode}</strong> {l.itemDescription} · {qty(l.grnQty)} received</span>
                {' '}· {Number(l.lineStockQty ?? 0) > 0 ? `${qty(l.lineStockQty)} taken back out of stock` : 'nothing in stock to take back'}
                {l.mlnNo ? ` · lot ${l.mlnNo} kept at 0` : ''}
                {' '}<Button variant="ghost" size="sm" onClick={() => undoRemove(l.uid)}>Undo</Button>
              </li>
            ))}
          </ul>
        </HelpStrip>
      )}
      {voidedLines.length > 0 && (
        <HelpStrip>
          <strong>Removed earlier:</strong>{' '}
          {voidedLines.map((v) => `${v.itemCode}${v.mlnNo ? ` (lot ${v.mlnNo})` : ''}${v.when ? ` on ${formatDate(v.when)}` : ''}${v.by ? ` by ${v.by}` : ''}${v.reason ? `: ${v.reason}` : ''}`).join(' · ')}
        </HelpStrip>
      )}

      {lines.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 'var(--sp-3)', marginTop: 'var(--sp-4)' }}>
          <StatTile label="Total Bill Qty" value={qty(totals.invoiceQty)} />
          <StatTile label="Total Received Qty" value={qty(totals.qty)} tone="success" />
          <StatTile label="Total Amount" value={money(totals.amount)} />
          {mode === 'PO' && <StatTile label="Still pending after this GRN" value={qty(totals.pending)} tone={totals.pending > 0 ? 'warning' : undefined} />}
        </div>
      )}

      <div className="row" style={{
        gap: 8, marginTop: 'var(--sp-4)', marginBottom: 'var(--sp-4)', padding: 'var(--sp-3) var(--sp-4)',
        background: 'var(--info-50)', border: '1px solid var(--info-100)',
        borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-xs)', color: 'var(--info-700)',
      }}>
        <Info size={14} style={{ flexShrink: 0 }} />
        <span>
          A <strong>draft</strong> changes nothing. <strong>Posting</strong> is what updates the purchase order
          balance(s) and their status, and quantities are re-validated against the live outstanding balance at
          that moment — two people can never receive the same pending quantity twice.
        </span>
      </div>

      <Field label="Remarks">
        <Textarea rows={2} value={remarks} onChange={(e) => { remarksManualRef.current = true; setRemarks(e.target.value); }} placeholder="Optional notes about this receipt" />
      </Field>

      {/* The same actions as the top of the page, where the user ends up after
          filling the lines — nobody should have to scroll back up to save. */}
      <SelectionBar
        empty={lines.length === 0}
        text={lines.length === 0 ? 'Add an item to continue' : `${count(lines.length)} item(s) · ${qty(totals.qty)} received`}
        sub="Nothing is saved until you check and confirm."
      >
        {isPostedEdit ? (
          <Button variant="primary" size="lg" icon={<Save size={16} />} disabled={save.isPending} onClick={() => attemptSave(true)}>
            Save amendment
          </Button>
        ) : (
          <>
            <Button variant="secondary" size="lg" icon={<Save size={16} />} disabled={save.isPending} onClick={() => attemptSave(false)}>
              Save draft
            </Button>
            {can('grn.approve') && (
              <Button variant="primary" size="lg" icon={<Send size={16} />} disabled={save.isPending} onClick={() => attemptSave(true)}>
                Post GRN
              </Button>
            )}
          </>
        )}
      </SelectionBar>
        </div>
      )}

      {/* ── Final check before anything is saved ───────────────────────────── */}
      <Modal
        open={review !== null}
        onClose={() => { if (!save.isPending) closeReview(); }}
        closeOnOverlay={!save.isPending}
        busy={save.isPending}
        size="lg"
        title="Check before you save"
        subtitle={isPostedEdit ? 'If this is correct, your changes will be saved.'
          : review?.post
            ? 'If this is correct, the GRN will be posted: stock goes up and the purchase order balance goes down.'
            : 'If this is correct, it will be saved as a draft. A draft does not change stock until it is posted.'}
        footer={
          <>
            <Button variant="ghost" disabled={save.isPending} onClick={closeReview}>Go back and change</Button>
            <Button variant="primary" size="lg" loading={save.isPending}
                    icon={review?.post ? <Send size={16} /> : <Save size={16} />}
                    disabled={isPostedEdit && removedLines.length > 0 && !removalConfirmed}
                    title={isPostedEdit && removedLines.length > 0 && !removalConfirmed ? 'Confirm the removal of the marked lines' : undefined}
                    onClick={() => {
                      if (!review) return;
                      const payload = buildPayload(review.post);
                      const excess = localExcess();
                      // Lines over their PO's outstanding quantity: confirmed with a reason first.
                      if (excess.length > 0) setExcessAsk({ lines: excess, send: (c) => save.submit(withExcess(payload, c) as GrnPayload) });
                      else save.submit(payload);
                    }}>
              {isPostedEdit ? 'Yes, save amendment' : review?.post ? 'Yes, post GRN' : 'Yes, save draft'}
            </Button>
          </>
        }
      >
        {/* The page's own step bar is behind this check: the user still sees where they are. */}
        {!isEdit && <div style={{ marginBottom: 'var(--sp-3)' }}><StepBar current={2} /></div>}
        {isPostedEdit && (
          <div style={{ marginBottom: 'var(--sp-3)' }}>
            <Field
              label="Reason for this amendment (optional)"
              hint={`${amendReason.trim().length} characters · this GRN is posted: the reason is recorded with the old and new values when entered`}
            >
              <Textarea value={amendReason} onChange={(e) => setAmendReason(e.target.value)} rows={2}
                        placeholder="Optional — why is this posted GRN being changed?" autoFocus />
            </Field>
            {removedLines.length > 0 && (
              <HelpStrip tone="warning">
                <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
                  <input type="checkbox" checked={removalConfirmed} onChange={(e) => setRemovalConfirmed(e.target.checked)}
                         style={{ width: 16, height: 16, marginTop: 2 }} aria-label="Confirm the removal of the marked lines" />
                  <span>
                    I confirm the removal of {removedLines.map((l) => `${l.itemCode} (${qty(l.grnQty)} received${Number(l.lineStockQty ?? 0) > 0 ? `, ${qty(l.lineStockQty)} taken back out of stock` : ''})`).join('; ')}.
                    {' '}Each line stays on the GRN with quantity 0 and who, when and why; its purchase order quantity becomes pending again.
                  </span>
                </label>
              </HelpStrip>
            )}
          </div>
        )}
        <ReviewGrid cells={[
          { label: 'Supplier', value: text(mode === 'DIRECT' ? directSupplier?.supplier_name : distinctSuppliers[0]?.[1]) },
          { label: 'GRN date', value: formatDate(grnDate) },
          { label: 'Bill / Invoice No.', value: invoiceNo || 'Not given' },
          { label: 'GRN type', value: text(grnTypeChoices.find((o) => o.value === grnTypeId)?.label) },
          { label: 'Items', value: count(lines.length) },
          { label: 'Total received', value: qty(totals.qty) },
        ]} />
        {distinctPoNos.length > 0 && (
          <HelpStrip>
            Against purchase order(s): <strong>{distinctPoNos.join(', ')}</strong>.
          </HelpStrip>
        )}
        {lessThanPending.length > 0 && (
          <HelpStrip tone="warning">
            <strong>{count(lessThanPending.length)} item(s) are received in part.</strong> The rest stays pending on the
            purchase order and can be received on another GRN later.
          </HelpStrip>
        )}
        <div className="table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
          <table className="table table-compact">
            <thead>
              <tr>
                {mode === 'PO' && <th>PO No</th>}
                <th>Item</th>
                {mode === 'PO' && <th className="right">Pending</th>}
                <th className="right">Received now</th>
                {mode === 'PO' && <th className="right">Left after this</th>}
                <th className="right">Amount</th>
                <th className="center" style={{ width: 110 }}>Quality Check</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.uid}>
                  {mode === 'PO' && <td className="cell-code">{text(l.poNo)}</td>}
                  <td>
                    <div className="cell-code">{l.itemCode}</div>
                    <div className="cell-wrap">{l.itemDescription}</div>
                  </td>
                  {mode === 'PO' && <td className="right num cell-muted">{l.pendingGrnQty != null ? qty(l.pendingGrnQty) : '—'}</td>}
                  <td className="right num cell-strong">{qty(l.grnQty)} {text(l.uomCode)}</td>
                  {mode === 'PO' && (
                    <td className="right num">
                      {l.pendingGrnQty != null ? qty(compareQty(l.grnQty, l.pendingGrnQty) >= 0 ? 0 : minusQty(l.pendingGrnQty, l.grnQty)) : '—'}
                    </td>
                  )}
                  <td className="right num">{money(amountOf(l))}</td>
                  <td className="center">
                    {l.qcRequired ? (
                      <Badge tone="warning" plain>QC Required</Badge>
                    ) : l.itemQcRequired ? (
                      <span style={{ fontSize: 'var(--text-xs)', color: 'var(--warning-700)' }} title={l.qcOverrideReason}>QC waived: direct to stock</span>
                    ) : (
                      <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>Direct to Stock</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={mode === 'PO' ? 6 : 3} className="right">Total amount</td>
                <td className="right num">{money(totals.amount)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
        {noAnswer && (
          <div role="alert" style={{ marginTop: 'var(--sp-3)' }}>
            <HelpStrip tone="warning">
              <strong>We do not know yet if it was saved.</strong> {noAnswer}
            </HelpStrip>
          </div>
        )}
      </Modal>

      {/* ── "Add PO items" while editing a draft ──────────────────────────────── */}
      <Modal
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title="Add PO items"
        subtitle="Tick a purchase order to take all of its pending items, or tick single items."
        size="xl"
        footer={
          <>
            <span className="grow" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
              {grnSelectionText(picked)}
            </span>
            <Button variant="ghost" onClick={() => setPickerOpen(false)}>Cancel</Button>
            <Button variant="primary" disabled={picked.size === 0} onClick={addSelectedPoLines}>
              Add selected
            </Button>
          </>
        }
      >
        {pickerOpen && pickerList}
      </Modal>

      {/* Label quantity allocation modal (Feature C) */}
      {activeLabelLine && (
        <LabelAllocationModal
          open={Boolean(activeLabelLine)}
          itemCode={activeLabelLine.itemCode}
          itemDescription={activeLabelLine.itemDescription}
          targetQty={activeLabelLine.grnQty}
          uomCode={activeLabelLine.uomCode}
          initialAllocations={activeLabelLine.labelAllocations}
          defaultLabelCount={
            activeLabelLine.labelCount
            || (Number.isFinite(Number(activeLabelLine.packageCount)) && Number(activeLabelLine.packageCount) > 0
              ? activeLabelLine.packageCount
              : 1)
          }
          onSave={(allocations) => {
            updateLine(activeLabelLine.uid, {
              labelAllocations: allocations,
              labelCount: String(allocations.length),
            });
          }}
          onClear={() => {
            updateLine(activeLabelLine.uid, {
              labelAllocations: undefined,
            });
          }}
          onClose={() => setLabelModalLineUid(null)}
        />
      )}

      {/* Owner rule 3-Dec-2026: the excess lines and the reason, before a GRN receives more than its POs have outstanding. */}
      <ExcessConfirmDialog
        open={excessAsk !== null}
        kind="GRN"
        lines={excessAsk?.lines ?? []}
        busy={save.isPending}
        onClose={() => { if (!save.isPending) setExcessAsk(null); }}
        onConfirm={(reason) => {
          const ask = excessAsk;
          setExcessAsk(null);
          ask?.send({ excessConfirmed: true, excessReason: reason });
        }}
      />

      <ItemHistoryModal itemId={historyItemId} context="grn" onClose={() => setHistoryItemId(null)} />
    </>
  );
}
