/**
 * Purchase Order — create / edit (SRS §11.1).
 *
 * ONE entry point ("Create Purchase Order") that first asks which of two ways
 * the user wants, each explained in a sentence, then drives the same simple
 * pattern as the Indent form (header once, item rows below, check, save):
 *
 *   FROM INDENT — tick what to order. A tick on an indent takes all of its
 *   waiting items; a tick on a single item takes just that item. So all three
 *   cases are the same screen:
 *       one indent            -> one PO
 *       several indents       -> one PO
 *       some items of several -> one PO
 *   The same item ticked on two indents becomes ONE PO line whose quantity is
 *   traceable back to each indent (lib/consolidateIndentLines.ts). Which lines
 *   are eligible, and how much of each is left, is decided by the server and
 *   re-checked there under a lock when the PO is saved.
 *
 *   DIRECT PO — no source indent; items are searched and added directly.
 *
 * Both ways share this one form, one set of calculations and one save call.
 *
 * Fields are scoped exactly to the Purchase Order reference contract.
 * Indent To PO header: Indent No, Indent Type (read-only: a PO's type is its
 * indents' Indent Type — owner, 2026-12-01 evening), PO Date/Time, PO No,
 * Supplier. Direct PO header: Indent Type (from Item Master column L), PO
 * Date/Time, PO No, Supplier (no indent fields). Line (Indent To PO adds Indent Qty): PO Qty, Item Code,
 * Item Description, Item Specification, Live Qty, Pending GRN Qty, Rate/pc,
 * Discount %, Final Rate/pc, Amount. Item Specification / Live Qty / Pending
 * GRN Qty are always-visible columns (not conditional sub-text) so they read
 * as real fields even before an item is picked.
 */
import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Plus, Trash2, Save, Send, ArrowLeft, ArrowRight, Info, GitMerge, ShoppingCart, Package, History, Search, X, ListChecks,
  ChevronDown, ChevronRight, Layers, AlertTriangle,
} from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import {
  useItemMasterIndentTypes, fetchItemProfile, fetchSupplierProfile, type SupplierOption, type ItemOption,
} from '../../lib/masters';
import { ItemSelect, SupplierSelect, RequesterSelect } from '../../components/MasterSelect';
import { ItemPickerDialog } from '../../components/ItemPickerDialog';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, CardHeader, Field, Input, QtyInput, Select, EmptyState, ErrorState, LoadingBlock, Modal, Textarea,
} from '../../components/ui';
import { ItemHistoryModal } from '../../components/ItemHistoryModal';
import { EditConflictNotice } from '../../components/EditConflictNotice';
import { StatTile } from '../../components/KpiCard';
import {
  ChoiceCards, StepBar, HelpStrip, SelectionBar, ReviewGrid, TriCheck, useDebounced,
} from '../../components/simple';
import { money, qty, today, text, count, formatDate, isIntegerUom, toShortUom } from '../../lib/format';
import {
  type Charge, type ChargeMode, type LineGstSource, emptyCharge, chargePercentOf, computePoTotals, lineGstAmount,
  defaultGstPctOf, lineGstFor,
} from '../../lib/poCalc';
import { consolidateEligibleLines, allocateSources, indentQtyOfSources, type SavedSource } from '../../lib/consolidateIndentLines';
import {
  poExcessLines, excessLinesFromError, excessOf, excessWarning, withExcess, type ExcessConfirmation, type ExcessLine,
} from '../../lib/excessQty';
import { ExcessConfirmDialog } from '../../components/ExcessConfirmDialog';
import { usePoTerms, PoTermsSection } from '../../components/terms/PoTermsSection';
import { incompleteTerms, type termsPayload } from '../../lib/poTerms';
import {
  groupRows, groupState, toggleOne, toggleGroup, selectionText, selectAll, clearSelection, skippedText, countWords,
} from '../../lib/pickSelection';
import { useSubmitOnce, isOutcomeUnknown } from '../../lib/submission';
import {
  splitBySupplier, heldSupplier, otherSupplierReason, keepOnlySupplier, supplierCheck, poFormStep, waitingAfter,
  splitByIndentType, heldIndentType, otherIndentTypeReason, keepOnlyIndentType, seriesOfIndentLine,
  type SavedPoState,
} from '../../lib/poFromIndent';
import { handleFormKeyDown, handleSelectableRowKeyDown } from '../../lib/keyboardNav';
import { newLineUid } from '../../lib/lineUid';
import { checkLineQuantities, compareQty, isBlankLine, plainQty, sumQty } from '../../lib/quantity';
import { useEditLoad, isStaleEdit } from '../../lib/editForm';
import {
  noLineUrs, keepLineUrs, lineUrsFromServer, lineUrsPayload, lineIssue, linesMissingUrs, missingUrsMessage,
  ursIssuesOf, firstLineNeedingUrs, withLineMachine, hasUrs, type LineUrsState, type UrsInput,
} from '../../lib/urs';
import { useAlignedRail } from '../../lib/useAlignedRail';
import { MachineSelect } from '../../components/MachineSelect';
import { useLineUrs, UrsCell } from '../../components/LineUrs';
import {
  BASE_CURRENCY, currencyLabel, defaultOrderCurrency, foreignRateFromInr, foreignText, inrRateFromForeign,
  rateLabel, rateValue,
} from '../../lib/currencies';
import { currentRateOf, useCurrencyRates } from '../../lib/currencyRates';
import {
  hasVendors, noVendors, vendorIssue, vendorsFromServer, vendorsFromUrs, vendorsPayload, vendorsProblem,
  vendorsSummary, type LineVendorsDraft, type UrsSupplierFields,
} from '../../lib/poVendors';

interface SourceRef {
  indentLineId: number;
  indentId: number;
  indentNo: string;
  indentLineNo: number;
  consumedQty: string;
}

/** A line also carries its machine and URS (migration 148, lib/urs.ts LineUrsState): a Direct line's own. */
interface PoLineDraft extends LineUrsState {
  uid: string;
  /** Set only when this line already exists on an already-issued PO being edited — tells the
   *  server to UPDATE this exact row (preserving GRN traceability) instead of inserting a new one. */
  id: number | null;
  /** Quantity already received against this EXISTING line (0 for a brand-new line). poQty can
   *  never drop below this — the server enforces it too, this is just the up-front UI guard. */
  receivedQty: string;
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
  itemSpecification: string;
  hsnCode: string;
  indentQty: string | null;
  poQty: string;
  uomId: number | null;
  /** The unit's code, shown next to the quantity and in the check before saving. */
  uomCode: string | null;
  rate: string;
  /** Optional rate entered in the order currency (when not INR); fills `rate` (INR) and stays synced. */
  foreignRate: string;
  discountPct: string;
  /** '' until the item's GST is known (then the item's or the default, as the server would save it). */
  gstPct: string;
  /** Where gstPct came from; MANUAL once the user types it (a 0 typed is kept as 0). */
  gstSource: LineGstSource | null;
  /** The item's Item Master unit: a whole-number unit takes whole quantities (lines F15). */
  itemUnit: string;
  remarks: string;
  liveQty: string | null;
  pendingGrnQty: string | null;
  sources: SourceRef[];
  /** The full consolidated source breakdown at its original (un-trimmed) available quantity — the
   *  basis `sources` is recomputed from whenever PO Qty is edited down for a partial order. */
  fullSources: SourceRef[];
  /** A line from indents: the machines its indent lines name (its machine and URS are the indent lines'). */
  sourceMachineNos: string | null;
  /** Optional Vendor 1 / Vendor 2 / Final Vendor comparison for this line (migration 150). */
  vendors: LineVendorsDraft;
}

/** One approved indent line that still has quantity waiting for a purchase order. */
interface EligibleLine extends UrsSupplierFields {
  indent_line_id: number;
  indent_id: number;
  indent_no: string;
  indent_date: string;
  line_no: number;
  item_id: number;
  item_code: string;
  item_description: string;
  item_specification: string;
  indent_qty: string;
  ordered_qty: string;
  /** Pending PO: the HOD-approved quantity less what valid POs hold (p3-flow: approved-based on the server). */
  pending_qty: string;
  live_stock_qty?: string | number | null;
  pending_grn_qty?: string | number | null;
  /** The HOD-approved quantity of the line (p3-flow, migration 067); absent on an older server. */
  approved_qty?: string;
  estimated_rate: string | null;
  uom_id: number | null;
  uom_code: string | null;
  department_name: string | null;
  cost_centre_name: string | null;
  indent_type_id?: number | null;
  indent_type_name: string | null;
  /** The supplier the indent names (the indent form's suggested supplier), or null. */
  suggested_supplier_id: number | null;
  suggested_supplier_name: string | null;
  indent_remarks?: string | null;
  line_remarks?: string | null;
  /** The machine the indent line is for (migration 148). */
  machine_id?: number | null;
  machine_no?: string | null;
}

type Mode = 'choose' | 'indent' | 'direct';

/** What one Save sends: built only from what the user entered (lib/submission.ts). */
interface PoPayload {
  poDate: string;
  /** A Direct PO's Indent Type (Item Master column L); an indent PO's type is its indents' (server-side). */
  indentTypeId?: number | null;
  supplierId: number | null;
  currencyCode?: string;
  /** The Terms & Conditions, sent only by a user who may set them (po_terms.edit); the server derives payment terms from them. */
  terms?: ReturnType<typeof termsPayload>;
  issue: boolean;
  deliveryDate: string | null;
  additionalExpectedDate?: string | null;
  remarks: string;
  /** Requested By (p3-flow): the employee the order is for; null = not stated. */
  requesterUserId?: number | null;
  quotationNo?: string | null;
  quotationDate?: string | null;
  freightGstPct?: number;
  packingGstPct?: number;
  insuranceGstPct?: number;
  lines: {
    id?: number; itemId: number | null; poQty: string; uomId: number | null; rate: string; discountPct: string; gstPct: string;
    gstSource?: LineGstSource; itemSpecification: string; remarks: string; deliveryDate: string | null; hsnCode?: string;
    sources: { indentLineId: number; consumedQty: string }[];
    /** A Direct line's machine (null clears it) and its URS when filled or changed here (migration 148). */
    machineId?: number | null;
    urs?: UrsInput;
    vendor1SupplierId?: number | null;
    vendor2SupplierId?: number | null;
    finalVendorSupplierId?: number | null;
  }[];
  /** PUT: the version the form was filled from (lib/editForm.ts). */
  expectedUpdatedAt?: string | null;
  /** PUT of an issued order (an amendment, owner 5-Dec-2026): why it is changed, recorded with the old and new values. */
  amendReason?: string | null;
  /** Sent after the user confirmed that received lines' value changes with their new rate / discount / GST. */
  confirmReceivedValueChange?: boolean;
  discount: Charge;
  freight: Charge;
  packing: Charge;
  insurance: Charge;
}

/** One received line whose value an amendment changes (409 RECEIVED_VALUE_CONFIRMATION_REQUIRED, purchase-order/amend.ts). */
interface ReceivedValueChangeView {
  lineNo: number; itemCode: string; receivedQty: string;
  rate: { from: string; to: string };
  discountPct: { from: string; to: string };
  gstPct: { from: number | null; to: number | null };
  receivedValue: { from: string | number; to: string | number };
  receivedValueWithGst: { from: string | number | null; to: string | number | null };
}

const lineIdOf = (l: EligibleLine) => l.indent_line_id;
/** A Direct line (no indent source): it takes its own machine and URS; a line from indents shows its indents'. */
const isDirectLine = (l: Pick<PoLineDraft, 'sources' | 'fullSources'>) => l.sources.length === 0 && l.fullSources.length === 0;
const indentIdOf = (l: EligibleLine) => l.indent_id;

/** Oldest indent first, so a part-order is drawn from the earliest request. */
const byIndentAge = (a: EligibleLine, b: EligibleLine) =>
  a.indent_date.localeCompare(b.indent_date) || a.indent_no.localeCompare(b.indent_no) || a.line_no - b.line_no;

const newLine = (): PoLineDraft => ({
  // Never time-based: lines made in one loop (multi-item picker) collided (owner P0, 2026-12-01).
  uid: newLineUid(),
  id: null, receivedQty: '0',
  itemId: null, itemCode: '', itemDescription: '', itemSpecification: '', hsnCode: '',
  indentQty: null, poQty: '', uomId: null, uomCode: null, rate: '', foreignRate: '', discountPct: '0', gstPct: '', gstSource: null,
  itemUnit: '', remarks: '',
  liveQty: null, pendingGrnQty: null,
  sources: [], fullSources: [],
  ...noLineUrs(), sourceMachineNos: null,
  vendors: noVendors(),
});

/** Mirrors the database's generated columns exactly (ADR-004). */
const finalRateOf = (rate: string, disc: string) =>
  Number(rate || 0) * (1 - Number(disc || 0) / 100);
const amountOf = (q: string, rate: string, disc: string) =>
  Math.round(Number(q || 0) * Number(finalRateOf(rate, disc).toFixed(4)) * 100) / 100;

/**
 * One charge's two-way %/₹ input. `charge.mode` is the source of truth for
 * which field the user is editing; the other side is always a read-only,
 * derived display (never a second input) — this is what rules out the
 * percentage-writes-amount-writes-percentage update loop.
 */
function ChargeRow({
  label, charge, onChange, base, amount, negative, gstPct, onGstChange,
}: {
  label: string; charge: Charge; onChange: (c: Charge) => void; base: number; amount: number; negative?: boolean;
  gstPct?: string; onGstChange?: (gst: string) => void;
}) {
  const pct = chargePercentOf(charge, base);
  return (
    <div className="po-charges-row">
      <span>{label}</span>
      <div className="row" style={{ gap: 2 }}>
        <button type="button" className={`chip-toggle ${charge.mode === 'PERCENTAGE' ? 'active' : ''}`}
                onClick={() => onChange({ mode: 'PERCENTAGE', value: pct ? String(pct) : '' })}>%</button>
        <button type="button" className={`chip-toggle ${charge.mode === 'AMOUNT' ? 'active' : ''}`}
                onClick={() => onChange({ mode: 'AMOUNT', value: amount ? String(amount) : '' })}>₹</button>
      </div>
      <Input
        numeric type="number" step="0.01" min="0" className="input-sm"
        value={charge.value}
        placeholder="0"
        onChange={(e) => onChange({ ...charge, value: e.target.value })}
      />
      <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
        {charge.mode === 'PERCENTAGE'
          ? `= ${negative ? '−' : ''}${money(amount)}`
          : `= ${pct.toFixed(2)}%`}
      </span>
      {gstPct !== undefined && onGstChange ? (
        <div className="row items-center" style={{ gap: 4 }}>
          <Input
            numeric type="number" step="0.01" min="0" max="100" className="input-sm"
            style={{ width: 65 }}
            value={gstPct}
            placeholder="18"
            onChange={(e) => onGstChange(e.target.value)}
          />
          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>% GST</span>
        </div>
      ) : (
        <span />
      )}
    </div>
  );
}

export default function PoForm() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { can } = useAuth();
  const qc = useQueryClient();

  // Deep links: `?from=indent|direct` skips the choice, and `?indentId=…` /
  // `?lines=…` (from an indent, or from the Awaiting PO list) arrive with those
  // items already ticked.
  const presetIndentIds = (params.get('indentId') ?? '').split(',').map(Number).filter((n) => n > 0);
  const presetLineIds = (params.get('lines') ?? '').split(',').map(Number).filter((n) => n > 0);
  const hasPreset = presetIndentIds.length > 0 || presetLineIds.length > 0;

  const [mode, setMode] = useState<Mode>(
    isEdit || params.get('from') === 'direct' ? 'direct'
      : params.get('from') === 'indent' || hasPreset ? 'indent'
        : 'choose',
  );

  const { data: settingsData } = useQuery({
    queryKey: ['settings', 'public'],
    queryFn: () => api.get<Record<string, unknown>>('/settings'),
  });
  // The GST a line without its own takes, as the server reads it (owner P0 2026-12-01).
  const defaultGstPct = defaultGstPctOf((settingsData as Record<string, unknown> | undefined)?.['tax.default_gst_pct']);
  // The item each line chose last: a slower answer for an earlier choice never lands (lines F9).
  const latestItemChoice = useRef(new Map<string, number>());
  const [saveAttempted, setSaveAttempted] = useState(false);
  // What is ticked, keyed by indent LINE — not by indent — so a tick can mean a
  // whole indent or one item of it. The row itself is kept, so a tick survives
  // the list being searched or re-fetched.
  const [picked, setPicked] = useState<Map<number, EligibleLine>>(new Map());
  // The item list can run to hundreds of rows — keeping it as its own step
  // means it never pushes the PO-building area down the page.
  const [indentSubTab, setIndentSubTab] = useState<'select' | 'build'>('select');
  const [pickSearch, setPickSearch] = useState('');
  const pickTerm = useDebounced(pickSearch.trim());
  const [review, setReview] = useState<{ issue: boolean } | null>(null);
  // Owner rule 3-Dec-2026: an excess over the indents' pending quantity is saved only after the
  // user confirms it with a reason (lib/excessQty.ts). `send` resends the save with the confirmation.
  const [excessAsk, setExcessAsk] = useState<{ lines: ExcessLine[]; send: (c: ExcessConfirmation) => void } | null>(null);
  // What the last Select All did: how many it ticked and what it left out, and why.
  const [selectNote, setSelectNote] = useState<string | null>(null);
  const [expectedDate, setExpectedDate] = useState('');
  const [additionalExpectedDate, setAdditionalExpectedDate] = useState('');
  const [poDate, setPoDate] = useState(today());
  const [quotationNo, setQuotationNo] = useState('');
  const [quotationDate, setQuotationDate] = useState('');
  // Owner, 2026-12-01 evening: a PO's type is its indents' Indent Type, derived by the server and never
  // edited. Only a Direct PO names one, from Item Master column L.
  const [directIndentTypeId, setDirectIndentTypeId] = useState<number | null>(null);
  const [supplierId, setSupplierId] = useState<number | null>(null);
  const { data: currencyRatesData } = useCurrencyRates(true);
  const [orderCurrency, setOrderCurrency] = useState<string>(BASE_CURRENCY);
  const [savedExchangeRate, setSavedExchangeRate] = useState<string | null>(null);
  const currencyManualRef = useRef(false);
  const [vendorsLineUid, setVendorsLineUid] = useState<string | null>(null);
  const [remarks, setRemarks] = useState('');
  // p3-flow: Requested By (shared RequesterSelect); a saved requester shows as saved.
  const [requesterUserId, setRequesterUserId] = useState<number | null>(null);
  const [requesterName, setRequesterName] = useState<string | null>(null);
  const remarksManualRef = useRef(false);
  const remarksAutoRef = useRef<string | null>(null);
  const [lines, setLines] = useState<PoLineDraft[]>([]);
  const [discount, setDiscount] = useState<Charge>(emptyCharge());
  const [freight, setFreight] = useState<Charge>(emptyCharge());
  const [freightGstPct, setFreightGstPct] = useState('18');
  const [packing, setPacking] = useState<Charge>(emptyCharge());
  const [packingGstPct, setPackingGstPct] = useState('18');
  const [insurance, setInsurance] = useState<Charge>(emptyCharge());
  const [insuranceGstPct, setInsuranceGstPct] = useState('18');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const lineUrsApplies = (l: PoLineDraft) =>
    isDirectLine(l) && (l.isNewItem || hasUrs(l));

  // Machine and URS of the Direct lines (migration 148): a new Maintenance item needs its URS before the order is issued.
  // The server numbers the lines sent (the item lines), so their issues are found by that number.
  const urs = useLineUrs({
    lines,
    setLines,
    context: { poId: isEdit ? Number(id) : null },
    takesUrs: lineUrsApplies,
    savesWith: 'order',
    fieldErrorsOf: (uid) => ursIssuesOf(errors, `lines.${lines.filter((x) => x.itemId != null).findIndex((x) => x.uid === uid)}.urs.`),
  });
  // The remove buttons stay level with their lines, however tall a line grows.
  const linesTableRef = useRef<HTMLTableElement>(null);
  const railTableRef = useRef<HTMLTableElement>(null);
  useAlignedRail(linesTableRef, railTableRef);

  // A Direct PO's Indent Type: one of Item Master column L (asked only on a new Direct PO).
  const directIndentTypes = useItemMasterIndentTypes(false, !isEdit && mode === 'direct');
  // The chosen supplier's own record, kept from the moment it is picked. It used
  // to be looked up in a preloaded list of the first 50 suppliers, so the
  // address/GST panel only ever worked for those.
  const [selectedSupplier, setSelectedSupplier] = useState<SupplierOption | null>(null);

  // Picking a supplier fills in its Terms & Conditions, payment terms included
  // (usePoTerms below, owner 2026-12-02), and defaults the order currency to the supplier's currency on create.
  function chooseSupplier(supplierIdNext: number | null, supplier: SupplierOption | null) {
    setSupplierId(supplierIdNext);
    setSelectedSupplier(supplier);
    if (!isEdit && !currencyManualRef.current) {
      setOrderCurrency(supplier ? defaultOrderCurrency(supplier.currency_code) : BASE_CURRENCY);
    }
  }
  const activeExchangeRate = isEdit
    ? savedExchangeRate
    : orderCurrency === BASE_CURRENCY
      ? null
      : currentRateOf(currencyRatesData, orderCurrency);
  const hasForeignRate = orderCurrency !== BASE_CURRENCY && rateValue(activeExchangeRate) != null;
  const currencyOptions = useMemo(() => {
    const opts = [
      { value: BASE_CURRENCY, label: currencyLabel(BASE_CURRENCY) },
      ...(currencyRatesData?.rates ?? []).map((r) => ({ value: r.currencyCode, label: currencyLabel(r.currencyCode) })),
    ];
    if (orderCurrency && !opts.some((o) => o.value === orderCurrency)) {
      opts.push({ value: orderCurrency, label: `${currencyLabel(orderCurrency)} (no rate set)` });
    }
    return opts;
  }, [currencyRatesData?.rates, orderCurrency]);

  // Keep each line's foreignRate display synced whenever the active currency or rate changes.
  useEffect(() => {
    setLines((prev) => prev.map((l) => ({
      ...l,
      foreignRate: hasForeignRate && l.rate !== '' ? foreignRateFromInr(l.rate, activeExchangeRate) : '',
    })));
  }, [hasForeignRate, activeExchangeRate]);

  // Set once the user picks the supplier: from then on the indents' named supplier is
  const supplierManualRef = useRef(false);
  // The supplier filled in from the indents, so it can be taken back if those items are unticked.
  const supplierAutoRef = useRef<number | null>(null);

  /* Every approved-indent LINE that still has quantity waiting for a PO — the
     server's own definition of eligible (v_indent_line_balance), so this list
     can never offer something the save would then refuse. Searched on the
     server, so it stays usable however long it grows. */
  const eligible = useQuery({
    queryKey: ['indents', 'eligible-lines', 'picker', pickTerm],
    queryFn: () => api.getWithMeta<EligibleLine[], PageMeta>(
      `/indents/eligible-lines${qs({ search: pickTerm || undefined, pageSize: 500 })}`,
    ),
    enabled: !isEdit && mode !== 'direct',
    staleTime: 0,
  });
  /* Owner 5-Dec-2026: editing a PO can merge more pending indent lines into it. The same server list
     (eligible = approved, still pending for a PO); the save checks them again as on create. */
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeTerm, setMergeTerm] = useState('');
  const [mergePicked, setMergePicked] = useState<Map<number, EligibleLine>>(new Map());
  const mergeEligible = useQuery({
    queryKey: ['indents', 'eligible-lines', 'merge', mergeTerm],
    queryFn: () => api.getWithMeta<EligibleLine[], PageMeta>(
      `/indents/eligible-lines${qs({ search: mergeTerm || undefined, pageSize: 500 })}`,
    ),
    enabled: isEdit && mergeOpen,
    staleTime: 0,
  });
  const eligibleRows = useMemo(() => eligible.data?.data ?? [], [eligible.data]);
  const eligibleTotal = eligible.data?.meta.total ?? eligibleRows.length;
  const indentGroups = useMemo(() => groupRows(eligibleRows, indentIdOf), [eligibleRows]);
  const itemIdOf = (r: EligibleLine) => r.item_id;
  const itemGroups = useMemo(() => groupRows(eligibleRows, itemIdOf), [eligibleRows]);
  const [pickerViewMode, setPickerViewMode] = useState<'item' | 'indent'>('item');
  const [expandedItemIds, setExpandedItemIds] = useState<Set<number>>(new Set());
  const [directMultiPickerOpen, setDirectMultiPickerOpen] = useState(false);

  const toggleExpandItem = (itemId: number) => {
    setExpandedItemIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  /* Arriving from an indent, or from the Awaiting PO list: tick those items and
     go straight to the PO details. Fetched by indent so it works even when the
     item would be past the first page of the general list. */
  const presetDone = useRef(false);
  useEffect(() => {
    if (presetDone.current || isEdit || mode !== 'indent' || !hasPreset) return;
    presetDone.current = true;
    const wanted = new Set(presetLineIds);
    void api.get<EligibleLine[]>(
      `/indents/eligible-lines${qs({ indentId: presetIndentIds.length > 0 ? presetIndentIds.map(String) : undefined, pageSize: 500 })}`,
    ).then((rows) => {
      const take = rows.filter((r) => (wanted.size > 0 ? wanted.has(r.indent_line_id) : presetIndentIds.includes(r.indent_id)));
      if (take.length === 0) {
        toast.error('Nothing left to order', 'Those items already have a purchase order. Pick other items below.');
        return;
      }
      setPicked(new Map(take.map((r) => [r.indent_line_id, r])));
      // Items for two named suppliers stay on step 1, where the screen says so and
      // offers to keep one supplier's items.
      if (splitBySupplier(take).named.length <= 1) setIndentSubTab('build');
    }).catch((err) => toast.fromError(err, 'Could not load the indent items'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, isEdit]);

  const pickedKey = [...picked.keys()].sort((a, b) => a - b).join(',');
  const pickedIndentNos = useMemo(
    () => [...new Set([...picked.values()].sort(byIndentAge).map((l) => l.indent_no))],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pickedKey],
  );
  const pickedIndentTypes = useMemo(
    () => [...new Set([...picked.values()].map((l) => l.indent_type_name).filter(Boolean))] as string[],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pickedKey],
  );

  /* One supplier per purchase order (lib/poFromIndent.ts). The first ticked line whose
     indent names a supplier holds the PO to it; the indents naming another one are
     greyed out with the reason, and Select All skips them. */
  const pickedSplit = useMemo(
    () => splitBySupplier(picked.values()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pickedKey],
  );
  const held = heldSupplier(picked);
  const mixedSuppliers = pickedSplit.named.length > 1;
  const blockedRows = useMemo(
    () => (held ? eligibleRows.filter((r) => otherSupplierReason(r, picked, lineIdOf) !== null) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [eligibleRows, pickedKey],
  );
  /* One Indent Type per purchase order (owner, 2026-12-01 evening): a PO's type IS its indents'
     Indent Type, so once a typed line is ticked, lines of indents of another type are greyed out
     with the reason, as for another supplier (lib/poFromIndent.ts). */
  const pickedTypes = useMemo(
    () => splitByIndentType(picked.values()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pickedKey],
  );
  const heldType = heldIndentType(picked);
  const mixedTypes = pickedTypes.types.length > 1;
  const typeBlockedRows = useMemo(
    () => (heldType ? eligibleRows.filter((r) => otherIndentTypeReason(r, picked, lineIdOf) !== null) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [eligibleRows, pickedKey],
  );
  /** Why a line cannot join the ticked ones (another supplier or another Indent Type), or null. */
  const blockReason = (row: EligibleLine, soFar: ReadonlyMap<number, EligibleLine>) =>
    otherSupplierReason(row, soFar, lineIdOf) ?? otherIndentTypeReason(row, soFar, lineIdOf);

  /* The indents' one named supplier is filled in as the PO supplier until the user
     picks one: the indent asked for it. It stays a suggestion (a PO may go to another
     supplier), so the user can change it, and the screen says so if they do. */
  const onlyNamed = pickedSplit.named.length === 1 ? pickedSplit.named[0]!.supplierId : null;
  useEffect(() => {
    if (isEdit || mode !== 'indent' || supplierManualRef.current) return;
    if (onlyNamed == null) {
      // The items that named it were unticked: take back what was filled in for them.
      if (supplierAutoRef.current != null && supplierId === supplierAutoRef.current) chooseSupplier(null, null);
      supplierAutoRef.current = null;
      return;
    }
    if (supplierId === onlyNamed) return;
    let cancelled = false;
    void fetchSupplierProfile(onlyNamed).then((p) => {
      if (cancelled || supplierManualRef.current) return;
      supplierAutoRef.current = p.id;
      chooseSupplier(p.id, {
        id: p.id, supplier_code: p.supplierCode, supplier_name: p.supplierName, address: p.address, city: p.city,
        state: p.state, payment_terms: p.paymentTerms, currency_code: p.currencyCode, gst_no: p.gstNo,
        mobile_no: p.mobileNo, email: p.email, verification_status: p.verificationStatus, origin: p.origin,
      });
    }).catch(() => { /* not filled in: the user chooses the supplier, as before */ });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, mode, onlyNamed]);

  /** What the screen says about the PO supplier against the indents' named suppliers. */
  const supplierNote = !isEdit && mode === 'indent' && picked.size > 0
    ? supplierCheck(pickedSplit, { id: supplierId, name: selectedSupplier?.supplier_name })
    : null;

  /* Carry indent remarks into PO remarks until user edits manually. */
  useEffect(() => {
    if (isEdit || mode !== 'indent' || remarksManualRef.current) return;
    const linesArr = [...picked.values()];
    if (linesArr.length === 0) {
      if (remarksAutoRef.current != null && remarks === remarksAutoRef.current) {
        setRemarks('');
      }
      remarksAutoRef.current = null;
      return;
    }
    // Keyed by the indent's id, not its number: numbers restart every financial year, so two
    // indents can share one (ZI/RM/0240 of FY 2025-26 and of FY 2026-27).
    const indentMap = new Map<number, { no: string; remarks: string }>();
    for (const l of linesArr) {
      if (l.indent_remarks && l.indent_remarks.trim()) {
        indentMap.set(l.indent_id, { no: l.indent_no, remarks: l.indent_remarks.trim() });
      }
    }
    let consolidated = '';
    if (indentMap.size === 1) {
      consolidated = Array.from(indentMap.values())[0]!.remarks;
    } else if (indentMap.size > 1) {
      consolidated = Array.from(indentMap.values())
        .map(({ no, remarks: rem }) => `${no}: ${rem}`)
        .join('; ');
    }
    if (consolidated) {
      remarksAutoRef.current = consolidated;
      setRemarks(consolidated);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, mode, pickedKey]);

  /* The ticked indent lines ARE the PO lines. Item ID is the consolidation key
     (not description text) — the same item ticked on several indents becomes
     ONE PO line with a summed quantity and every contributing indent kept as a
     traceable source; different item IDs never merge even if their
     descriptions look alike. See lib/consolidateIndentLines.ts for the
     (unit-tested) algorithm.

     Rebuilt whenever the ticks change, but anything the user has already typed
     for an item that is still ticked — rate, discount, GST, specification — is
     carried over. Only a changed set of source lines resets that item's
     quantity, because the old quantity no longer describes what is ticked. */
  useEffect(() => {
    if (isEdit || mode !== 'indent') return;
    const consolidated = consolidateEligibleLines([...picked.values()].sort(byIndentAge));
    const uomCodeOf = new Map([...picked.values()].map((r) => [r.item_id, r.uom_code]));
    // The machines the ticked indent lines name, per item (shown on the line; the PO line takes them from the indents).
    const machinesOf = new Map<number, string[]>();
    for (const r of [...picked.values()].sort(byIndentAge)) {
      if (!r.machine_no) continue;
      const list = machinesOf.get(r.item_id) ?? [];
      if (!list.includes(r.machine_no)) list.push(r.machine_no);
      machinesOf.set(r.item_id, list);
    }
    setLines((prev) => {
      const before = new Map(prev.map((l) => [l.itemId, l]));
      return consolidated.map((c) => {
        const old = before.get(c.itemId);
        const sameSources = old != null
          && old.fullSources.length === c.sources.length
          && old.fullSources.every((s, i) =>
            s.indentLineId === c.sources[i]!.indentLineId && s.consumedQty === c.sources[i]!.consumedQty);
        const srcRows = c.sources.map((s) => picked.get(s.indentLineId)).filter((x): x is EligibleLine => Boolean(x));
        const rate = old?.rate ?? c.estimatedRate ?? '';
        return {
          uid: `S${c.itemId}`,
          id: null, receivedQty: '0',
          itemId: c.itemId,
          itemCode: c.itemCode,
          itemDescription: c.itemDescription,
          itemSpecification: old?.itemSpecification ?? c.itemSpecification,
          hsnCode: old?.hsnCode ?? '',
          indentQty: c.indentQty,
          poQty: sameSources ? old!.poQty : c.poQty,
          uomId: c.uomId,
          uomCode: uomCodeOf.get(c.itemId) ?? null,
          rate,
          foreignRate: hasForeignRate && rate !== '' ? foreignRateFromInr(rate, activeExchangeRate) : (old?.foreignRate ?? ''),
          discountPct: old?.discountPct ?? '0',
          // Filled from the item's profile below, as the server would save it — never a silent 0.
          gstPct: old?.gstPct ?? '',
          gstSource: old?.gstSource ?? null,
          itemUnit: old?.itemUnit ?? '',
          remarks: old?.remarks || c.remarks || '',
          liveQty: old?.liveQty ?? null,
          pendingGrnQty: old?.pendingGrnQty ?? null,
          sources: sameSources ? old!.sources : c.sources,
          fullSources: c.sources,
          ...noLineUrs(),
          sourceMachineNos: machinesOf.get(c.itemId)?.join(', ') || null,
          vendors: old?.vendors ?? vendorsFromUrs(srcRows),
        };
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit, mode, pickedKey]);

  /* Live Qty / Pending GRN Qty are item-wide figures, not part of the
     eligible-lines response — fetched once per distinct item whenever the set
     of items still needing one CHANGES.

     The dependency is that set, expressed as a string, and NOT the `lines`
     array. `lines` is replaced wholesale by `updateLine`, so keying on it made
     this effect re-run on every keystroke in every cell: each run issued one
     uncancellable request per distinct item (up to 300 lines are loaded here),
     the cleanup only discarded the RESULT, and the next keystroke fired the
     whole burst again on top of the abandoned one. That is the request storm
     behind "Page Unresponsive" while editing a PO. */
  const pendingProfileIds = useMemo(
    () => [...new Set(lines.filter((l) => l.itemId && l.liveQty === null).map((l) => l.itemId!))].sort((a, b) => a - b),
    [lines],
  );
  const pendingProfileKey = pendingProfileIds.join(',');

  useEffect(() => {
    if (pendingProfileIds.length === 0) return;
    const wanted = pendingProfileIds;
    let cancelled = false;
    void Promise.allSettled(
      wanted.map((itemId) => fetchItemProfile(itemId)
        .then((p) => [itemId, p.live.liveStockQty, p.live.pendingGrnQty, p.hsnCode, p.gstRate, p.uomCode] as const)),
    ).then((results) => {
      if (cancelled) return;
      const byItem = new Map<number, { live: string; pending: string; hsnCode: string; gstRate: unknown; unit: string }>();
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        const [itemId, live, pending, hsnCode, gstRate, unit] = r.value;
        byItem.set(itemId, { live, pending, hsnCode: hsnCode || '', gstRate, unit: unit ?? '' });
      }
      const attempted = new Set(wanted);
      setLines((ls) => ls.map((l) => {
        if (!l.itemId) return l;
        const got = byItem.get(l.itemId);
        if (got) {
          return {
            ...l, liveQty: got.live, pendingGrnQty: got.pending, hsnCode: l.hsnCode || got.hsnCode,
            itemUnit: got.unit,
            // A line whose GST is not known yet takes the item's, else the default: what the server would save.
            ...(l.gstPct === '' ? lineGstFor(got.gstRate, defaultGstPct) : {}),
          };
        }
        // Asked for and did not get. Recording the attempt as an empty value
        // rather than leaving it null matters: null means "still to fetch", so
        // one failed request would otherwise be retried forever.
        if (attempted.has(l.itemId) && l.liveQty === null) return { ...l, liveQty: '', pendingGrnQty: '' };
        return l;
      }));
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingProfileKey]);

  /* One item of an indent, or the whole indent — the same map either way. A line of an
     indent naming another supplier than the one held cannot be ticked. */
  const pickLine = (row: EligibleLine) => {
    setSelectNote(null);
    setPicked((prev) => (prev.has(row.indent_line_id) || blockReason(row, prev) === null
      ? toggleOne(prev, row, lineIdOf) : prev));
  };
  const pickIndent = (rows: EligibleLine[]) => {
    setSelectNote(null);
    setPicked((prev) => toggleGroup(prev, rows, lineIdOf, (r) => blockReason(r, prev) === null));
  };

  /* Select All over every indent listed (the search narrows it): ticks what may go on
     this PO, and says what it left out and why. */
  function pickAll() {
    const r = selectAll(picked, indentGroups, lineIdOf, (row, soFar) => blockReason(row, soFar));
    setPicked(r.picked);
    const skipped = skippedText(r.skipped);
    setSelectNote([
      r.added === 0 && r.skipped.length === 0 ? 'Every item in the list is already selected.' : `${countWords(r.added, 'item')} selected.`,
      skipped,
      skipped ? 'One purchase order is for one supplier and one Indent Type. Make a separate purchase order for those items.' : '',
      eligibleTotal > eligibleRows.length ? 'Only the items listed here were selected. Search to find the others.' : '',
    ].filter(Boolean).join(' '));
  }

  function clearPicks() {
    setPicked(clearSelection<EligibleLine>());
    setSelectNote(null);
  }

  function chooseMode(next: Mode) {
    setMode(next);
    setLines([]);
    setPicked(new Map());
    setSelectNote(null);
    setErrors({});
    setIndentSubTab('select');
  }

  async function selectDirectItem(uid: string, itemId: number | null) {
    if (itemId === null) {
      latestItemChoice.current.delete(uid);
      // The machine and URS belong to the line: they stay for the next item.
      setLines((ls) => ls.map((l) => (l.uid === uid ? { ...newLine(), uid: l.uid, ...keepLineUrs(l) } : l)));
      return;
    }
    latestItemChoice.current.set(uid, itemId);
    try {
      const p = await fetchItemProfile(itemId);
      // Picked again meanwhile: this answer is for an earlier choice and must not land (lines F9).
      if (latestItemChoice.current.get(uid) !== itemId) return;
      if (directIndentTypeId == null && p.indentTypeId != null) {
        setDirectIndentTypeId(p.indentTypeId);
      }
      setLines((ls) =>
        ls.map((l) =>
          l.uid === uid
            ? {
                ...l,
                itemId: p.id, itemCode: p.itemCode, itemDescription: p.itemDescription,
                itemSpecification: p.itemSpecification, uomId: p.uomId, uomCode: p.uomCode,
                itemUnit: p.uomCode ?? '',
                rate: p.live.lastPurchaseRate ?? p.standardRate ?? '',
                hsnCode: p.hsnCode || '',
                ...(l.gstSource === 'MANUAL' ? {} : lineGstFor(p.gstRate, defaultGstPct)),
                liveQty: p.live.liveStockQty,
                pendingGrnQty: p.live.pendingGrnQty,
                isNewItem: Boolean(p.ursRequire),
              }
            : l,
        ),
      );
      // A new item needs its URS before the order is issued: the line says so and its URS form opens.
      void urs.check([{ uid, itemId: p.id }], true);
    } catch (err) {
      toast.fromError(err, 'Could not load item details');
    }
  }

  async function handleDirectAddMultipleItems(items: ItemOption[]) {
    const existingIds = new Set(lines.map((l) => l.itemId).filter((id): id is number => id != null));
    const itemsToAdd = items.filter((it) => !existingIds.has(it.id));
    if (itemsToAdd.length === 0) return;
    if (directIndentTypeId == null) {
      const firstTyped = itemsToAdd.find((it) => it.indent_type_id != null);
      if (firstTyped?.indent_type_id != null) setDirectIndentTypeId(firstTyped.indent_type_id);
    }

    const newDrafts: PoLineDraft[] = itemsToAdd.map((it) => ({
      ...newLine(),
      itemId: it.id,
      itemCode: it.item_code,
      itemDescription: it.item_description,
      uomId: it.uom_id ?? null,
      uomCode: it.uom_code ?? null,
      itemUnit: it.uom_code ?? '',
      itemSpecification: it.item_specification || '',
    }));

    setLines((prev) => {
      // Only an empty placeholder makes way: a lone line with a quantity or remark typed into it
      // stays, so the save check can name it (lines F19).
      const base = prev.length === 1 && isBlankLine({ itemId: prev[0]!.itemId, qty: prev[0]!.poQty, otherInput: prev[0]!.remarks }) ? [] : prev;
      return [...base, ...newDrafts];
    });
    // The new items among them need their URS: their URS forms open one after another.
    void urs.check(newDrafts.map((d) => ({ uid: d.uid, itemId: d.itemId! })), true);

    // All the profiles at once; a rate or GST the user has typed meanwhile is never overwritten (lines F10).
    await Promise.allSettled(itemsToAdd.map(async (it) => {
      const p = await fetchItemProfile(it.id);
      setLines((curr) =>
        curr.map((l) =>
          l.itemId === it.id
            ? {
                ...l,
                itemCode: p.itemCode || l.itemCode,
                itemDescription: p.itemDescription || l.itemDescription,
                itemSpecification: p.itemSpecification ?? l.itemSpecification,
                uomId: p.uomId ?? l.uomId,
                rate: l.rate === '' ? (p.live.lastPurchaseRate ?? p.standardRate ?? '') : l.rate,
                ...(l.gstPct === '' ? lineGstFor(p.gstRate, defaultGstPct) : {}),
                itemUnit: p.uomCode ?? '',
                hsnCode: p.hsnCode || l.hsnCode,
                liveQty: p.live.liveStockQty,
                pendingGrnQty: p.live.pendingGrnQty,
                ...(p.ursRequire !== undefined ? { isNewItem: p.ursRequire } : {}),
              }
            : l,
        ),
      );
    }));
  }

  /* Editing an existing draft — always read-only item identity, whichever mode created it. */
  const existing = useQuery({
    queryKey: ['purchase-order', id],
    queryFn: () => api.get<Record<string, unknown>>(`/purchase-orders/${id}`),
    enabled: isEdit,
    // A copy fetched now, never a cached one (lines F5/F6).
    refetchOnMount: 'always',
  });

  // Filled once per order from that fresh copy: a refetch used to fill the form again and wipe
  // what the user had typed; a change by someone else is now announced instead (lib/editForm.ts).
  const edit = useEditLoad(existing, id, (data) => {
    const d = data as {
      po_date: string; supplier_id: number; source_mode: string;
      payment_terms?: string; delivery_date?: string | null; additional_expected_date?: string | null; currency_code?: string; currencyCode?: string; exchange_rate?: string | null; exchangeRate?: string | null; remarks?: string;
      quotation_no?: string | null; quotation_date?: string | null;
      supplier_name?: string; supplier_code?: string; supplier_address?: string; supplier_city?: string;
      supplier_state?: string; supplier_gst?: string; supplier_mobile?: string; supplier_email?: string;
      discount_mode?: ChargeMode; discount_value?: string; freight_mode?: ChargeMode; freight_value?: string;
      packing_mode?: ChargeMode; packing_value?: string; insurance_mode?: ChargeMode; insurance_value?: string;
      freight_gst_pct?: string | number; packing_gst_pct?: string | number; insurance_gst_pct?: string | number;
      lines: (Record<string, unknown> & { sources?: Record<string, unknown>[]; po_line_id: number; received_qty?: string; hsn_code?: string })[];
    };
    setPoDate(String(d.po_date).slice(0, 10));
    setQuotationNo(d.quotation_no ?? '');
    setQuotationDate(d.quotation_date ? String(d.quotation_date).slice(0, 10) : '');
    setExpectedDate(d.delivery_date ? String(d.delivery_date).slice(0, 10) : '');
    setAdditionalExpectedDate(d.additional_expected_date ? String(d.additional_expected_date).slice(0, 10) : '');
    setSupplierId(d.supplier_id);
    const loadedCurrency = d.currencyCode ?? d.currency_code ?? BASE_CURRENCY;
    const loadedExRate = d.exchangeRate ?? d.exchange_rate ?? null;
    setOrderCurrency(loadedCurrency);
    setSavedExchangeRate(loadedExRate == null ? null : String(loadedExRate));
    currencyManualRef.current = true;
    setSelectedSupplier({
      id: d.supplier_id, supplier_code: d.supplier_code ?? '', supplier_name: d.supplier_name ?? '',
      address: d.supplier_address ?? '', city: d.supplier_city ?? '', state: d.supplier_state ?? '',
      payment_terms: d.payment_terms ?? '', currency_code: d.currency_code ?? '',
      gst_no: d.supplier_gst ?? '', mobile_no: d.supplier_mobile ?? '', email: d.supplier_email ?? '',
    });
    // A loaded PO's saved terms are authoritative: usePoTerms loads its own copy.
    setRemarks(d.remarks ?? '');
    remarksManualRef.current = true;
    {
      const r = d as { requester_user_id?: number | null; requester_name?: string | null };
      setRequesterUserId(r.requester_user_id != null ? Number(r.requester_user_id) : null);
      setRequesterName(r.requester_name ?? null);
    }
    setMode(d.source_mode === 'INDENT' ? 'indent' : 'direct');
    setDiscount({ mode: d.discount_mode ?? 'PERCENTAGE', value: String(d.discount_value ?? '0') });
    setFreight({ mode: d.freight_mode ?? 'PERCENTAGE', value: String(d.freight_value ?? '0') });
    if (d.freight_gst_pct != null) setFreightGstPct(String(d.freight_gst_pct));
    setPacking({ mode: d.packing_mode ?? 'PERCENTAGE', value: String(d.packing_value ?? '0') });
    if (d.packing_gst_pct != null) setPackingGstPct(String(d.packing_gst_pct));
    setInsurance({ mode: d.insurance_mode ?? 'PERCENTAGE', value: String(d.insurance_value ?? '0') });
    if (d.insurance_gst_pct != null) setInsuranceGstPct(String(d.insurance_gst_pct));
    setSaveAttempted(false);
    const loadedLines = (d.lines ?? []).map((l): PoLineDraft => {
      const direct = (l.sources ?? []).length === 0;
      const lineUrs = lineUrsFromServer(l);
      return {
        uid: newLineUid('E'),
        id: Number(l.po_line_id),
        receivedQty: String(l.received_qty ?? '0'),
        itemId: Number(l.item_id),
        itemCode: String(l.item_code ?? ''),
        itemDescription: String(l.item_description ?? ''),
        itemSpecification: String(l.item_specification ?? ''),
        hsnCode: String(l.hsn_code ?? ''),
        indentQty: indentQtyOfSources((l.sources ?? []) as unknown as SavedSource[]),
        poQty: String(l.po_qty ?? ''),
        uomId: l.uom_id ? Number(l.uom_id) : null,
        uomCode: l.uom_code ? String(l.uom_code) : null,
        rate: String(l.rate ?? ''),
        foreignRate: loadedCurrency !== BASE_CURRENCY && rateValue(loadedExRate) != null && l.rate != null
          ? foreignRateFromInr(String(l.rate), loadedExRate)
          : '',
        discountPct: String(l.discount_pct ?? '0'),
        // A GST the ERP recorded (a typed 0 included) stays as saved. A sheet-imported line has
        // none (0, no source): it shows the GST the server gives it, before anything is saved.
        ...(l.gst_source == null && Number(l.gst_pct ?? 0) === 0
          ? { gstPct: '', gstSource: null }
          : { gstPct: String(l.gst_pct), gstSource: (l.gst_source as LineGstSource | null | undefined) ?? null }),
        itemUnit: '',
        remarks: String(l.remarks ?? ''),
        liveQty: null,
        pendingGrnQty: null,
        sources: (l.sources ?? []).map((s) => ({
          indentLineId: Number(s.indent_line_id),
          indentId: Number(s.indent_id),
          indentNo: String(s.indent_no ?? ''),
          indentLineNo: Number(s.indent_line_no ?? 0),
          consumedQty: String(s.consumed_qty ?? ''),
        })),
        fullSources: (l.sources ?? []).map((s) => ({
          indentLineId: Number(s.indent_line_id),
          indentId: Number(s.indent_id),
          indentNo: String(s.indent_no ?? ''),
          indentLineNo: Number(s.indent_line_no ?? 0),
          consumedQty: String(s.consumed_qty ?? ''),
        })),
        // Machine and URS (migration 148): a Direct line's own; a line from indents shows its indents' machines.
        ...lineUrs,
        isNewItem: direct && lineUrs.isNewItem,
        sourceMachineNos: l.source_machine_nos ? String(l.source_machine_nos) : null,
        vendors: vendorsFromServer(l),
      };
    });
    setLines(loadedLines);
    // Which Direct items still need a URS, asked again: the answer also says whether the URS is switched on.
    void urs.check(loadedLines.filter((l) => isDirectLine(l) && l.itemId != null).map((l) => ({ uid: l.uid, itemId: l.itemId! })), false);
  });

  const updateLine = (uid: string, patch: Partial<PoLineDraft>) =>
    setLines((ls) => ls.map((l) => {
      if (l.uid !== uid) return l;
      const next = { ...l, ...patch };
      // Ordering less than the full consolidated amount must still name exactly
      // which indent(s) it came from — re-split against the original full
      // breakdown every time PO Qty changes, never against an already-trimmed one.
      // More than the indents have pending (confirmed on save) goes on the last source.
      if ('poQty' in patch && l.fullSources.length > 0) {
        next.sources = allocateSources(l.fullSources, patch.poQty ?? '');
      }
      return next;
    }));

  const removeLine = (uid: string) => {
    // On a new PO from indents the lines are derived from the ticks, so removing
    // a line means unticking what it was built from — otherwise it would come
    // straight back, and the item list would still show it as chosen.
    const target = lines.find((l) => l.uid === uid);
    if (!isEdit && mode === 'indent' && target) {
      setPicked((prev) => {
        const next = new Map(prev);
        for (const s of target.fullSources) next.delete(s.indentLineId);
        return next;
      });
      return;
    }
    latestItemChoice.current.delete(uid);
    setLines((ls) => ls.filter((l) => l.uid !== uid));
  };

  /* Owner 5-Dec-2026: merge pending indent lines into the PO being edited. An indent line already on this
     PO is never offered twice. The same item (same unit, nothing received yet) on a line that already draws
     on indents takes the indent line as one more source and its quantity; otherwise it becomes a new line.
     The server checks each source again on save (approved, still pending, same Indent Type series). */
  const mergeIndentLines = (rows: EligibleLine[]) => {
    const ordered = [...rows].sort(byIndentAge);
    setLines((prev) => {
      const next = prev.filter((l) => !(l.id == null && !l.itemId));
      for (const r of ordered) {
        if (next.some((l) => l.fullSources.some((s) => s.indentLineId === r.indent_line_id))) continue;
        const src = {
          indentLineId: r.indent_line_id, indentId: r.indent_id, indentNo: r.indent_no,
          indentLineNo: r.line_no, consumedQty: plainQty(r.pending_qty),
        };
        const at = next.findIndex((l) => l.itemId === r.item_id && l.fullSources.length > 0
          && Number(l.receivedQty) === 0 && (l.uomId == null || r.uom_id == null || l.uomId === r.uom_id));
        if (at >= 0) {
          const t = next[at]!;
          next[at] = {
            ...t,
            poQty: plainQty(sumQty([t.poQty || '0', r.pending_qty])),
            indentQty: plainQty(sumQty([t.indentQty ?? '0', r.indent_qty])),
            sources: [...t.sources, src],
            fullSources: [...t.fullSources, src],
          };
          continue;
        }
        next.push({
          ...newLine(),
          itemId: r.item_id, itemCode: r.item_code, itemDescription: r.item_description,
          itemSpecification: r.item_specification ?? '',
          indentQty: r.indent_qty, poQty: plainQty(r.pending_qty),
          uomId: r.uom_id, uomCode: r.uom_code,
          rate: r.estimated_rate ?? '',
          foreignRate: hasForeignRate && r.estimated_rate ? foreignRateFromInr(r.estimated_rate, activeExchangeRate) : '',
          remarks: r.line_remarks ?? '',
          sources: [src], fullSources: [src],
          sourceMachineNos: r.machine_no ?? null,
          vendors: vendorsFromUrs([r]),
        });
      }
      return next;
    });
  };

  const totals = useMemo(() => {
    let gross = 0;
    for (const l of lines) {
      gross += Number(l.poQty || 0) * Number(l.rate || 0);
    }
    const quantity = sumQty(lines.map((l) => l.poQty));
    const charges = computePoTotals({
      lines: lines.map((l) => ({ amount: amountOf(l.poQty, l.rate, l.discountPct), gstPct: Number(l.gstPct || 0) })),
      discount, freight, packing, insurance,
      freightGstPct: Number(freightGstPct || 0),
      packingGstPct: Number(packingGstPct || 0),
      insuranceGstPct: Number(insuranceGstPct || 0),
    });
    return { gross, quantity, lineDiscount: gross - charges.subtotal, ...charges };
  }, [lines, discount, freight, packing, insurance, freightGstPct, packingGstPct, insuranceGstPct]);

  // Every item line is sent; one without a valid quantity, rate or GST stops the save and is named
  // (owner P0 2026-12-01, lines F3).
  const itemLines = lines.filter((l) => l.itemId != null);
  /** The most a line may order: what its indents still have waiting (on a saved order, what it already draws). Exact. */
  const waitingOf = (l: PoLineDraft) => sumQty(l.fullSources.map((x) => x.consumedQty));
  const qtyCheck = checkLineQuantities(lines.map((l) => ({
    key: l.uid, itemId: l.itemId, itemCode: l.itemCode, qty: l.poQty, otherInput: l.remarks,
    wholeUnits: isIntegerUom(l.itemUnit), unitLabel: toShortUom(l.itemUnit),
  })));
  // By indent id: two indents of different financial years can share a number.
  const distinctIndentMap = new Map(lines.flatMap((l) => l.sources.map((s) => [s.indentId, s.indentNo] as const)));
  const distinctIndents = [...distinctIndentMap.values()];
  /** Owner rule 3-Dec-2026: lines of a new PO ordering more than their indents have pending (server line numbers). */
  const localExcess = (): ExcessLine[] => (isEdit ? [] : poExcessLines(itemLines.map((l) => ({
    itemCode: l.itemCode, poQty: l.poQty,
    pendingQty: l.fullSources.length > 0 ? waitingOf(l) : null,
    indentNos: l.fullSources.map((s) => s.indentNo),
  }))));
  // Editing an already-issued PO (OPEN / PARTIALLY_RECEIVED) never re-issues
  // it — "Issue purchase order" only makes sense for a DRAFT being issued
  // for the first time.
  const existingStatus = (existing.data as { status?: string } | undefined)?.status;
  const editingIssued = isEdit && existingStatus != null && existingStatus !== 'DRAFT';
  // Owner 5-Dec-2026: changing an issued order is an AMENDMENT (po.adjust): saved with a reason; a new
  // rate, discount or GST on a line with goods received is confirmed first (the receipts' value changes).
  const [amendReason, setAmendReason] = useState('');
  const [valueAsk, setValueAsk] = useState<{ lines: ReceivedValueChangeView[]; payload: PoPayload } | null>(null);
  const hasAnyReceipt = lines.some((l) => Number(l.receivedQty) > 0);

  // Terms & Conditions (078): filled in from the supplier, editable with po_terms.edit on a new or
  // draft PO; an issued PO's terms change only by "Amend terms" on its page.
  const poTerms = usePoTerms({
    poId: isEdit ? Number(id) : null,
    supplierId,
    savedSupplierId: (existing.data as { supplier_id?: number } | undefined)?.supplier_id ?? null,
    frozen: editingIssued,
    mayEdit: can('po_terms.edit'),
  });

  /** The Save, as sent: only what the user entered, so pressing again with the same
      details is the same submission (lib/submission.ts). */
  const buildPayload = (issue: boolean): PoPayload => ({
    poDate, ...(!isEdit && mode === 'direct' ? { indentTypeId: directIndentTypeId } : {}), supplierId,
    ...(isEdit ? {} : { currencyCode: orderCurrency }),
    issue, ...poTerms.payload(),
    deliveryDate: expectedDate || null,
    additionalExpectedDate: additionalExpectedDate || null,
    quotationNo: quotationNo.trim() || null,
    quotationDate: quotationDate || null,
    remarks: remarks.trim(),
    requesterUserId,
    freightGstPct: Number(freightGstPct || 0),
    packingGstPct: Number(packingGstPct || 0),
    insuranceGstPct: Number(insuranceGstPct || 0),
    // The version this form was filled from: a save over someone else's is refused (409).
    ...(isEdit ? { expectedUpdatedAt: edit.version } : {}),
    ...(editingIssued ? { amendReason: amendReason.trim() } : {}),
    lines: itemLines.map((l) => ({
      ...(l.id != null ? { id: l.id } : {}),
      itemId: l.itemId, poQty: l.poQty.trim(), uomId: l.uomId,
      // The GST shown is the GST saved: a 0 typed for an exempt item stays 0.
      rate: l.rate, discountPct: l.discountPct || '0', gstPct: l.gstPct.trim(),
      ...(l.gstSource ? { gstSource: l.gstSource } : {}),
      itemSpecification: l.itemSpecification,
      remarks: l.remarks.trim(),
      deliveryDate: expectedDate || null,
      hsnCode: l.hsnCode ? l.hsnCode.trim() : undefined,
      sources: l.sources.map((s) => ({ indentLineId: s.indentLineId, consumedQty: s.consumedQty })),
      // A Direct Maintenance line's machine, and its URS when filled or changed here; a line from indents takes its indents'.
      ...(isDirectLine(l)
        ? (lineUrsApplies(l) ? lineUrsPayload(l) : { machineId: l.machineId })
        : {}),
      ...vendorsPayload(l.vendors),
    })),
    discount, freight, packing, insurance,
  });

  // A new PO is saved once however often it is sent: a double click sends nothing the
  // second time, and pressing again after a time-out, a lost answer or a reload of the
  // page (same details) carries the same Idempotency-Key, so the server answers with the
  // first PO instead of a second one drawing the indents again. The quantities drawn are
  // read from the ticked lines as they were ticked, so a repeat sends the same payload.
  // An edit (PUT) replaces the draft's lines and creates nothing; it only needs the guard.
  const save = useSubmitOnce({
    formId: isEdit ? undefined : 'po-create',
    send: (payload: PoPayload, key) => (isEdit
      ? api.put<{ id: number; po_no: string }>(`/purchase-orders/${id}`, payload)
      : api.post<{ id: number; po_no: string }>('/purchase-orders', payload, { idempotencyKey: key })),
    onSuccess: (res, payload) => {
      setReview(null);
      setValueAsk(null);
      toast.success(payload.issue ? 'Purchase order issued' : editingIssued ? 'Amendment saved' : 'Purchase order saved', res.po_no);
      void qc.invalidateQueries({ queryKey: ['purchase-orders'] });
      // The PO screen and this form read ['purchase-order', id], which ['purchase-orders']
      // does not cover: after an edit the PO screen showed the copy from before it.
      void qc.invalidateQueries({ queryKey: ['purchase-order'] });
      void qc.invalidateQueries({ queryKey: ['indents'] });
      void qc.invalidateQueries({ queryKey: ['indents-eligible-lines'] });
      void qc.invalidateQueries({ queryKey: ['home-work'] });
      // The PO screen opens with its number, step 4 (Print/View) and what comes next,
      // including the other suppliers' items that still wait for their own PO.
      const others = splitBySupplier(blockedRows);
      const state: SavedPoState = {
        justSaved: payload.issue ? 'issued' : 'draft',
        ...(blockedRows.length > 0 ? { otherSupplierWaiting: { items: blockedRows.length, suppliers: others.named.map((s) => s.supplierName) } } : {}),
      };
      navigate(`/purchase-orders/${res.id}`, { state });
    },
    onError: (err, payload) => {
      // Owner 5-Dec-2026: the amendment changes the value of goods already received. Nothing was saved;
      // the same amendment goes again once the user has seen each receipt's value before and after.
      if (err instanceof ApiError && err.status === 409 && (err.details as { rule?: string } | undefined)?.rule === 'RECEIVED_VALUE_CONFIRMATION_REQUIRED') {
        setReview(null);
        setValueAsk({ lines: ((err.details as { lines?: ReceivedValueChangeView[] }).lines ?? []), payload });
        return;
      }
      // Owner rule 3-Dec-2026: the server found lines over their indents' pending quantity.
      // Nothing was saved; the same PO goes again once the user confirms the excess with a reason.
      const excess = excessLinesFromError(err);
      if (excess) {
        setExcessAsk({ lines: excess, send: (c) => save.submit(withExcess(payload, c) as PoPayload) });
        return;
      }
      // Saved or not is not known (no answer, a server failure, still saving): the check
      // stays open, so the same "Yes" sends the same submission again and the server
      // answers with the first PO. A refusal saved nothing: back to the form to fix it.
      if (!isOutcomeUnknown(err)) setReview(null);
      if (isStaleEdit(err)) edit.markChanged();
      if (err instanceof ApiError) {
        setErrors(err.fieldErrors);
        // A new item without its URS, or a URS field refused: that line's URS form opens with the issue on its field.
        const n = firstLineNeedingUrs(err.fieldErrors);
        const uid = n != null ? itemLines[n]?.uid : undefined;
        if (uid) urs.open(uid);
      }
      toast.fromError(err);
    },
  });

  /** Checks the form, then shows the "check before saving" summary. Nothing is saved here. */
  function attemptSave(issue: boolean) {
    const issues: Record<string, string> = {};
    if (!isEdit && mode === 'direct' && directIndentTypes.options.length > 0 && !directIndentTypeId) {
      issues.indentTypeId = 'Select an Indent Type (always kept same as PO Type).';
    }
    if (!supplierId) issues.supplierId = 'Choose the supplier.';
    if (!isEdit && orderCurrency !== BASE_CURRENCY && rateValue(activeExchangeRate) == null) {
      issues.currencyCode = `No exchange rate is set for ${orderCurrency}. An admin must set it in Settings > Exchange Rates before a ${orderCurrency} purchase order can be created.`;
    }
    if (!expectedDate) issues.expectedDate = 'Primary expected delivery date is required.';
    if (additionalExpectedDate && expectedDate && additionalExpectedDate < expectedDate) {
      issues.additionalExpectedDate = 'Additional expected date cannot be earlier than primary expected date.';
    }
    setSaveAttempted(true);
    if (itemLines.length === 0) issues.lines = mode === 'indent'
      ? 'Tick at least one indent item, then enter its rate.'
      : 'Add at least one item with a quantity and a rate.';
    const noRate = lines.find((l) => l.itemId && l.rate === '');
    if (noRate) issues.lines = `Enter the rate for ${noRate.itemCode}.`;
    const badGst = lines.find((l) => l.itemId && (l.gstPct.trim() === '' || !(Number(l.gstPct) >= 0 && Number(l.gstPct) <= 100)));
    if (badGst) issues.lines = `Enter the GST % for ${badGst.itemCode} (0 to 100; 0 for an exempt item).`;
    if (qtyCheck.message) issues.lines = `${qtyCheck.message} To leave an item out, remove its line.`;
    // More than the indents still have waiting is no longer refused (owner rule 3-Dec-2026): the
    // line shows an amber warning and saving asks for the confirmation and its reason.
    const belowReceived = lines.find((l) => compareQty(l.poQty, l.receivedQty) < 0);
    if (belowReceived) {
      issues.lines = `${belowReceived.itemCode || 'A line'} already has ${qty(belowReceived.receivedQty)} received — quantity cannot go below that.`;
    }
    // One supplier per PO: the server refuses it too, and nothing is saved.
    if (!isEdit && mode === 'indent' && mixedSuppliers) issues.lines = supplierNote?.text ?? 'One purchase order can have only one supplier.';
    // One Indent Type per PO (its indents'): the server refuses the mix too (PO_MIXED_INDENT_TYPES).
    if (!isEdit && mode === 'indent' && mixedTypes) {
      issues.lines = 'One purchase order has one Indent Type. Keep one type\'s items and make a separate purchase order for the others.';
    }
    const badVendor = itemLines.find((l) => vendorsProblem(l.vendors) != null);
    if (badVendor && !issues.lines) issues.lines = `${badVendor.itemCode || 'A line'}: ${vendorsProblem(badVendor.vendors)}`;
    // A Direct Maintenance line's new item needs its URS before the order is issued (the server's rule, said before it is asked).
    const missingUrs = issue ? linesMissingUrs(itemLines, (l) => lineUrsApplies(l)) : [];
    if (missingUrs.length > 0 && !issues.lines) issues.lines = missingUrsMessage(missingUrs, 'purchase order', 'issued');
    setErrors(issues);
    if (Object.keys(issues).length > 0) {
      toast.error('Please complete the purchase order', Object.values(issues)[0]);
      // Only the URS is missing: its forms open, one after another.
      if (missingUrs.length > 0 && Object.keys(issues).length === 1) urs.openInTurn(missingUrs.map((l) => l.uid));
      return;
    }
    setReview({ issue });
  }

  if (isEdit && existing.error && !edit.filled) return <ErrorState error={existing.error} onRetry={() => void existing.refetch()} />;
  if (isEdit && !edit.filled) return <LoadingBlock label="Loading purchase order…" />;

  // Owner, 2026-12-01 evening: a PO's type is its indents' Indent Type, shown read-only. A saved
  // PO shows its own (an older PO without one, its legacy PO type); it never changes on edit.
  const savedTypeName = (existing.data as { po_type_name?: string | null } | undefined)?.po_type_name ?? null;
  const indentTypeDisplay = isEdit ? savedTypeName ?? ''
    : mode === 'direct' ? directIndentTypes.options.find((o) => o.value === directIndentTypeId)?.label ?? ''
      : pickedIndentTypes.length === 0 ? ''
        : pickedIndentTypes.length === 1 ? pickedIndentTypes[0]!
          : 'Multiple';

  const pickedText = selectionText(picked, indentIdOf, 'Indent');
  const onSelectStep = !isEdit && mode === 'indent' && indentSubTab === 'select';
  const showForm = isEdit || mode === 'direct' || (mode === 'indent' && indentSubTab === 'build');
  const stepIndex = poFormStep({
    mode: mode === 'indent' ? 'indent' : 'direct', selecting: onSelectStep, reviewing: review !== null,
    hasItems: lines.some((l) => l.itemId != null),
  });
  /**
   * What is wrong with a line's quantity: the server's word on the last save (it numbers the lines
   * sent, i.e. the item lines), else the form's own check once a save was tried.
   */
  const lineProblem = (uid: string): string | undefined => {
    const n = itemLines.findIndex((x) => x.uid === uid);
    return (n >= 0 ? errors[`lines.${n}.poQty`] : undefined) ?? (saveAttempted ? qtyCheck.problems.get(uid) : undefined);
  };
  // The check before saving shows what stays waiting on the indents (a part order) on a new PO from indents.
  const showLeft = !isEdit && mode === 'indent';
  const reviewCols = showLeft ? 9 : 8;

  const backToList = () => navigate('/purchase-orders');

  return (
    <>
      <PageHeader
        title={editingIssued ? 'Amend Purchase Order' : isEdit ? 'Edit Purchase Order' : 'Create Purchase Order'}
        subtitle={
          editingIssued ? 'This order is issued: add, remove or change lines, quantities and rates. The reason you give is recorded with the old and new values.'
            : isEdit ? 'Change what is needed, then save.'
            : mode === 'choose' ? 'First choose how you want to make this purchase order.'
              : mode === 'indent' ? 'From Indent — order material that was asked for in an approved indent.'
                : 'Direct PO — order material without an indent.'
        }
        breadcrumbs={[{ label: 'Purchase Order', to: '/purchase-orders' }, { label: editingIssued ? 'Amend' : isEdit ? 'Edit' : 'Create' }]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={backToList}>Cancel</Button>
            {showForm && (
              <>
                <Button variant={editingIssued ? 'primary' : 'secondary'} size="sm" icon={<Save size={13} />}
                        disabled={save.isPending}
                        onClick={() => attemptSave(false)}>
                  {editingIssued ? 'Save changes' : 'Save draft'}
                </Button>
                {!editingIssued && can('po.approve') && (
                  <Button variant="primary" size="sm" icon={<Send size={13} />}
                          disabled={save.isPending}
                          onClick={() => attemptSave(true)}>
                    Issue purchase order
                  </Button>
                )}
              </>
            )}
          </>
        }
      />

      {edit.changedElsewhere && <EditConflictNotice what="This purchase order" onReload={edit.reload} />}
      {editingIssued && (
        <HelpStrip tone="info">
          You are amending an issued order. Lines can be added, removed or changed; a line with goods received cannot be
          removed, keeps its unit, and its quantity cannot go below what was received.
          {hasAnyReceipt ? ' The supplier stays: goods were already received from it.' : ''}
          {' '}A new rate, discount or GST on a received line changes the value of those receipts: you are asked to confirm it.
          Received quantities and stock are never changed here.
        </HelpStrip>
      )}

      {/* ── One entry point, two clearly explained ways ───────────────────────── */}
      {!isEdit && mode === 'choose' && (
        <>
          <HelpStrip>
            <strong>How do you want to make this purchase order?</strong> Choose one. You can come back and choose the other.
          </HelpStrip>
          <ChoiceCards
            onChoose={(k) => chooseMode(k as Mode)}
            choices={[
              {
                key: 'indent',
                title: 'From Indent',
                text: 'Use this when the material was already asked for in an approved indent. You can take one indent, many indents, or only some items.',
                icon: <GitMerge size={28} />,
                go: 'Choose indent items',
                note: eligible.isLoading ? 'Checking what is waiting…'
                  : eligible.error ? 'Could not check what is waiting.'
                    : eligibleTotal === 0 ? 'No indent items are waiting for a purchase order right now.'
                      : `${countWords(eligibleTotal, 'item')} from ${countWords(indentGroups.length, 'Indent')} ${eligibleTotal === 1 ? 'is' : 'are'} waiting.`,
              },
              {
                key: 'direct',
                title: 'Direct PO',
                text: 'Use this when there is no indent for this material. You search the item and enter the quantity yourself.',
                icon: <ShoppingCart size={28} />,
                go: 'Add items',
              },
            ]}
          />
        </>
      )}

      {!isEdit && mode !== 'choose' && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 'var(--sp-3)', marginBottom: 'var(--sp-2)' }}>
          <div className="grow">
            {/* The owner's four steps; 4. Print/View is the PO's own screen once it is saved. */}
            <StepBar current={stepIndex} label="Purchase order steps" />
          </div>
          <Button variant="ghost" size="sm" onClick={() => chooseMode('choose')} style={{ marginBottom: 'var(--sp-4)' }}>
            {mode === 'indent' ? 'Switch to Direct PO or go back' : 'Switch to From Indent or go back'}
          </Button>
        </div>
      )}

      {/* ── Step 1 (From Indent): tick what to order ──────────────────────────────
          A long list must never push the PO details down the page, so choosing
          items is its own step rather than a block stacked above the form. */}
      {onSelectStep && (
        <>
          <HelpStrip>
            <strong>Tick what you want to order.</strong> Tick an <strong>indent</strong> to take all of its items,
            or tick single <strong>items</strong>. Items from many indents go on <strong>one</strong> purchase
            order, if they are for <strong>one supplier</strong>.
          </HelpStrip>

          {/* Items for two named suppliers (they arrived ticked from a link): one PO is for one
              supplier, so the user keeps one supplier's items and orders the rest separately. */}
          {mixedSuppliers && (
            <HelpStrip tone="danger">
              <div>{supplierNote?.text}</div>
              <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap', marginTop: 'var(--sp-2)' }}>
                {pickedSplit.named.map((s) => (
                  <Button key={s.supplierId} variant="secondary" onClick={() => { setPicked((prev) => keepOnlySupplier(prev, s.supplierId)); setSelectNote(null); }}>
                    Keep only {s.supplierName} items ({count(s.lineCount)})
                  </Button>
                ))}
              </div>
            </HelpStrip>
          )}
          {!mixedSuppliers && held && blockedRows.length > 0 && (
            <HelpStrip>
              You chose items for <strong>{held.name}</strong>. Items of indents that name another supplier are greyed out:
              one purchase order is for one supplier. Make a separate purchase order for them after this one.
            </HelpStrip>
          )}
          {/* Items of two Indent Type series (they arrived ticked from a link): a PO is numbered in its indents' series. */}
          {mixedTypes && (
            <HelpStrip tone="danger">
              <div>
                These items are of {pickedTypes.types.length} Indent Type series ({pickedTypes.types.map((t) => t.indentTypeName).join(', ')}).
                A purchase order is numbered in one series, its indents&apos;. Keep one series&apos; items, and make a separate purchase order for the others.
              </div>
              <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap', marginTop: 'var(--sp-2)' }}>
                {pickedTypes.types.map((t) => (
                  <Button key={t.series} variant="secondary" onClick={() => { setPicked((prev) => keepOnlyIndentType(prev, t.series)); setSelectNote(null); }}>
                    Keep only {t.indentTypeName} items ({count(t.lineCount)})
                  </Button>
                ))}
              </div>
            </HelpStrip>
          )}
          {!mixedTypes && heldType && typeBlockedRows.length > 0 && (
            <HelpStrip>
              You chose items of Indent Type <strong>{heldType.name}</strong>. Items of indents of another Indent Type are greyed
              out: a purchase order&apos;s type is its indents&apos; Indent Type. Make a separate purchase order for them.
            </HelpStrip>
          )}

          <Card>
            <div className="row" style={{ padding: 'var(--sp-3) var(--sp-4)', gap: 'var(--sp-2)', flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ position: 'relative', flex: '1 1 260px', maxWidth: 460 }}>
                <Search size={15} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-400)' }} aria-hidden />
                <Input
                  value={pickSearch}
                  onChange={(e) => setPickSearch(e.target.value)}
                  placeholder="Search by indent no. or item…"
                  style={{ paddingLeft: 36, height: 42, fontSize: 'var(--text-md)' }}
                  aria-label="Search indent items"
                />
              </div>
              {/* View Mode Toggle: Item-Wise (Recommended) vs Indent-Wise */}
              <div className="row items-center" style={{ gap: 4, background: 'var(--surface-sunken, #f1f5f9)', padding: 3, borderRadius: 'var(--radius-sm, 6px)' }}>
                <Button
                  type="button"
                  variant={pickerViewMode === 'item' ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setPickerViewMode('item')}
                >
                  Group by Item (Recommended)
                </Button>
                <Button
                  type="button"
                  variant={pickerViewMode === 'indent' ? 'primary' : 'ghost'}
                  size="sm"
                  onClick={() => setPickerViewMode('indent')}
                >
                  Group by Indent
                </Button>
              </div>
              {/* Select All / Clear Selection where the list starts, so they are easy to find. */}
              <Button variant="secondary" icon={<ListChecks size={16} />} disabled={eligibleRows.length === 0} onClick={pickAll}>
                Select All
              </Button>
              <Button variant="secondary" icon={<X size={16} />} disabled={picked.size === 0} onClick={clearPicks}>
                Clear Selection
              </Button>
            </div>
            {selectNote && (
              <div role="status" style={{ padding: '0 var(--sp-4) var(--sp-3)' }}>
                <HelpStrip tone={selectNote.includes('not selected') ? 'warning' : 'success'}>{selectNote}</HelpStrip>
              </div>
            )}

            {eligible.isLoading ? (
              <LoadingBlock height={200} label="Loading indent items…" />
            ) : eligible.error ? (
              <ErrorState error={eligible.error} onRetry={() => void eligible.refetch()} />
            ) : eligibleRows.length === 0 ? (
              <EmptyState
                icon={<GitMerge />}
                title={pickTerm ? 'Nothing matches your search' : 'No indent items are waiting'}
                message={pickTerm
                  ? 'Try a different indent number or item name.'
                  : 'Only indent lines an authorised HOD has approved can be ordered; lines awaiting HOD approval are listed under Indent lines pending for PO. If there is no indent for this material, use Direct PO.'}
                action={pickTerm
                  ? <Button variant="secondary" onClick={() => setPickSearch('')}>Clear search</Button>
                  : <Button variant="primary" onClick={() => chooseMode('direct')}>Use Direct PO</Button>}
              />
            ) : (
              <div className="pick-wrap">
                <table className="pick-table">
                  {pickerViewMode === 'item' ? (
                    <>
                      <thead>
                        <tr>
                          <th style={{ width: 46 }} />
                          <th>Item Code / Description</th>
                          <th>Category / UOM</th>
                          <th className="right">Contributing Indents</th>
                          <th className="right">Asked Qty</th>
                          <th className="right">Ordered Qty</th>
                          <th className="right">Pending Qty</th>
                          <th className="right">Live Stock</th>
                          <th className="right">Pending GRN</th>
                          <th style={{ width: 140, textAlign: 'center' }}>Sources</th>
                        </tr>
                      </thead>
                      <tbody>
                        {itemGroups.map((g) => {
                          const head = g.rows[0]!;
                          const canPick = (r: EligibleLine) => blockReason(r, picked) === null;
                          const state = groupState(picked, g.rows, lineIdOf, canPick);
                          const pickable = g.rows.some((r) => canPick(r) || picked.has(r.indent_line_id));
                          const isExpanded = expandedItemIds.has(head.item_id);
                          const totalAsked = g.rows.reduce((s, r) => s + Number(r.indent_qty || 0), 0);
                          const totalOrdered = g.rows.reduce((s, r) => s + Number(r.ordered_qty || 0), 0);
                          const totalPending = g.rows.reduce((s, r) => s + Number(r.pending_qty || 0), 0);
                          return [
                            <tr key={`item-${head.item_id}`} className={`pick-group ${pickable ? '' : 'is-blocked'}`}
                                tabIndex={0}
                                onClick={() => { if (pickable) pickIndent(g.rows); }}
                                onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                                  onToggle: pickable ? () => pickIndent(g.rows) : undefined,
                                  onEnter: () => toggleExpandItem(head.item_id),
                                  disabled: !pickable,
                                })}>
                              <td>
                                <TriCheck state={state} disabled={!pickable} onChange={() => pickIndent(g.rows)}
                                          label={`Select all indent quantities for item ${head.item_code}`} />
                              </td>
                              <td>
                                <div className="cell-code" style={{ fontSize: 'var(--text-md)', fontWeight: 700 }}>{head.item_code}</div>
                                <div style={{ fontWeight: 600 }}>{head.item_description}</div>
                                {head.item_specification && (
                                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{head.item_specification}</div>
                                )}
                              </td>
                              <td style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                                {[head.indent_type_name, head.uom_code].filter(Boolean).join(' · ') || '—'}
                              </td>
                              <td className="right" style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                                {countWords(g.rows.length, 'indent')}
                              </td>
                              <td className="right num">{qty(totalAsked)}</td>
                              <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(totalOrdered)}</td>
                              <td className="right num" style={{ fontWeight: 700, color: 'var(--warning-700)' }}>
                                {qty(totalPending)} {text(head.uom_code)}
                              </td>
                              <td className="right num cell-muted">{head.live_stock_qty != null ? qty(head.live_stock_qty) : '—'}</td>
                              <td className="right num" style={{ color: Number(head.pending_grn_qty ?? 0) > 0 ? 'var(--info-700, var(--ink-700))' : 'var(--text-muted)', fontWeight: Number(head.pending_grn_qty ?? 0) > 0 ? 600 : 400 }}>
                                {head.pending_grn_qty != null ? qty(head.pending_grn_qty) : '—'}
                              </td>
                              <td style={{ textAlign: 'center' }}>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  icon={isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleExpandItem(head.item_id);
                                  }}
                                  title={isExpanded ? 'Hide indent sources' : 'Review contributing indents'}
                                >
                                  {isExpanded ? 'Hide' : `Review (${g.rows.length})`}
                                </Button>
                              </td>
                            </tr>,
                            ...(isExpanded ? g.rows.map((r) => {
                              const on = picked.has(r.indent_line_id);
                              const blocked = !on && !canPick(r);
                              return (
                                <tr key={r.indent_line_id} className={`pick-line ${on ? 'is-picked' : ''} ${blocked ? 'is-blocked' : ''}`}
                                    style={{ background: 'var(--surface-zebra, #f8fafc)' }}
                                    tabIndex={0}
                                    onClick={() => pickLine(r)}
                                    onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                                      onToggle: () => pickLine(r),
                                      disabled: blocked,
                                    })}>
                                  <td style={{ paddingLeft: 26 }}>
                                    <input type="checkbox" className="pick-check" checked={on} disabled={blocked}
                                           aria-label={`Select indent ${r.indent_no}`}
                                           onChange={() => pickLine(r)} onClick={(e) => e.stopPropagation()} />
                                  </td>
                                  <td colSpan={2}>
                                    <span className="cell-code" style={{ fontSize: 'var(--text-sm)' }}>{r.indent_no}</span>
                                    <span style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)', marginLeft: 8 }}>
                                      {formatDate(r.indent_date)}
                                      {r.department_name ? ` · ${r.department_name}` : ''}
                                      {r.suggested_supplier_name ? ` · Supplier: ${r.suggested_supplier_name}` : ' · No supplier named'}
                                    </span>
                                    {blocked && held && (
                                      <div className="pick-reason" style={{ fontSize: 'var(--text-xs)' }}>
                                        Names {r.suggested_supplier_name || 'different supplier'}. One PO per supplier ({held.name}).
                                      </div>
                                    )}
                                  </td>
                                  <td className="right" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                                    Line #{r.line_no}
                                  </td>
                                  <td className="right num" style={{ fontSize: 'var(--text-sm)' }}>{qty(r.indent_qty)}</td>
                                  <td className="right num" style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>{qty(r.ordered_qty)}</td>
                                  <td className="right num" style={{ fontSize: 'var(--text-sm)', fontWeight: 600, color: 'var(--warning-700)' }}>
                                    {qty(r.pending_qty)} {text(r.uom_code)}
                                    {r.approved_qty != null && Number(r.approved_qty) !== Number(r.indent_qty) && (
                                      <div style={{ fontSize: 'var(--text-2xs)', fontWeight: 400, color: 'var(--text-muted)' }}>of {qty(r.approved_qty)} HOD-approved</div>
                                    )}
                                  </td>
                                  <td />
                                </tr>
                              );
                            }) : []),
                          ];
                        })}
                      </tbody>
                    </>
                  ) : (
                    <>
                      <thead>
                        <tr>
                          <th style={{ width: 46 }} />
                          <th>Indent / Item</th>
                          <th>Department</th>
                          <th className="right">Asked</th>
                          <th className="right">Already ordered</th>
                          <th className="right">Waiting to order</th>
                          <th className="right">Live Stock</th>
                          <th className="right">Pending GRN</th>
                        </tr>
                      </thead>
                      <tbody>
                        {indentGroups.map((g) => {
                          const head = g.rows[0]!;
                          const canPick = (r: EligibleLine) => blockReason(r, picked) === null;
                          const state = groupState(picked, g.rows, lineIdOf, canPick);
                          const pickable = g.rows.some((r) => canPick(r) || picked.has(r.indent_line_id));
                          return [
                            <tr key={`g${g.key}`} className={`pick-group ${pickable ? '' : 'is-blocked'}`}
                                tabIndex={0}
                                onClick={() => { if (pickable) pickIndent(g.rows); }}
                                onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                                  onToggle: pickable ? () => pickIndent(g.rows) : undefined,
                                  disabled: !pickable,
                                })}>
                              <td>
                                <TriCheck state={state} disabled={!pickable} onChange={() => pickIndent(g.rows)}
                                          label={`Select all items of indent ${head.indent_no}`} />
                              </td>
                              <td colSpan={2}>
                                <span className="cell-code" style={{ fontSize: 'var(--text-md)' }}>{head.indent_no}</span>
                                <span style={{ fontWeight: 400, color: 'var(--text-muted)', marginLeft: 10 }}>
                                  {formatDate(head.indent_date)}
                                  {head.indent_type_name ? ` · ${head.indent_type_name}` : ''}
                                  {head.suggested_supplier_name ? ` · Supplier: ${head.suggested_supplier_name}` : ' · No supplier named'}
                                </span>
                                {!pickable && held && otherSupplierReason(head, picked, lineIdOf) !== null && (
                                  <span className="pick-reason">
                                    This indent names {head.suggested_supplier_name}. One purchase order is for one supplier
                                    ({held.name}). Make a separate purchase order for it.
                                  </span>
                                )}
                                {!pickable && heldType && otherIndentTypeReason(head, picked, lineIdOf) !== null && (
                                  <span className="pick-reason">
                                    This indent is in the {seriesOfIndentLine(head)} series (Indent Type {head.indent_type_name ?? 'none'}).
                                    One purchase order is numbered in one Indent Type series ({heldType.name}). Make a separate purchase order for it.
                                  </span>
                                )}
                              </td>
                              <td colSpan={5} className="right" style={{ fontWeight: 400, color: 'var(--text-muted)' }}>
                                {!pickable ? (blockReason(head, picked) ?? 'Another supplier').split(':')[0]
                                  : state === 'all' ? 'All items selected'
                                    : state === 'some' ? 'Some items selected'
                                      : `${countWords(g.rows.length, 'item')} — tick to take all`}
                              </td>
                            </tr>,
                            ...g.rows.map((r) => {
                              const on = picked.has(r.indent_line_id);
                              // The other-supplier reason is stated once, on the indent row above.
                              const blocked = !on && !canPick(r);
                              return (
                                <tr key={r.indent_line_id} className={`pick-line ${on ? 'is-picked' : ''} ${blocked ? 'is-blocked' : ''}`}
                                    tabIndex={0}
                                    onClick={() => pickLine(r)}
                                    onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                                      onToggle: () => pickLine(r),
                                      disabled: blocked,
                                    })}>
                                  <td style={{ paddingLeft: 26 }}>
                                    <input type="checkbox" className="pick-check" checked={on} disabled={blocked}
                                           aria-label={`Select ${r.item_code} from indent ${r.indent_no}`}
                                           onChange={() => pickLine(r)} onClick={(e) => e.stopPropagation()} />
                                  </td>
                                  <td>
                                    <div className="cell-code">{r.item_code}</div>
                                    <div style={{ fontWeight: 600 }}>{r.item_description}</div>
                                    {r.item_specification && (
                                      <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.item_specification}</div>
                                    )}
                                  </td>
                                  <td style={{ color: 'var(--text-muted)', fontSize: 'var(--text-sm)' }}>
                                    {[r.department_name, r.cost_centre_name].filter(Boolean).join(' · ') || '—'}
                                  </td>
                                  <td className="right num">{qty(r.indent_qty)} {text(r.uom_code)}</td>
                                  <td className="right num" style={{ color: 'var(--text-muted)' }}>{qty(r.ordered_qty)}</td>
                                  <td className="right num" style={{ fontWeight: 700, color: 'var(--warning-700)' }}>
                                    {qty(r.pending_qty)} {text(r.uom_code)}
                                    {r.approved_qty != null && Number(r.approved_qty) !== Number(r.indent_qty) && (
                                      <div style={{ fontSize: 'var(--text-2xs)', fontWeight: 400, color: 'var(--text-muted)' }}>of {qty(r.approved_qty)} HOD-approved</div>
                                    )}
                                  </td>
                                  <td className="right num cell-muted">{r.live_stock_qty != null ? qty(r.live_stock_qty) : '—'}</td>
                                  <td className="right num" style={{ color: Number(r.pending_grn_qty ?? 0) > 0 ? 'var(--info-700, var(--ink-700))' : 'var(--text-muted)', fontWeight: Number(r.pending_grn_qty ?? 0) > 0 ? 600 : 400 }}>
                                    {r.pending_grn_qty != null ? qty(r.pending_grn_qty) : '—'}
                                  </td>
                                </tr>
                              );
                            }),
                          ];
                        })}
                      </tbody>
                    </>
                  )}
                </table>
              </div>
            )}
            {eligibleTotal > eligibleRows.length && (
              <div style={{ padding: 'var(--sp-3) var(--sp-4)', fontSize: 'var(--text-sm)', color: 'var(--text-muted)', borderTop: '1px solid var(--border-subtle)' }}>
                Showing the first {count(eligibleRows.length)} of {count(eligibleTotal)} waiting items. Use the search box to find the others.
              </div>
            )}
          </Card>

          <SelectionBar
            empty={picked.size === 0}
            text={pickedText}
            sub={picked.size === 0
              ? 'Tick an indent, or tick items, to continue.'
              : mixedSuppliers
                ? 'These items are for more than one supplier. Keep one supplier\'s items to continue.'
                : mixedTypes
                  ? 'These items are of more than one Indent Type. Keep one type\'s items to continue.'
                : `Indents: ${pickedIndentNos.join(', ')}${held ? ` · Supplier: ${held.name}` : ''}`}
          >
            {picked.size > 0 && (
              <Button variant="ghost" icon={<X size={14} />} onClick={clearPicks}>Clear Selection</Button>
            )}
            <Button variant="primary" size="lg" disabled={picked.size === 0 || mixedSuppliers || mixedTypes} iconRight={<ArrowRight size={16} />}
                    onClick={() => setIndentSubTab('build')}>
              Continue
            </Button>
          </SelectionBar>
        </>
      )}

      {/* ── PO details: step 2 (From Indent) / the only form (Direct PO, Edit) ── */}
      {showForm && (
        <div onKeyDown={handleFormKeyDown}>
      {!isEdit && mode === 'indent' && (
        <div className="row" style={{ gap: 8, marginBottom: 'var(--sp-4)', padding: 'var(--sp-3) var(--sp-4)', background: 'var(--bg-inset)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', flexWrap: 'wrap' }}>
          <GitMerge size={16} style={{ color: 'var(--brand-500)', flexShrink: 0 }} />
          <span style={{ fontSize: 'var(--text-md)' }}>
            <strong>{pickedText}</strong>: {pickedIndentNos.join(', ') || '—'}
          </span>
          <Button variant="secondary" size="sm" icon={<ArrowLeft size={13} />} onClick={() => setIndentSubTab('select')} style={{ marginLeft: 'auto' }}>
            Change items
          </Button>
        </div>
      )}

      {/* ── Header ────────────────────────────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader title="Purchase order header" subtitle="The PO number is issued by the system when you save" />
        <CardBody>
          <div className="form-grid">
            {mode === 'indent' && (
              <>
                <Field label="Indent no.">
                  <Input value={isEdit ? distinctIndents.join(', ') || 'Direct' : pickedIndentNos.join(', ')} disabled
                         title={isEdit ? distinctIndents.join(', ') : pickedIndentNos.join(', ')} />
                </Field>
              </>
            )}
            {!isEdit && mode === 'direct' ? (
              <Field label="Indent / PO type" required={directIndentTypes.options.length > 0} error={errors.indentTypeId} hint="Indent Type and PO Type are always kept the same">
                <Select value={directIndentTypeId ?? ''}
                        placeholder={directIndentTypes.isLoading ? 'Loading...' : 'Select type'}
                        onChange={(e) => setDirectIndentTypeId(e.target.value ? Number(e.target.value) : null)}
                        options={directIndentTypes.options} />
              </Field>
            ) : (
              <Field label="Indent / PO type" hint="Indent Type and PO Type are always kept the same">
                <Input value={text(indentTypeDisplay || null)} disabled />
              </Field>
            )}
            <Field label="PO date" required>
              <Input type="date" value={poDate} onChange={(e) => setPoDate(e.target.value)} />
            </Field>
            <Field label="PO no.">
              <Input value={isEdit ? String((existing.data as { po_no?: string })?.po_no ?? '') : 'Auto-generated'} disabled />
            </Field>
            <Field label="Primary Delivery Date" required error={errors.expectedDate} hint="Mandatory primary delivery date">
              <Input type="date" value={expectedDate} min={poDate} onChange={(e) => setExpectedDate(e.target.value)} />
            </Field>
            <Field label="Additional Delivery Date" error={errors.additionalExpectedDate} hint="Optional second delivery date">
              <Input type="date" value={additionalExpectedDate} min={expectedDate || poDate} onChange={(e) => setAdditionalExpectedDate(e.target.value)} />
            </Field>
            <Field label="Quotation No." hint="Supplier quotation reference (optional)">
              <Input value={quotationNo} maxLength={60} placeholder="Optional quotation no." onChange={(e) => setQuotationNo(e.target.value)} />
            </Field>
            <Field label="Quotation Date" hint="Optional quotation date">
              <Input type="date" value={quotationDate} onChange={(e) => setQuotationDate(e.target.value)} />
            </Field>
            <Field label="Supplier" required error={errors.supplierId} span={2}>
              <SupplierSelect
                value={supplierId}
                selectedName={selectedSupplier?.supplier_name}
                invalid={Boolean(errors.supplierId)}
                disabled={editingIssued && hasAnyReceipt}
                verifiedOnly
                onChange={(next, supplier) => { supplierManualRef.current = true; chooseSupplier(next, supplier); }}
              />
            </Field>
            <Field label="Payment terms" hint="From the Terms & Conditions below">
              <Input value={poTerms.paymentSummary || '—'} disabled title={poTerms.paymentSummary || undefined} />
            </Field>
            <Field
              label="Order currency"
              error={errors.currencyCode}
              hint={
                orderCurrency === BASE_CURRENCY
                  ? 'All amounts are stored and printed in INR'
                  : hasForeignRate
                    ? `${rateLabel(orderCurrency, activeExchangeRate)} (${isEdit ? 'fixed when the PO was created' : 'fixed when the PO is created'})`
                    : `No exchange rate set for ${orderCurrency} — set it in Admin > Settings > Exchange Rates`
              }
            >
              <Select
                value={orderCurrency}
                disabled={isEdit}
                invalid={Boolean(errors.currencyCode)}
                onChange={(e) => { currencyManualRef.current = true; setOrderCurrency(e.target.value || BASE_CURRENCY); }}
                options={currencyOptions}
              />
            </Field>
            <Field label="Requested By" error={errors.requesterUserId} hint="The employee this order is for (optional)">
              <RequesterSelect
                value={requesterUserId}
                selectedName={requesterName}
                invalid={Boolean(errors.requesterUserId)}
                onChange={(uid, u) => { setRequesterUserId(uid); setRequesterName(u?.employeeName ?? null); }}
              />
            </Field>
            <Field label="Remark" span={2} hint="Optional remark or note for this purchase order">
              <Input
                value={remarks}
                placeholder="Optional remarks"
                onChange={(e) => {
                  remarksManualRef.current = true;
                  setRemarks(e.target.value);
                }}
              />
            </Field>
            {orderCurrency !== BASE_CURRENCY && !isEdit && !hasForeignRate && (
              <div className="field-span-full">
                <HelpStrip tone="danger">
                  No exchange rate is set for <strong>{orderCurrency}</strong>. An admin must set it in{' '}
                  <strong>Settings &gt; Exchange Rates</strong> before a {orderCurrency} purchase order can be created.
                </HelpStrip>
              </div>
            )}
            {orderCurrency !== BASE_CURRENCY && hasForeignRate && (
              <div className="field-span-full">
                <HelpStrip tone="info">
                  Order currency: <strong>{orderCurrency}</strong> · Exchange rate:{' '}
                  <strong>{rateLabel(orderCurrency, activeExchangeRate)}</strong> (fixed when the PO is created).
                  PO PDFs download in {orderCurrency}; database records and Google Sheets stay in INR.
                </HelpStrip>
              </div>
            )}
            {selectedSupplier && (
              <div className="field-span-full" style={{
                display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 'var(--sp-2) var(--sp-4)',
                padding: 'var(--sp-3)', background: 'var(--surface-2)', borderRadius: 'var(--radius-sm)',
                fontSize: 'var(--text-sm)', color: 'var(--text-muted)',
              }}>
                <div><strong style={{ color: 'var(--text)' }}>Address:</strong> {text([selectedSupplier.address, selectedSupplier.city, selectedSupplier.state].filter(Boolean).join(', '))}</div>
                <div><strong style={{ color: 'var(--text)' }}>GSTIN:</strong> {text(selectedSupplier.gst_no)}</div>
                <div><strong style={{ color: 'var(--text)' }}>Mobile:</strong> {text(selectedSupplier.mobile_no)}</div>
                <div><strong style={{ color: 'var(--text)' }}>Email:</strong> {text(selectedSupplier.email)}</div>
              </div>
            )}
            {selectedSupplier && selectedSupplier.verification_status && selectedSupplier.verification_status !== 'VERIFIED' && (
              <div className="field-span-full" data-testid="po-supplier-unverified">
                <HelpStrip tone="danger">
                  {selectedSupplier.supplier_name} ({selectedSupplier.supplier_code}) is not a verified Supplier Master record ({selectedSupplier.verification_status}). Select a verified supplier or verify it in Supplier Master before saving.
                  {/* WP-SUP: where it is resolved. A new tab, so this PO is not lost. */}
                  {can('supplier.view') && (
                    <div className="row" style={{ gap: 'var(--sp-3)', flexWrap: 'wrap', marginTop: 4 }}>
                      <a href={`/masters/supplier-exceptions?supplier=${selectedSupplier.id}`} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit', textDecoration: 'underline', fontWeight: 600 }}>
                        Open Supplier Exceptions
                      </a>
                      <a href={`/masters/suppliers/${selectedSupplier.id}`} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit', textDecoration: 'underline', fontWeight: 600 }}>
                        Open in Supplier Master
                      </a>
                      <span style={{ opacity: 0.8 }}>(opens in a new tab)</span>
                    </div>
                  )}
                </HelpStrip>
              </div>
            )}
            {/* Which supplier the indents name, against the one this PO is for (rule B). */}
            {supplierNote && (
              <div className="field-span-full" data-testid="po-supplier-note">
                <HelpStrip tone={supplierNote.tone}>{supplierNote.text}</HelpStrip>
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {/* ── Lines ─────────────────────────────────────────────────────────── */}
      <Card>
        <CardHeader
          title="Purchase order lines"
          subtitle={`${itemLines.length} line(s)`}
          actions={
            // Owner 5-Dec-2026: an existing PO (from indents or Direct) takes more items and more indents on edit.
            mode === 'direct' || isEdit ? (
              <div className="row items-center" style={{ gap: 8 }}>
                {isEdit && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<GitMerge size={13} />}
                    onClick={() => { setMergePicked(new Map()); setMergeTerm(''); setMergeOpen(true); }}
                    title="Add the pending lines of one or more approved indents to this purchase order"
                  >
                    Add from pending indents
                  </Button>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Layers size={13} />}
                  onClick={() => setDirectMultiPickerOpen(true)}
                  title="Select multiple items from master"
                >
                  Add Multiple Items
                </Button>
                <Button variant="secondary" size="sm" icon={<Plus size={13} />} onClick={() => setLines((ls) => [...ls, newLine()])}>
                  Add line
                </Button>
              </div>
            ) : undefined
          }
        />
        <CardBody flush>
          {errors.lines && (
            <div style={{ padding: 'var(--sp-3) var(--sp-4)', background: 'var(--danger-50)', color: 'var(--danger-700)', fontSize: 'var(--text-sm)', borderBottom: '1px solid var(--danger-100)' }}>
              {errors.lines}
            </div>
          )}

          {lines.length === 0 ? (
            <EmptyState
              icon={mode === 'indent' ? <GitMerge /> : <Package />}
              title="No items yet"
              message={
                mode === 'indent'
                  ? 'Go back and tick the indent items you want to order.'
                  : 'Add an item, then enter its quantity and rate.'
              }
              action={mode === 'direct'
                ? <Button variant="primary" icon={<Plus size={14} />} onClick={() => setLines([newLine()])}>Add item</Button>
                : !isEdit ? <Button variant="primary" icon={<ArrowLeft size={14} />} onClick={() => setIndentSubTab('select')}>Choose items</Button> : undefined}
            />
          ) : (
            <div className="table-with-actions-rail">
              <div className="table-wrap">
                <table className="table table-compact table-fixed" ref={linesTableRef}>
                  <thead>
                    <tr>
                      <th style={{ width: 34 }}>#</th>
                      {mode === 'indent' && <th className="right" style={{ width: 90 }}>Indent Qty</th>}
                      <th style={{ width: 190 }}>Item Code</th>
                      <th style={{ width: 100 }}>HSN Code</th>
                      <th style={{ width: 220 }}>Item Description</th>
                      <th style={{ width: 190 }}>Item Specification</th>
                      <th style={{ width: 160 }}>Remarks</th>
                      <th style={{ width: 200 }}>Machine No.</th>
                      {mode === 'direct' && <th style={{ width: 130 }}>URS</th>}
                      <th style={{ width: 140 }}>Vendors (Opt.)</th>
                      <th className="right" style={{ width: 120, minWidth: 120 }}>PO Qty</th>
                      <th className="right" style={{ width: 85 }}>Live Qty</th>
                      <th className="right" style={{ width: 110 }}>Pending GRN Qty</th>
                      {hasForeignRate && <th className="right" style={{ width: 115 }}>Rate ({orderCurrency})</th>}
                      <th className="right" style={{ width: 115 }}>Rate/pc (INR)</th>
                      <th className="right" style={{ width: 95 }}>Discount %</th>
                      <th className="right" style={{ width: 115 }}>Final Rate/pc</th>
                      <th className="right" style={{ width: 120 }}>Amount</th>
                      <th className="right" style={{ width: 85 }}>GST %</th>
                      <th className="right" style={{ width: 115 }}>GST Amt</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((l, i) => (
                      <tr key={l.uid}>
                        <td className="cell-muted num">{i + 1}</td>
                        {mode === 'indent' && <td className="right num cell-muted">{l.indentQty ? qty(l.indentQty) : '—'}</td>}
                        <td>
                          <div className="row" style={{ gap: 4 }}>
                            <div className="grow" style={{ minWidth: 0 }}>
                              {l.id != null || l.fullSources.length > 0 || (mode === 'indent' && !isEdit) ? (
                                // A saved line's item is fixed: its receipts and history belong to it (lines F11).
                                <span className="cell-code" title={l.id != null ? 'A saved line keeps its item: remove it and add the other item as a new line' : undefined}>{l.itemCode}</span>
                              ) : (
                                // Searches the whole Item Master on the server; the
                                // line's own code/description keep an already-chosen
                                // item showing whatever the latest results are.
                                <ItemSelect
                                  value={l.itemId}
                                  selectedCode={l.itemCode}
                                  selectedDescription={l.itemDescription}
                                  indentTypeId={directIndentTypeId}
                                  allowUnclassified
                                  onChange={(itemId) => void selectDirectItem(l.uid, itemId)}
                                />
                              )}
                            </div>
                            {l.itemId != null && (
                              <Button variant="ghost" size="sm" title="Item history" icon={<History size={13} />}
                                      onClick={() => setHistoryItemId(l.itemId)} />
                            )}
                          </div>
                        </td>
                        <td>
                          <Input
                            className="input-sm font-mono"
                            value={l.hsnCode ?? ''}
                            maxLength={8}
                            placeholder="HSN"
                            onChange={(e) => updateLine(l.uid, { hsnCode: e.target.value.replace(/\D/g, '').slice(0, 8) })}
                            title="HSN code (4 to 8 digits)"
                          />
                        </td>
                        <td className="cell-wrap cell-strong">
                          {text(l.itemDescription)}
                          {mode === 'indent' && l.sources.length > 0 && (
                            <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', fontWeight: 400, marginTop: 2 }}>
                              {l.sources.map((s) => `${s.indentNo}→${qty(s.consumedQty)}`).join(', ')}
                            </div>
                          )}
                        </td>
                        <td>
                          <Input
                            value={l.itemSpecification}
                            onChange={(e) => updateLine(l.uid, { itemSpecification: e.target.value })}
                            placeholder="Specification for this PO"
                            title="Specific to this purchase order — does not change the Item Master"
                          />
                        </td>
                        <td>
                          <Input
                            className="input-sm"
                            value={l.remarks}
                            onChange={(e) => updateLine(l.uid, { remarks: e.target.value })}
                            placeholder="Line remark"
                          />
                        </td>
                        <td>
                          {isDirectLine(l) ? (
                            <>
                              <MachineSelect
                                value={l.machineId}
                                machineNo={l.machineNo}
                                invalid={Boolean(lineIssue(errors, itemLines.indexOf(l), 'machineId'))}
                                onChange={(machineId, m) => updateLine(l.uid, withLineMachine(l, machineId, m?.name ?? null, m?.departmentId ?? null))}
                              />
                              {lineIssue(errors, itemLines.indexOf(l), 'machineId') && (
                                <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>
                                  {lineIssue(errors, itemLines.indexOf(l), 'machineId')}
                                </div>
                              )}
                            </>
                          ) : (
                            // A line from indents: the machine is its indent lines' (chosen on the indent).
                            <span className="cell-muted" title="The machine of the indent line(s) this line orders">
                              {l.machineNo ?? l.sourceMachineNos ?? '—'}
                            </span>
                          )}
                        </td>
                        {mode === 'direct' && (
                          <td>
                            {isDirectLine(l) ? (
                              <UrsCell
                                line={l}
                                issue={lineIssue(errors, itemLines.indexOf(l), 'urs')}
                                onOpen={() => urs.open(l.uid)}
                                savesWith="order"
                                ursApplies={lineUrsApplies(l)}
                              />
                            ) : (
                              <span className="cell-muted" title="A line from an indent: its URS is on the indent line">—</span>
                            )}
                          </td>
                        )}
                        <td>
                          {(() => {
                            const summary = vendorsSummary(l.vendors);
                            const vErr = vendorIssue(errors, itemLines.indexOf(l)) ?? vendorsProblem(l.vendors) ?? undefined;
                            return (
                              <>
                                <Button
                                  type="button"
                                  variant={hasVendors(l.vendors) ? 'secondary' : 'ghost'}
                                  size="xs"
                                  onClick={() => setVendorsLineUid(l.uid)}
                                  title={summary || 'Optional Vendor 1, Vendor 2 & Final Vendor comparison'}
                                  style={{ maxWidth: 132, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                  {summary || 'Vendors…'}
                                </Button>
                                {vErr && (
                                  <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>
                                    {vErr}
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </td>
                        <td>
                          <QtyInput
                            className="input-sm"
                            value={l.poQty}
                            onChange={(e) => updateLine(l.uid, { poQty: e.target.value })}
                            integerOnly={isIntegerUom(l.itemUnit)}
                            invalid={
                              Boolean(lineProblem(l.uid))
                              || (l.itemId != null && qtyCheck.problems.has(l.uid))
                              || compareQty(l.poQty, l.receivedQty) < 0
                            }
                            title={Number(l.receivedQty) > 0 ? `${qty(l.receivedQty)} already received — cannot go below this` : undefined}
                            aria-label={`PO quantity for ${l.itemCode || 'this line'}`}
                          />
                          {lineProblem(l.uid) && (
                            <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{lineProblem(l.uid)}</div>
                          )}
                          {/* The unit, and on a new PO from indents the most it may order: what
                              the indents still have waiting. Less is a part order; the rest stays waiting. */}
                          {(l.uomCode || l.fullSources.length > 0) && (
                            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                              {[
                                l.uomCode,
                                l.fullSources.length > 0 ? (isEdit ? `draws ${qty(waitingOf(l))}` : `${qty(waitingOf(l))} waiting`) : null,
                              ].filter(Boolean).join(' · ')}
                            </div>
                          )}
                          {Number(l.receivedQty) > 0 && (
                            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-faint)', marginTop: 2 }}>
                              {qty(l.receivedQty)} received
                            </div>
                          )}
                          {/* Owner rule 3-Dec-2026: more than the indents have pending is allowed, with a warning
                              and a confirmed reason on save. On a saved order the indents may have more pending
                              than this line draws: the server checks and asks only when it really is an excess. */}
                          {l.fullSources.length > 0 && excessOf(l.poQty, waitingOf(l)) != null && (
                            <div role="status" className="row" style={{ gap: 3, marginTop: 3, fontSize: 'var(--text-2xs)', color: 'var(--warning-700)', fontWeight: 600 }}>
                              <AlertTriangle size={11} aria-hidden />
                              {isEdit
                                ? `${qty(excessOf(l.poQty, waitingOf(l))!)} more than this line drew from its indents (${qty(waitingOf(l))}). If the indents have less pending, saving asks you to confirm the excess.`
                                : excessWarning(excessOf(l.poQty, waitingOf(l))!, waitingOf(l), 'indent')}
                            </div>
                          )}
                        </td>
                        <td className="right num cell-muted">{l.liveQty != null ? qty(l.liveQty) : '—'}</td>
                        <td className="right num cell-muted">{l.pendingGrnQty != null ? qty(l.pendingGrnQty) : '—'}</td>
                        {hasForeignRate && (
                          <td>
                            <Input
                              numeric type="number" step="0.0001" min="0" className="input-sm"
                              value={l.foreignRate}
                              placeholder="0.0000"
                              aria-label={`Rate in ${orderCurrency} for ${l.itemCode || 'this line'}`}
                              onChange={(e) => {
                                const val = e.target.value;
                                updateLine(l.uid, {
                                  foreignRate: val,
                                  rate: inrRateFromForeign(val, activeExchangeRate),
                                });
                              }}
                            />
                          </td>
                        )}
                        <td>
                          <Input numeric type="number" step="0.0001" min="0" className="input-sm"
                                 value={l.rate} placeholder="0.0000"
                                 onChange={(e) => {
                                   const val = e.target.value;
                                   updateLine(l.uid, {
                                     rate: val,
                                     foreignRate: hasForeignRate ? foreignRateFromInr(val, activeExchangeRate) : '',
                                   });
                                 }}
                                 invalid={Boolean(l.itemId) && l.rate === ''} />
                        </td>
                        <td>
                          <Input numeric type="number" step="0.01" min="0" max="100" className="input-sm"
                                 value={l.discountPct}
                                 onChange={(e) => updateLine(l.uid, { discountPct: e.target.value })} />
                        </td>
                        <td className="right num cell-muted">{money(finalRateOf(l.rate, l.discountPct), 4)}</td>
                        <td className="right num cell-strong">
                          <div>{money(amountOf(l.poQty, l.rate, l.discountPct))}</div>
                          {hasForeignRate && (
                            <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 400 }}>
                              {foreignText(amountOf(l.poQty, l.rate, l.discountPct), orderCurrency, activeExchangeRate)}
                            </div>
                          )}
                        </td>
                        <td>
                          <Input numeric type="number" step="0.01" min="0" max="100" className="input-sm"
                                 value={l.gstPct}
                                 placeholder={l.itemId != null ? '…' : undefined}
                                 invalid={saveAttempted && l.itemId != null && l.gstPct.trim() === ''}
                                 aria-label={`GST % for ${l.itemCode || 'this line'}`}
                                 onChange={(e) => updateLine(l.uid, { gstPct: e.target.value, gstSource: 'MANUAL' })} />
                        </td>
                        <td className="right num cell-muted">
                          <div>{money(lineGstAmount(amountOf(l.poQty, l.rate, l.discountPct), Number(l.gstPct || 0)))}</div>
                          {hasForeignRate && (
                            <div style={{ fontSize: 'var(--text-2xs)' }}>
                              {foreignText(lineGstAmount(amountOf(l.poQty, l.rate, l.discountPct), Number(l.gstPct || 0)), orderCurrency, activeExchangeRate)}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      {/* Up to PO Qty: #, (Indent Qty), Item Code, HSN, Description, Specification, Remarks, Machine No., (URS), Vendors. */}
                      <td colSpan={(mode === 'indent' ? 8 : 7) + (mode === 'direct' ? 2 : 1)}>Totals</td>
                      <td className="right num">{qty(totals.quantity)}</td>
                      <td colSpan={hasForeignRate ? 6 : 5} className="right cell-muted" style={{ fontWeight: 400 }}>
                        Gross {money(totals.gross)} · Line discount {money(totals.lineDiscount)}
                      </td>
                      <td className="right num" style={{ fontSize: 'var(--text-md)' }}>
                        <div>{money(totals.subtotal)}</div>
                        {hasForeignRate && (
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 400 }}>
                            {foreignText(totals.subtotal, orderCurrency, activeExchangeRate)}
                          </div>
                        )}
                      </td>
                      <td />
                      <td className="right num cell-strong">
                        <div>{money(totals.totalGst)}</div>
                        {hasForeignRate && (
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 400 }}>
                            {foreignText(totals.totalGst, orderCurrency, activeExchangeRate)}
                          </div>
                        )}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              {lines.length > 0 && (
                <div className="actions-rail">
                  <table className="table table-compact" ref={railTableRef}>
                    <thead><tr><th style={{ width: 44 }} /></tr></thead>
                    <tbody>
                      {lines.map((l) => {
                        const hasReceipts = Number(l.receivedQty) > 0;
                        return (
                          <tr key={l.uid}>
                            <td className="right">
                              <Button
                                variant="ghost" size="sm" onClick={() => removeLine(l.uid)}
                                disabled={hasReceipts}
                                title={hasReceipts ? `${qty(l.receivedQty)} already received against this line — cannot be removed` : 'Remove line'}
                                icon={<Trash2 size={13} style={hasReceipts ? { opacity: 0.35 } : undefined} />}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot><tr><td style={{ height: 1 }} /></tr></tfoot>
                  </table>
                </div>
              )}
            </div>
          )}
        </CardBody>
      </Card>

      {lines.length > 0 && (
        <Card style={{ marginTop: 'var(--sp-4)' }}>
          <CardHeader title="Charges" subtitle="Discount, Freight, Packing and Insurance — enter either % or ₹, the other side calculates automatically" />
          <CardBody>
            <div className="po-charges-grid">
              <div className="po-charges-head">
                <span>Charge</span><span>Mode</span><span>Value</span><span>Calculated</span><span>GST %</span>
              </div>
              <ChargeRow label="Discount" charge={discount} onChange={setDiscount} base={totals.subtotal} amount={totals.discountAmount} negative />
              <ChargeRow label="Freight" charge={freight} onChange={setFreight} base={totals.subtotal} amount={totals.freightAmount} gstPct={freightGstPct} onGstChange={setFreightGstPct} />
              <ChargeRow label="Packing" charge={packing} onChange={setPacking} base={totals.subtotal} amount={totals.packingAmount} gstPct={packingGstPct} onGstChange={setPackingGstPct} />
              <ChargeRow label="Insurance" charge={insurance} onChange={setInsurance} base={totals.subtotal} amount={totals.insuranceAmount} gstPct={insuranceGstPct} onGstChange={setInsuranceGstPct} />
            </div>

            <div className="po-grand-total">
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">Subtotal (line amounts)</span>
                <span className="num">{money(totals.subtotal)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">Discount</span>
                <span className="num">− {money(totals.discountAmount)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">Charges (Freight + Packing + Insurance)</span>
                <span className="num">+ {money(totals.freightAmount + totals.packingAmount + totals.insuranceAmount)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">Taxable Amount</span>
                <span className="num font-semibold">{money(totals.taxableAmount)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">GST (Lines)</span>
                <span className="num">{money(totals.totalGst)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">GST (Charges: Freight/Packing/Insurance)</span>
                <span className="num">{money(totals.chargesGstAmount)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="cell-muted">Total GST</span>
                <span className="num font-semibold">{money(totals.totalTaxAmount)}</span>
              </div>
              <div className="row" style={{ justifyContent: 'space-between', borderTop: '1px solid var(--border)', paddingTop: 'var(--sp-2)', marginTop: 'var(--sp-1)' }}>
                <strong>Grand Total</strong>
                <div className="right">
                  <strong className="num" style={{ fontSize: 'var(--text-lg)' }}>{money(totals.grandTotal)}</strong>
                  {hasForeignRate && (
                    <div className="num cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
                      {foreignText(totals.grandTotal, orderCurrency, activeExchangeRate)} ({rateLabel(orderCurrency, activeExchangeRate)})
                    </div>
                  )}
                </div>
              </div>
            </div>
          </CardBody>
        </Card>
      )}

      <PoTermsSection state={poTerms} supplierName={selectedSupplier?.supplier_name ?? null} />

      {lines.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 'var(--sp-3)', marginTop: 'var(--sp-4)' }}>
          <StatTile label="Total quantity" value={qty(totals.quantity)} />
          <StatTile label="Taxable amount" value={money(totals.taxableAmount)} sub={hasForeignRate ? foreignText(totals.taxableAmount, orderCurrency, activeExchangeRate) : undefined} />
          <StatTile label="Total GST" value={money(totals.totalTaxAmount)} sub={hasForeignRate ? foreignText(totals.totalTaxAmount, orderCurrency, activeExchangeRate) : undefined} />
          <StatTile label="Grand total" value={money(totals.grandTotal)} sub={hasForeignRate ? foreignText(totals.grandTotal, orderCurrency, activeExchangeRate) : undefined} tone="info" />
          {distinctIndentMap.size > 0 && (
            <StatTile label="Source indents" value={count(distinctIndentMap.size)} sub="Traceability retained per line" />
          )}
        </div>
      )}

      <div
        className="row"
        style={{
          gap: 8, marginTop: 'var(--sp-3)', padding: 'var(--sp-3) var(--sp-4)',
          background: 'var(--info-50)', border: '1px solid var(--info-100)',
          borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-xs)', color: 'var(--info-700)',
        }}
      >
        <Info size={14} style={{ flexShrink: 0 }} />
        <span>
          Final rate and amount are computed by the database from quantity, rate and discount, so the
          figures above are exactly what will be stored. Quantities drawn from indents are validated
          against the remaining eligible quantity when you save.
        </span>
      </div>

      {/* The same two actions as the top of the page, where the user ends up
          after filling the lines — nobody should have to scroll back up to save. */}
      <SelectionBar
        empty={itemLines.length === 0}
        text={itemLines.length === 0 ? 'Add an item to continue' : `${countWords(itemLines.length, 'item')} · ${money(totals.grandTotal)}`}
        sub="Nothing is saved until you check and confirm."
      >
        <Button variant="secondary" size="lg" icon={<Save size={16} />} disabled={save.isPending} onClick={() => attemptSave(false)}>
          {editingIssued ? 'Save changes' : 'Save draft'}
        </Button>
        {/* Issuing is the approval step: offered only to a user who holds that right
            (the server refuses it otherwise). Everyone else saves a draft and the
            order's own page tells them a person who can issue must issue it. */}
        {!editingIssued && can('po.approve') && (
          <Button variant="primary" size="lg" icon={<Send size={16} />} disabled={save.isPending} onClick={() => attemptSave(true)}>
            Issue purchase order
          </Button>
        )}
      </SelectionBar>
        </div>
      )}

      {/* ── Final check before anything is saved ───────────────────────────── */}
      <Modal
        open={review !== null}
        onClose={() => { if (!save.isPending) setReview(null); }}
        closeOnOverlay={!save.isPending}
        size="lg"
        title="Check before you save"
        subtitle={review?.issue
          ? 'If this is correct, the purchase order will be issued and the store can receive material against it.'
          : editingIssued ? 'If this is correct, your changes will be saved.'
            : 'If this is correct, it will be saved as a draft. A draft is not sent to the supplier until it is issued.'}
        footer={
          <>
            <Button variant="ghost" disabled={save.isPending} onClick={() => setReview(null)}>Go back and change</Button>
            <Button variant="primary" size="lg" loading={save.isPending}
                    icon={review?.issue ? <Send size={16} /> : <Save size={16} />}
                    onClick={() => {
                      if (!review) return;
                      const payload = buildPayload(review.issue);
                      const excess = localExcess();
                      // Lines over their indents' pending quantity: confirmed with a reason first.
                      if (excess.length > 0) setExcessAsk({ lines: excess, send: (c) => save.submit(withExcess(payload, c) as PoPayload) });
                      else save.submit(payload);
                    }}>
              {review?.issue ? 'Yes, issue purchase order' : editingIssued ? 'Yes, save amendment' : 'Yes, save draft'}
            </Button>
          </>
        }
      >
        {!isEdit && <StepBar current={2} label="Purchase order steps" />}
        {editingIssued && (
          <div style={{ marginBottom: 'var(--sp-3)' }}>
            <Field
              label="Reason for this amendment (optional)"
              hint={`${amendReason.trim().length} characters · recorded with the old and new values, your name and the time when entered`}
            >
              <Textarea
                value={amendReason}
                onChange={(e) => setAmendReason(e.target.value)}
                rows={2}
                placeholder="Optional — why is this issued order being changed?"
                autoFocus
              />
            </Field>
          </div>
        )}
        <ReviewGrid cells={[
          { label: 'Supplier', value: text(selectedSupplier?.supplier_name) },
          { label: 'Made from', value: mode === 'indent' ? `Indent: ${distinctIndents.join(', ') || '—'}` : 'Direct PO (no indent)' },
          { label: 'PO date', value: formatDate(poDate) },
          { label: 'Expected date', value: expectedDate ? formatDate(expectedDate) : 'Not given' },
          ...(additionalExpectedDate ? [{ label: 'Additional date', value: formatDate(additionalExpectedDate) }] : []),
          { label: 'Indent type', value: text(indentTypeDisplay || null) },
          { label: 'Currency', value: hasForeignRate ? `${orderCurrency} (${rateLabel(orderCurrency, activeExchangeRate)})` : orderCurrency },
          { label: 'Items', value: count(itemLines.length) },
          { label: 'Grand total', value: hasForeignRate ? `${money(totals.grandTotal)} · ${foreignText(totals.grandTotal, orderCurrency, activeExchangeRate)}` : money(totals.grandTotal) },
          { label: 'Terms & Conditions', value: `${count(poTerms.rows.length)} term(s)` },
          { label: 'Payment terms', value: text(poTerms.paymentSummary || null) },
        ]} />
        {/* The supplier the indents name, against this PO's supplier, said before saving. */}
        {supplierNote && <HelpStrip tone={supplierNote.tone}>{supplierNote.text}</HelpStrip>}
        {/* A term whose text was cut off in the owner's source list: said before saving, not blocked. */}
        {incompleteTerms(poTerms.rows).length > 0 && (
          <HelpStrip tone="warning">
            The text of {incompleteTerms(poTerms.rows).map((r) => r.termCode || r.typeName).join(', ')} was cut off in the source list
            and prints as it is. Check it before the PO goes to the supplier.
          </HelpStrip>
        )}
        {distinctIndentMap.size > 0 && (
          <HelpStrip>
            The quantity ordered here is taken off indent(s) <strong>{distinctIndents.join(', ')}</strong>.
            {showLeft && ' Anything not ordered stays waiting on the indent for a later purchase order.'}
          </HelpStrip>
        )}
        <div className="table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
          <table className="table table-compact">
            <thead>
              <tr>
                <th>Item</th>
                <th style={{ width: 80 }}>HSN</th>
                <th className="right">Qty</th>
                <th>Unit</th>
                {showLeft && <th className="right" title="What stays waiting on the indents after this PO">Still waiting</th>}
                <th className="right">Rate</th>
                <th className="right">Disc %</th>
                <th className="right">GST %</th>
                <th className="right">Amount</th>
              </tr>
            </thead>
            <tbody>
              {itemLines.map((l) => (
                <tr key={l.uid}>
                  <td>
                    <div className="cell-code">{l.itemCode}</div>
                    <div className="cell-wrap">{l.itemDescription}</div>
                    {l.sources.length > 0 && (
                      <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
                        {l.sources.map((s) => `${s.indentNo}: ${qty(s.consumedQty)}`).join(' · ')}
                      </div>
                    )}
                  </td>
                  <td className="cell-code">{l.hsnCode || '—'}</td>
                  <td className="right num">{qty(l.poQty)}</td>
                  <td>{text(l.uomCode)}</td>
                  {showLeft && <td className="right num">{l.fullSources.length > 0 ? qty(waitingAfter(waitingOf(l), l.poQty)) : '—'}</td>}
                  <td className="right num">{money(l.rate, 4)}</td>
                  <td className="right num">{qty(l.discountPct || 0)}</td>
                  <td className="right num">{qty(l.gstPct || 0)}</td>
                  <td className="right num cell-strong">{money(amountOf(l.poQty, l.rate, l.discountPct))}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={reviewCols - 1} className="right">Subtotal</td>
                <td className="right num">{money(totals.subtotal)}</td>
              </tr>
              <tr>
                <td colSpan={reviewCols - 1} className="right">Taxable Amount</td>
                <td className="right num">{money(totals.taxableAmount)}</td>
              </tr>
              <tr>
                <td colSpan={reviewCols - 1} className="right">Total GST (Lines + Charges)</td>
                <td className="right num">{money(totals.totalTaxAmount)}</td>
              </tr>
              <tr>
                <td colSpan={reviewCols - 1} className="right">Charges − Discount</td>
                <td className="right num">
                  {money(totals.freightAmount + totals.packingAmount + totals.insuranceAmount - totals.discountAmount)}
                </td>
              </tr>
              <tr>
                <td colSpan={reviewCols - 1} className="right">Grand total</td>
                <td className="right num" style={{ fontSize: 'var(--text-md)' }}>{money(totals.grandTotal)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Modal>

      {/* Owner 5-Dec-2026: an amendment that re-values goods already received is saved only once confirmed. */}
      <Modal
        open={valueAsk !== null}
        onClose={() => { if (!save.isPending) setValueAsk(null); }}
        closeOnOverlay={!save.isPending}
        size="lg"
        title="Confirm the new value of goods already received"
        subtitle="Nothing was saved yet. These lines have goods received; their receipts are valued at the new rate, discount or GST."
        footer={
          <>
            <Button variant="ghost" disabled={save.isPending} onClick={() => setValueAsk(null)}>Go back and change</Button>
            <Button variant="primary" loading={save.isPending} icon={<Save size={16} />}
                    onClick={() => { if (valueAsk) save.submit({ ...valueAsk.payload, confirmReceivedValueChange: true }); }}>
              Yes, change the value and save
            </Button>
          </>
        }
      >
        <div className="table-wrap">
          <table className="table table-compact">
            <thead>
              <tr>
                <th>Line</th>
                <th className="right">Received</th>
                <th className="right">Rate</th>
                <th className="right">Disc %</th>
                <th className="right">GST %</th>
                <th className="right">Received value</th>
                <th className="right">With GST</th>
              </tr>
            </thead>
            <tbody>
              {(valueAsk?.lines ?? []).map((l) => (
                <tr key={`${l.lineNo}-${l.itemCode}`}>
                  <td><span className="cell-code">{l.itemCode}</span> <span className="cell-muted">(line {l.lineNo})</span></td>
                  <td className="right num">{qty(l.receivedQty)}</td>
                  <td className="right num">{money(l.rate.from, 4)} → {money(l.rate.to, 4)}</td>
                  <td className="right num">{qty(l.discountPct.from)} → {qty(l.discountPct.to)}</td>
                  <td className="right num">{l.gstPct.from ?? '—'} → {l.gstPct.to ?? '—'}</td>
                  <td className="right num">{money(l.receivedValue.from)} → <strong>{money(l.receivedValue.to)}</strong></td>
                  <td className="right num">{money(l.receivedValueWithGst.from ?? 0)} → {money(l.receivedValueWithGst.to ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <HelpStrip tone="warning">
          The received quantities and stock do not change. Reports that value these receipts use the new value from now on;
          an invoice already booked outside the ERP is not changed. The change is recorded with the reason you gave.
        </HelpStrip>
      </Modal>

      {/* Owner rule 3-Dec-2026: the excess lines and the reason, before a PO orders more than its indents ask. */}
      <ExcessConfirmDialog
        open={excessAsk !== null}
        kind="PO"
        lines={excessAsk?.lines ?? []}
        busy={save.isPending}
        onClose={() => { if (!save.isPending) setExcessAsk(null); }}
        onConfirm={(reason) => {
          const ask = excessAsk;
          setExcessAsk(null);
          ask?.send({ excessConfirmed: true, excessReason: reason });
        }}
      />

      {isEdit && mergeOpen && (() => {
        // Indent lines already drawn on by this PO are not offered again; only this PO's Indent Type series.
        const onPo = new Set(lines.flatMap((l) => l.fullSources.map((s) => s.indentLineId)));
        const poIndentTypeId = (existing.data as { indent_type_id?: number | string | null } | undefined)?.indent_type_id;
        const rows = (mergeEligible.data?.data ?? []).filter((r) => !onPo.has(r.indent_line_id)
          && (poIndentTypeId == null || r.indent_type_id == null || Number(r.indent_type_id) === Number(poIndentTypeId)));
        const toggle = (r: EligibleLine) => setMergePicked((prev) => {
          const n = new Map(prev);
          if (n.has(r.indent_line_id)) n.delete(r.indent_line_id); else n.set(r.indent_line_id, r);
          return n;
        });
        return (
          <Modal
            open
            onClose={() => setMergeOpen(false)}
            size="lg"
            title="Add from pending indents"
            subtitle={`Approved indent lines still pending for a PO${savedTypeName ? ` (Indent Type ${savedTypeName})` : ''}. Tick lines of one or more indents: they are added to this PO, and saving checks each one again.`}
            footer={
              <>
                <Button variant="ghost" onClick={() => setMergeOpen(false)}>Cancel</Button>
                <Button variant="primary" icon={<GitMerge size={16} />} disabled={mergePicked.size === 0}
                        onClick={() => { mergeIndentLines([...mergePicked.values()]); setMergeOpen(false); }}>
                  {`Add ${mergePicked.size} indent line(s) to this PO`}
                </Button>
              </>
            }
          >
            <Input placeholder="Search indent no, item code or description" value={mergeTerm}
                   onChange={(e) => setMergeTerm(e.target.value)} aria-label="Search pending indent lines" />
            {mergeEligible.isLoading ? <LoadingBlock label="Loading pending indent lines…" />
              : mergeEligible.error ? <ErrorState error={mergeEligible.error} onRetry={() => void mergeEligible.refetch()} />
                : rows.length === 0 ? (
                  <EmptyState icon={<GitMerge />} title="No pending indent lines"
                              message="No approved indent line of this PO's Indent Type is waiting for a purchase order (lines already on this PO are not listed)." />
                ) : (
                  <div className="table-wrap" style={{ maxHeight: 420, overflow: 'auto', marginTop: 8 }}>
                    <table className="table table-compact">
                      <thead>
                        <tr>
                          <th style={{ width: 36 }} />
                          <th>Indent</th>
                          <th className="right">Line</th>
                          <th>Item</th>
                          <th className="right">Pending</th>
                          <th>UOM</th>
                          <th>Department</th>
                          <th>Indent Type</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={r.indent_line_id} onClick={() => toggle(r)} style={{ cursor: 'pointer' }}>
                            <td>
                              <input type="checkbox" checked={mergePicked.has(r.indent_line_id)} onChange={() => toggle(r)}
                                     onClick={(e) => e.stopPropagation()} aria-label={`Add ${r.indent_no} line ${r.line_no}`} />
                            </td>
                            <td className="cell-code">{r.indent_no}</td>
                            <td className="right">{r.line_no}</td>
                            <td className="cell-wrap"><span className="cell-code">{r.item_code}</span> {r.item_description}</td>
                            <td className="right num">{qty(r.pending_qty)}</td>
                            <td>{r.uom_code ?? '—'}</td>
                            <td>{r.department_name ?? '—'}</td>
                            <td>{r.indent_type_name ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
          </Modal>
        );
      })()}
      <ItemHistoryModal itemId={historyItemId} context="po" onClose={() => setHistoryItemId(null)} />

      {urs.dialog}

      {(() => {
        const vLine = vendorsLineUid ? lines.find((x) => x.uid === vendorsLineUid) : undefined;
        if (!vLine) return null;
        const setV = (patch: Partial<LineVendorsDraft>) =>
          updateLine(vLine.uid, { vendors: { ...vLine.vendors, ...patch } });
        const err = vendorsProblem(vLine.vendors);
        return (
          <Modal
            open
            onClose={() => setVendorsLineUid(null)}
            size="md"
            title={`Comparison Vendors — ${vLine.itemCode || 'Line'}`}
            subtitle="All three fields are optional. Vendor 1 and Vendor 2 cannot be the same supplier."
            footer={
              <>
                <Button variant="ghost" onClick={() => setVendorsLineUid(null)}>Done</Button>
              </>
            }
          >
            <div className="stack" style={{ gap: 'var(--sp-3)' }}>
              <Field label="Vendor 1 (Supplier 1) — Optional">
                <div className="row" style={{ gap: 6 }}>
                  <div className="grow">
                    <SupplierSelect
                      value={vLine.vendors.vendor1?.id ?? null}
                      selectedName={vLine.vendors.vendor1?.name}
                      placeholder="Select Vendor 1 (optional)…"
                      onChange={(sid, s) => setV({ vendor1: sid && s ? { id: sid, name: s.supplier_name } : null })}
                    />
                  </div>
                  {vLine.vendors.vendor1 && (
                    <Button variant="ghost" size="sm" onClick={() => setV({ vendor1: null })}>Clear</Button>
                  )}
                </div>
              </Field>
              <Field label="Vendor 2 (Supplier 2) — Optional" error={err ?? undefined}>
                <div className="row" style={{ gap: 6 }}>
                  <div className="grow">
                    <SupplierSelect
                      value={vLine.vendors.vendor2?.id ?? null}
                      selectedName={vLine.vendors.vendor2?.name}
                      placeholder="Select Vendor 2 (optional)…"
                      invalid={Boolean(err)}
                      onChange={(sid, s) => setV({ vendor2: sid && s ? { id: sid, name: s.supplier_name } : null })}
                    />
                  </div>
                  {vLine.vendors.vendor2 && (
                    <Button variant="ghost" size="sm" onClick={() => setV({ vendor2: null })}>Clear</Button>
                  )}
                </div>
              </Field>
              <Field label="Final Vendor (Final Supplier) — Optional">
                <div className="row" style={{ gap: 6 }}>
                  <div className="grow">
                    <SupplierSelect
                      value={vLine.vendors.finalVendor?.id ?? null}
                      selectedName={vLine.vendors.finalVendor?.name}
                      placeholder="Select Final Vendor (optional)…"
                      onChange={(sid, s) => setV({ finalVendor: sid && s ? { id: sid, name: s.supplier_name } : null })}
                    />
                  </div>
                  {vLine.vendors.finalVendor && (
                    <Button variant="ghost" size="sm" onClick={() => setV({ finalVendor: null })}>Clear</Button>
                  )}
                </div>
              </Field>
            </div>
          </Modal>
        );
      })()}

      {directMultiPickerOpen && (
        <ItemPickerDialog
          open={directMultiPickerOpen}
          multiSelect
          indentTypeId={directIndentTypeId}
          allowUnclassified
          selectedIds={lines.map((l) => l.itemId).filter((id): id is number => id != null)}
          onClose={() => setDirectMultiPickerOpen(false)}
          onSelectMultiple={handleDirectAddMultipleItems}
        />
      )}
    </>
  );
}
