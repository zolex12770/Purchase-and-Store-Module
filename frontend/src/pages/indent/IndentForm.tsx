/**
 * Purchase Indent — create / edit (SRS §10).
 *
 * Header entered once, item lines added one at a time. Choosing an Item Code
 * auto-populates description, UOM, specification, department and cost centre
 * from the Item Master, and shows the item's live open-demand and
 * pending-receipt quantities so the requester can see what is already on order.
 *
 * UI fields are deliberately scoped to the Purchase Indent reference contract
 * (Indent No, Raised By, Indent Date/Time, Indent Type, Department, Cost
 * Centre — all required; line: Item Code, Item Description, Indent Qty, UOM,
 * Item Specification, Live Qty, Pending GRN Qty). Est. Rate/Value and
 * Suggested Supplier are outside that contract and are never collected or
 * shown. Remarks and Expected Date (Required By) are optional, admin-gated
 * fields (Admin → Settings → Form field configuration) — off/on by their own
 * default, never forced onto every deployment.
 */
import { HelpStrip } from '../../components/simple';
import { useState, useEffect, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Save, Send, ArrowLeft, Info, Package, History, Layers } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { seriesOfDocumentNo, tryCategoryTokenFromText } from '../../lib/documentTypes';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import {
  useLookupOptions, useItemMasterIndentTypes, fetchItemProfile, isUnclassifiedUnder, type ItemProfile, type ItemOption,
} from '../../lib/masters';
import { handleFormKeyDown } from '../../lib/keyboardNav';
import { ItemSelect, RequesterSelect } from '../../components/MasterSelect';
import { ItemPickerDialog } from '../../components/ItemPickerDialog';
import { matchCostCentre } from '../../lib/costCentreMatch';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, CardHeader, Field, Input, QtyInput, Select, EmptyState, LoadingBlock, ErrorState, Checkbox, ConfirmDialog,
} from '../../components/ui';
import { ItemHistoryModal } from '../../components/ItemHistoryModal';
import { SpecCell } from '../../components/SpecModal';
import { EditConflictNotice } from '../../components/EditConflictNotice';
import { qty, todayIst, text, isIntegerUom, toShortUom } from '../../lib/format';
import { newLineUid } from '../../lib/lineUid';
import { checkLineQuantities, isBlankLine } from '../../lib/quantity';
import { useEditLoad, isStaleEdit } from '../../lib/editForm';
import {
  noLineUrs, keepLineUrs, lineUrsFromServer, lineUrsPayload, lineIssue, isUrsOrMachineIssue, linesMissingUrs,
  missingUrsMessage, ursIssuesOf, firstLineNeedingUrs, withLineMachine, hasUrs, type LineUrsState,
} from '../../lib/urs';
import { useAlignedRail } from '../../lib/useAlignedRail';
import { MachineSelect } from '../../components/MachineSelect';
import { useLineUrs, UrsCell } from '../../components/LineUrs';

/** A line also carries its machine and URS (migration 148, lib/urs.ts LineUrsState). */
interface LineDraft extends LineUrsState {
  uid: string;
  /** The saved line (indent_line_id) on an edit: the server updates that line in place. */
  id: number | null;
  /** Why a saved line's item, quantity and unit are fixed (an HOD decision, a close, a PO), or null. */
  lockReason: string | null;
  /** Amendment (owner 5-Dec-2026): a line on a purchase order keeps its item and unit and is not removed... */
  itemLockReason: string | null;
  /** ...and its quantity cannot go below what the orders draw from it. */
  minQty: string | null;
  /** The item's Item Master unit: a whole-number unit takes whole quantities (lines F15). */
  itemUnit: string;
  itemId: number | null;
  itemCode: string;
  itemName?: string;
  itemDescription: string;
  indentQty: string;
  uomId: number | null;
  uomCode: string;
  itemSpecification: string;
  departmentId: number | null;
  costCentreId: number | null;
  remarks: string;
  /** Live Qty / Pending GRN Qty — read-only, fetched with the item profile. */
  live?: ItemProfile['live'];
  /** Rejected by the HOD: needs no URS, whatever its item (the server's rule too). */
  rejected: boolean;
}

/** POST/PUT /indents: the saved indent, with the unclassified items accepted with a warning. */
interface SavedIndent {
  id: number;
  indent_no: string;
  type_warnings?: Array<{ line: number; itemId: number; itemCode: string; reason: string; message: string }>;
}

const newLine = (): LineDraft => ({
  // Never time-based: lines made in one loop (multi-item picker) collided (owner P0, 2026-12-01).
  uid: newLineUid(),
  id: null, lockReason: null, itemLockReason: null, minQty: null, itemUnit: '',
  itemId: null, itemCode: '', itemName: '', itemDescription: '', indentQty: '',
  uomId: null, uomCode: '', itemSpecification: '',
  departmentId: null, costCentreId: null,
  remarks: '',
  ...noLineUrs(), rejected: false,
});

export default function IndentForm() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const { user } = useAuth();

  const [indentDate, setIndentDate] = useState(todayIst());
  /** p12: the stored date of the indent being edited (kept even when it is later than today). */
  const loadedIndentDate = useRef<string | null>(null);
  const futureDate = Boolean(indentDate) && indentDate > todayIst() && indentDate !== loadedIndentDate.current;
  const [requiredByDate, setRequiredByDate] = useState('');
  const [indentTypeId, setIndentTypeId] = useState<number | null>(null);
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const [costCentreId, setCostCentreId] = useState<number | null>(null);
  const [remarks, setRemarks] = useState('');
  // p3-flow: Requested By (the person the indent is for) — separate from "Raised by", which stays the signed-in user.
  const [requesterUserId, setRequesterUserId] = useState<number | null>(null);
  const [requesterName, setRequesterName] = useState<string | null>(null);
  const [lines, setLines] = useState<LineDraft[]>([newLine()]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const [multiPickerOpen, setMultiPickerOpen] = useState(false);

  // Cost Centre auto-match tracking (pinpoint fix — Raised By → Department →
  // Cost Centre auto-fill). `costCentreManualRef` is true once the user has
  // explicitly picked a cost centre for the CURRENTLY selected department;
  // while true, auto-matching does not overwrite their choice. Changing
  // Department resets it, so a new department always gets a fresh match.
  const costCentreManualRef = useRef(false);
  // Set synchronously on the first click: a second click can arrive before React
  // has re-rendered the button as disabled, and would otherwise save twice.
  const submitting = useRef(false);
  const deptAutoFilledRef = useRef(false);
  const isDirtyRef = useRef(false);
  // The item each line chose last: a slower answer for an earlier choice never lands (lines F9).
  const latestItemChoice = useRef(new Map<string, number>());
  // The uid of each line in the order sent, so the server's `lines.N.*` errors find their row.
  const sentUids = useRef<string[]>([]);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const { options: departments } = useLookupOptions('DEPARTMENT');
  const lineUrsApplies = (l: Pick<LineUrsState, 'isNewItem' | 'urs' | 'ursId'>) =>
    l.isNewItem || hasUrs(l);

  // Machine and URS of the lines (migration 148): a new Maintenance item needs its URS before the indent is submitted.
  const urs = useLineUrs({
    lines,
    setLines,
    context: { indentId: isEdit ? Number(id) : null },
    takesUrs: lineUrsApplies,
    exempt: (l) => l.rejected,
    savesWith: 'indent',
    fieldErrorsOf: (uid) => ursIssuesOf(errors, `lines.${sentUids.current.indexOf(uid)}.urs.`),
  });
  // The remove buttons stay level with their lines, however tall a line grows.
  const linesTableRef = useRef<HTMLTableElement>(null);
  const railTableRef = useRef<HTMLTableElement>(null);
  useAlignedRail(linesTableRef, railTableRef);


  // Owner, 2026-12-01 evening: Indent Types come ONLY from Item Master column L — the distinct
  // types active items carry. No static or Supporting Master fallback: loading and errors show as such.
  const itemMasterTypes = useItemMasterIndentTypes();
  const indentTypeBase = itemMasterTypes.options;
  // An indent being edited may carry a type column L no longer gives (an older value).
  // It must still show, and survive the save while unchanged.
  const [savedTypeName, setSavedTypeName] = useState<string | null>(null);
  const indentTypesAll = indentTypeId != null && savedTypeName && !indentTypeBase.some((o) => o.value === indentTypeId)
    ? [{ value: indentTypeId, label: `${savedTypeName} (older type)` }, ...indentTypeBase]
    : indentTypeBase;
  const typeMeta = itemMasterTypes.meta;
  const isOlderType = indentTypeId != null && Boolean(typeMeta) && !itemMasterTypes.types.some((t) => t.id === indentTypeId);
  const indentTypeHint = itemMasterTypes.isLoading
    ? 'Loading Indent Types from Item Master column L...'
    : isOlderType
      ? 'This indent\'s type is no longer in Item Master column L: its lines are kept; change the type to add items.'
      : typeMeta
        ? `From Item Master column L: ${itemMasterTypes.types.length} type${itemMasterTypes.types.length === 1 ? '' : 's'}, ` +
          `${typeMeta.classifiedItems.toLocaleString('en-IN')} of ${typeMeta.activeItems.toLocaleString('en-IN')} items classified ` +
          `(${typeMeta.unclassifiedItems.toLocaleString('en-IN')} unclassified)`
        : undefined;
  // indent.item_type_rule: under MAPPED_ONLY_WARN (the default) items column L classifies under no
  // type are offered behind a clearly labelled toggle and saved with a warning; under STRICT, never.
  const allowUnclassified = (typeMeta?.itemTypeRule ?? 'MAPPED_ONLY_WARN') !== 'STRICT';
  const [showUnclassified, setShowUnclassified] = useState(false);
  // Each picked item's own column-L type, to find the lines of ANOTHER type when the type changes.
  const [itemTypes, setItemTypes] = useState<ReadonlyMap<number, { id: number | null; name: string | null }>>(new Map());
  const [typeChange, setTypeChange] = useState<{ typeId: number; remove: LineDraft[] } | null>(null);
  const { options: costCentres } = useLookupOptions('COST_CENTRE');
  const { options: uoms } = useLookupOptions('UOM');


  /* Load an existing draft for editing: a copy fetched now, never a cached one (lines F5). */
  const existing = useQuery({
    queryKey: ['indent', id],
    queryFn: () => api.get<Record<string, unknown>>(`/indents/${id}`),
    enabled: isEdit,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
  });

  // p7: an indent's number never changes and its PO/GRN follow the number's series, so an edited
  // indent offers only Indent Types of that series (the server refuses others: INDENT_TYPE_SERIES_CHANGE).
  const numberSeries = isEdit ? seriesOfDocumentNo((existing.data as { indent_no?: string } | undefined)?.indent_no) : null;
  const indentTypes = numberSeries
    ? indentTypesAll.filter((o) => o.value === indentTypeId || [null, numberSeries].includes(tryCategoryTokenFromText(o.label)))
    : indentTypesAll;

  // Filled once per indent from that fresh copy; a later change by someone else is announced,
  // never written over what the user typed (lib/editForm.ts).
  const edit = useEditLoad(existing, id, (data) => {
    const d = data as {
      indent_date: string; indent_type_id: number | null; department_id: number | null;
      cost_centre_id: number | null; remarks: string; required_by_date: string | null;
      lines: Record<string, unknown>[];
    };
    setIndentDate(String(d.indent_date).slice(0, 10));
    loadedIndentDate.current = String(d.indent_date).slice(0, 10);
    setRequiredByDate(d.required_by_date ? String(d.required_by_date).slice(0, 10) : '');
    setIndentTypeId(d.indent_type_id);
    setSavedTypeName((d as { indent_type_name?: string | null }).indent_type_name ?? null);
    setDepartmentId(d.department_id);
    setCostCentreId(d.cost_centre_id);
    // A loaded record's saved cost centre is authoritative — never auto-overwrite
    // it on load. Re-matching still kicks in if the user changes Department again.
    deptAutoFilledRef.current = true;
    costCentreManualRef.current = true;
    setRemarks(d.remarks ?? '');
    {
      const r = d as { requester_user_id?: number | null; requester_name?: string | null; requester_display?: string | null };
      setRequesterUserId(r.requester_user_id != null ? Number(r.requester_user_id) : null);
      setRequesterName(r.requester_name ?? r.requester_display ?? null);
    }
    const loaded = (d.lines ?? []).map((l): LineDraft => {
      const rejected = l.line_approval_status === 'REJECTED';
      const lineUrs = lineUrsFromServer(l);
      return {
        uid: newLineUid('E'),
        // Sent back with the save: the server updates this line in place and keeps an HOD's
        // decision on it (lines F4); a decided line shows read-only below.
        id: Number(l.indent_line_id),
        lockReason: (l.edit_lock_reason as string | null | undefined) ?? null,
        itemLockReason: (l.amend_item_lock_reason as string | null | undefined) ?? null,
        minQty: l.amend_min_qty != null ? String(l.amend_min_qty) : null,
        itemUnit: String(l.item_uom_code ?? ''),
        itemId: Number(l.item_id),
        itemCode: String(l.item_code ?? ''),
        itemDescription: String(l.item_description ?? ''),
        indentQty: String(l.indent_qty ?? ''),
        uomId: l.uom_id ? Number(l.uom_id) : null,
        uomCode: String(l.uom_code ?? ''),
        itemSpecification: String(l.item_specification ?? ''),
        departmentId: l.department_id ? Number(l.department_id) : null,
        costCentreId: l.cost_centre_id ? Number(l.cost_centre_id) : null,
        remarks: String(l.remarks ?? ''),
        // Machine and URS (migration 148): a line the HOD rejected needs no URS.
        ...lineUrs,
        isNewItem: lineUrs.isNewItem && !rejected,
        rejected,
      };
    });
    setLines(loaded.length > 0 ? loaded : [newLine()]);
    isDirtyRef.current = false;
    setSaveAttempted(false);
    // Which items still need a URS, asked again: the server's answer also says whether the URS is switched on.
    void urs.check(loaded.filter((l) => l.itemId != null).map((l) => ({ uid: l.uid, itemId: l.itemId! })), false);

    // Fetch live profile (liveStockQty, pendingGrnQty) for each loaded line — only onto a line
    // that still has that item.
    void Promise.all(loaded.map(async (l) => {
      if (!l.itemId) return;
      try {
        const p = await fetchItemProfile(l.itemId);
        setItemTypes((m) => new Map(m).set(p.id, { id: p.indentTypeId, name: p.indentTypeName }));
        setLines((ls) => ls.map((x) => (x.uid === l.uid && x.itemId === p.id ? { ...x, live: p.live } : x)));
      } catch {
        // keep fallback
      }
    }));
  });

  /* ── Raised By → Department auto-fill (new indent only) ──────────────────── */
  useEffect(() => {
    if (isEdit || deptAutoFilledRef.current) return;
    if (departmentId !== null) return;
    if (user?.departmentId) {
      deptAutoFilledRef.current = true;
      setDepartmentId(user.departmentId);
    }
  }, [isEdit, user, departmentId]);

  /* ── Department → Cost Centre auto-match ──────────────────────────────────
     Re-runs whenever Department changes (including the auto-fill above), but
     never overwrites a Cost Centre the user picked for the current Department. */
  useEffect(() => {
    if (departmentId === null || costCentreManualRef.current) return;
    const dept = departments.find((d) => d.value === departmentId);
    if (!dept) return;
    setCostCentreId(matchCostCentre(dept.label, costCentres));
  }, [departmentId, departments, costCentres]);

  /* ── Item auto-population (SRS §10) ─────────────────────────────────────── */
  async function selectItem(uid: string, itemId: number | null) {
    isDirtyRef.current = true;
    if (itemId === null) {
      latestItemChoice.current.delete(uid);
      // The machine and URS belong to the line: they stay for the next item.
      setLines((ls) => ls.map((l) => (l.uid === uid
        ? { ...newLine(), uid: l.uid, id: l.id, indentQty: l.indentQty, ...keepLineUrs(l), rejected: l.rejected }
        : l)));
      return;
    }
    latestItemChoice.current.set(uid, itemId);
    try {
      const p = await fetchItemProfile(itemId);
      // Picked again meanwhile: this answer is for an earlier choice and must not land (lines F9).
      if (latestItemChoice.current.get(uid) !== itemId) return;
      setItemTypes((m) => {
        const next = new Map(m);
        next.set(p.id, { id: p.indentTypeId ?? null, name: p.indentTypeName ?? null });
        return next;
      });
      if (p.indentTypeId != null) {
        setIndentTypeId((curr) => curr ?? p.indentTypeId);
        setErrors((prev) => {
          if (!prev.indentTypeId) return prev;
          const next = { ...prev };
          delete next.indentTypeId;
          return next;
        });
        if (p.indentTypeName && !itemMasterTypes.types.some((t) => t.id === p.indentTypeId)) {
          setSavedTypeName((prev) => prev ?? p.indentTypeName);
          void itemMasterTypes.refetch();
        }
      }
      setLines((ls) =>
        ls.map((l) =>
          l.uid === uid
            ? {
                ...l,
                itemId: p.id,
                itemCode: p.itemCode,
                itemName: p.itemName ?? '',
                itemDescription: p.itemDescription,
                itemUnit: p.uomCode ?? '',
                // Everything the Item Master already knows fills itself in.
                uomId: p.uomId,
                uomCode: p.uomCode ?? '',
                itemSpecification: p.itemSpecification,
                departmentId: p.departmentId ?? departmentId,
                costCentreId: p.costCentreId ?? costCentreId,
                live: p.live,
                // Item Master Column V (ursRequire) controls whether URS is required.
                isNewItem: Boolean(p.ursRequire),
              }
            : l,
        ),
      );
      // A new item needs its URS: the line says so and its URS form opens.
      void urs.check([{ uid, itemId: p.id }], true);
    } catch (err) {
      toast.fromError(err, 'Could not load item details');
    }
  }

  /**
   * Remembers the picked items' Item Master column-L types, and says when one has none: it is
   * accepted with a warning under indent.item_type_rule MAPPED_ONLY_WARN (owner rule 4).
   */
  function noteItemTypes(items: readonly ItemOption[]) {
    setItemTypes((m) => {
      const next = new Map(m);
      for (const it of items) next.set(it.id, { id: it.indent_type_id ?? null, name: it.indent_type_name ?? null });
      return next;
    });
    const unclassified = items.filter((it) => isUnclassifiedUnder(it, indentTypeId));
    if (unclassified.length > 0) {
      toast.warning(
        `${unclassified.map((it) => it.item_code).join(', ')}: no Indent Type in Item Master column L`,
        'Needs classification in column L. The indent is saved with a warning.',
      );
    }
  }

  async function handleAddMultipleItems(items: ItemOption[]) {
    isDirtyRef.current = true;
    const existingIds = new Set(lines.map((l) => l.itemId).filter((id): id is number => id != null));
    const itemsToAdd = items.filter((it) => !existingIds.has(it.id));
    if (itemsToAdd.length === 0) return;

    noteItemTypes(itemsToAdd);

    const newDrafts: LineDraft[] = itemsToAdd.map((it) => ({
      ...newLine(),
      itemId: it.id,
      itemCode: it.item_code,
      itemName: it.item_name ?? '',
      itemDescription: it.item_description,
      uomId: it.uom_id ?? null,
      uomCode: it.uom_code ?? '',
      itemUnit: it.uom_code ?? '',
      itemSpecification: it.item_specification || '',
      departmentId: departmentId,
      costCentreId: costCentreId,
      isNewItem: Boolean(it.urs_require),
    }));

    setLines((prev) => {
      // Only an empty placeholder makes way: a lone line with a quantity or remark typed into it
      // stays, so the save check can name it (lines F19).
      const base = prev.length === 1 && isBlankLine({ itemId: prev[0]!.itemId, qty: prev[0]!.indentQty, otherInput: prev[0]!.remarks }) ? [] : prev;
      return [...base, ...newDrafts];
    });
    // The new items among them need their URS: their URS forms open one after another.
    void urs.check(newDrafts.map((d) => ({ uid: d.uid, itemId: d.itemId! })), true);

    // The item details fill in as they arrive, all at once, onto the lines that still carry the item.
    const settled = await Promise.allSettled(itemsToAdd.map(async (it) => {
      const p = await fetchItemProfile(it.id);
      setLines((curr) =>
        curr.map((l) =>
          l.itemId === it.id
            ? {
                ...l,
                itemCode: p.itemCode || l.itemCode,
                itemName: p.itemName ?? l.itemName,
                itemDescription: p.itemDescription || l.itemDescription,
                itemSpecification: p.itemSpecification ?? l.itemSpecification,
                uomId: p.uomId ?? l.uomId,
                uomCode: p.uomCode ?? l.uomCode,
                departmentId: p.departmentId ?? l.departmentId,
                costCentreId: p.costCentreId ?? l.costCentreId,
                itemUnit: p.uomCode ?? '',
                live: p.live,
                ...(p.ursRequire !== undefined ? { isNewItem: p.ursRequire } : {}),
              }
            : l,
        ),
      );
      return p;
    }));

    const loadedProfiles = settled
      .filter((r): r is PromiseFulfilledResult<ItemProfile> => r.status === 'fulfilled')
      .map((r) => r.value);
    if (loadedProfiles.length > 0) {
      setItemTypes((m) => {
        const next = new Map(m);
        for (const p of loadedProfiles) {
          next.set(p.id, { id: p.indentTypeId ?? null, name: p.indentTypeName ?? null });
        }
        return next;
      });
      const distinctTypes = new Map<number, string | null>();
      for (const p of loadedProfiles) {
        if (p.indentTypeId != null) distinctTypes.set(p.indentTypeId, p.indentTypeName ?? null);
      }
      if (distinctTypes.size === 1) {
        const [soleId, soleName] = [...distinctTypes.entries()][0]!;
        setIndentTypeId((curr) => curr ?? soleId);
        if (soleName && !itemMasterTypes.types.some((t) => t.id === soleId)) {
          setSavedTypeName((prev) => prev ?? soleName);
          void itemMasterTypes.refetch();
        }
      }
    }
  }

  const updateLine = (uid: string, patch: Partial<LineDraft>) => {
    isDirtyRef.current = true;
    setLines((ls) => ls.map((l) => (l.uid === uid ? { ...l, ...patch } : l)));
  };

  const removeLine = (uid: string) => {
    isDirtyRef.current = true;
    latestItemChoice.current.delete(uid);
    // A decided line stays: the server keeps the HOD's decision and refuses its removal (lines F4).
    // On an amendment, a line on a purchase order stays too.
    setLines((ls) => (ls.find((l) => l.uid === uid && (l.lockReason || l.itemLockReason)) ? ls
      : ls.length === 1 ? [newLine()] : ls.filter((l) => l.uid !== uid)));
  };

  // Every item line is sent; one without a valid quantity stops the save and is named — it was
  // left out of the save silently, and on an edit the server then deleted it (owner P0, lines F3).
  const itemLines = lines.filter((l) => l.itemId != null);
  const qtyCheck = checkLineQuantities(lines.map((l) => ({
    key: l.uid, itemId: l.itemId, itemCode: l.itemCode, qty: l.indentQty, otherInput: l.remarks,
    wholeUnits: isIntegerUom(l.itemUnit), unitLabel: toShortUom(l.itemUnit),
  })));
  /** What is wrong with a line: the server's word on the last save, else the form's own check once a save was tried. */
  const lineProblem = (uid: string): string | undefined => {
    const n = sentUids.current.indexOf(uid);
    // The machine and URS issues show in their own columns.
    const fromServer = n >= 0
      ? Object.entries(errors).find(([k]) => k.startsWith(`lines.${n}.`) && !isUrsOrMachineIssue(k))?.[1]
      : undefined;
    return fromServer ?? (saveAttempted ? qtyCheck.problems.get(uid) : undefined);
  };
  /** The server's issue on a line's machine or URS from the last save. */
  const lineFieldIssue = (uid: string, field: 'urs' | 'machineId') => lineIssue(errors, sentUids.current.indexOf(uid), field);
  // Editing a PENDING_APPROVAL indent (the raiser fixing a mistake, or an
  // approver adjusting it while reviewing) never reverts it to draft — label
  // the primary action accordingly instead of the misleading "Save draft".
  const existingStatus = (existing.data as { status?: string } | undefined)?.status;
  // An approved indent a Super Admin edits goes back for approval on save (owner 2026-12-04), so
  // it is "Save changes" too, never "Save draft".
  const editingPending = isEdit && (existingStatus === 'PENDING_APPROVAL' || existingStatus === 'APPROVED' || existingStatus === 'CLOSED');
  // Owner 2026-12-04: the server's answer for THIS user (only a Super Admin edits a created indent;
  // an HOD/Admin one unapproved for correction). Saving is off with the reason shown.
  const editInfo = existing.data as {
    viewer_edit_block?: string | null; viewer_edit_resets_approval?: boolean;
    viewer_edit_mode?: 'AMEND' | 'EDIT'; viewer_amend_self_decides?: boolean | null;
  } | undefined;
  const editBlock = isEdit ? (editInfo?.viewer_edit_block ?? null) : null;
  // Owner 5-Dec-2026: an approved indent is AMENDED (indent.adjust): saved with a reason, recorded with the old and new values.
  const amending = isEdit && editBlock == null && editInfo?.viewer_edit_mode === 'AMEND';
  const amendSelfDecides = editInfo?.viewer_amend_self_decides === true;
  const [amendOpen, setAmendOpen] = useState(false);
  const [amendReason, setAmendReason] = useState('');

  const save = useMutation({
    mutationFn: ({ submit }: { submit: boolean }) => {
      sentUids.current = itemLines.map((l) => l.uid);
      const payload = {
        indentDate, indentTypeId, departmentId, costCentreId, submit,
        requiredByDate: requiredByDate || null,
        remarks,
        requesterUserId,
        // The version this form was filled from: a save over someone else's is refused (409).
        ...(isEdit ? { expectedUpdatedAt: edit.version } : {}),
        ...(amending ? { amendReason: amendReason.trim() } : {}),
        lines: itemLines.map((l) => ({
          ...(l.id != null ? { id: l.id } : {}),
          itemId: l.itemId,
          indentQty: l.indentQty.trim(),
          uomId: l.uomId,
          itemSpecification: l.itemSpecification,
          departmentId: l.departmentId,
          costCentreId: l.costCentreId,
          remarks: l.remarks ?? '',
          // Its machine always; its URS when filled or changed on a Maintenance line (saved in the same transaction).
          ...(lineUrsApplies(l) ? lineUrsPayload(l) : { machineId: l.machineId }),
        })),
      };
      return isEdit
        ? api.put<SavedIndent>(`/indents/${id}`, payload)
        : api.post<SavedIndent>('/indents', payload);
    },
    onSuccess: (res, vars) => {
      setAmendOpen(false);
      toast.success(
        vars.submit ? 'Indent submitted for approval' : amending ? 'Amendment saved' : isEdit ? 'Indent saved' : 'Indent created',
        res.indent_no,
      );
      // Unclassified items the server accepted under MAPPED_ONLY_WARN (it returns them).
      const typeWarnings = res.type_warnings ?? [];
      if (typeWarnings.length > 0) {
        toast.warning(
          `${typeWarnings.length} item(s) have no Indent Type in Item Master column L`,
          `${typeWarnings.map((w) => w.itemCode).join(', ')}: saved, and they need classification in column L.`,
        );
      }
      // Invalidate the indents list
      void qc.invalidateQueries({ queryKey: ['indents'] });
      // Invalidate the single indent document so any viewer or future edit gets fresh state
      void qc.invalidateQueries({ queryKey: ['indent', String(res.id)] });
      if (id) {
        void qc.invalidateQueries({ queryKey: ['indent', id] });
      }
      void qc.invalidateQueries({ queryKey: ['indent'] });

      // Directly update the query cache so IndentDetail receives the fresh saved document instantly
      if (res && typeof res === 'object') {
        qc.setQueryData(['indent', String(res.id)], res);
        if (id) {
          qc.setQueryData(['indent', id], res);
        }
      }

      navigate(`/indents/${res.id}`);
    },
    onError: (err) => {
      if (isStaleEdit(err)) edit.markChanged();
      if (err instanceof ApiError) {
        setErrors(err.fieldErrors);
        // A new item without its URS, or a URS field refused: that line's URS form opens with the issue on its field.
        const n = firstLineNeedingUrs(err.fieldErrors);
        const uid = n != null ? sentUids.current[n] : undefined;
        if (uid) urs.open(uid);
      }
      toast.fromError(err);
    },
  });

  function attemptSave(submit: boolean, confirmed = false) {
    const issues: Record<string, string> = {};
    setSaveAttempted(true);
    sentUids.current = [];
    const belowOrdered = itemLines.find((l) => l.minQty != null && Number(l.indentQty) < Number(l.minQty));
    if (itemLines.length === 0) issues.lines = 'Add at least one item line with a quantity.';
    else if (qtyCheck.message) issues.lines = qtyCheck.message;
    else if (belowOrdered) {
      issues.lines = `${belowOrdered.itemCode}: ${qty(belowOrdered.minQty)} is already ${belowOrdered.itemLockReason ?? 'on a purchase order'}, so its quantity cannot go below that.`;
    }
    if (!indentTypeId) issues.indentTypeId = 'Select an indent type.';
    if (!departmentId) issues.departmentId = 'Select a department.';
    if (!costCentreId) issues.costCentreId = 'Select a cost centre.';
    if (futureDate) issues.indentDate = 'Indent date cannot be in the future.';
    if (!requiredByDate) issues.requiredByDate = 'Expected Date is mandatory.';
    else if (indentDate && requiredByDate < indentDate) issues.requiredByDate = 'Expected Date must be on or after Indent Date.';
    // A new item needs its URS before the indent goes (back) for approval: on submit, and when this save
    // sends an approved indent back for approval (the server's rule, said before it is asked).
    const ursDue = submit || (isEdit && !amending && editInfo?.viewer_edit_resets_approval === true);
    const missingUrs = ursDue ? linesMissingUrs(itemLines, (l) => lineUrsApplies(l)) : [];
    if (missingUrs.length > 0 && !issues.lines) issues.lines = missingUrsMessage(missingUrs, 'indent', 'submitted');
    setErrors(issues);
    if (Object.keys(issues).length > 0) {
      toast.error('Please complete the indent', Object.values(issues)[0]);
      // Only the URS is missing: its forms open, one after another.
      if (missingUrs.length > 0 && Object.keys(issues).length === 1) urs.openInTurn(missingUrs.map((l) => l.uid));
      return;
    }
    // An amendment is confirmed with its reason first (owner 5-Dec-2026: confirmation before consequential changes).
    if (amending && !confirmed) {
      setAmendOpen(true);
      return;
    }
    if (submitting.current) return;
    submitting.current = true;
    save.mutate({ submit }, { onSettled: () => { submitting.current = false; } });
  }

  if (isEdit && existing.error && !edit.filled) return <ErrorState error={existing.error} onRetry={() => void existing.refetch()} />;
  if (isEdit && !edit.filled) return <LoadingBlock label="Loading indent…" />;

  return (
    <>
      <PageHeader
        title={amending ? 'Amend Indent' : isEdit ? 'Edit Indent' : 'Create Indent'}
        subtitle={amending
          ? 'This indent is approved: add, remove or change lines. The reason you give is recorded with the old and new values.'
          : 'Enter the header once, then add item lines. Selecting an item fills in the rest.'}
        breadcrumbs={[
          { label: 'Purchase Indent', to: '/indents' },
          { label: amending ? 'Amend' : isEdit ? 'Edit' : 'New' },
        ]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/indents')}>
              Cancel
            </Button>
            <Button variant="secondary" size="sm" icon={<Save size={13} />}
                    loading={save.isPending && !save.variables?.submit}
                    disabled={editBlock != null} title={editBlock ?? undefined}
                    onClick={() => attemptSave(false)}>
              {amending ? 'Save amendment' : editingPending ? 'Save changes' : 'Save draft'}
            </Button>
            {!editingPending && (
              <Button variant="primary" size="sm" icon={<Send size={13} />}
                      loading={save.isPending && save.variables?.submit === true}
                      disabled={editBlock != null} title={editBlock ?? undefined}
                      onClick={() => attemptSave(true)}>
                Submit for approval
              </Button>
            )}
          </>
        }
      />

      {edit.changedElsewhere && <EditConflictNotice what="This indent" onReload={edit.reload} />}
      {editBlock != null && <HelpStrip tone="warning">{editBlock}</HelpStrip>}
      {editBlock == null && editInfo?.viewer_edit_resets_approval && !amending && (
        <HelpStrip tone="info">This indent is approved. Saving your changes sends it back for approval; the change is recorded in its history.</HelpStrip>
      )}
      {amending && (
        <HelpStrip tone="info">
          This indent is {existingStatus === 'CLOSED' ? 'closed (everything on it is ordered)' : 'approved'}. You are amending it:
          {amendSelfDecides
            ? ' new lines, increased quantities and changed items are approved under your authority; a reduction keeps the line approved.'
            : ' new lines, increased quantities and changed items go to the HOD for a decision (you raised or requested this indent); a reduction keeps the line approved.'}
          {' '}A line already on a purchase order keeps its item and unit, and its quantity cannot go below what is ordered.
          The department stays as approved. Every change is recorded with the old and new values, your name and the reason.
        </HelpStrip>
      )}

      <div onKeyDown={handleFormKeyDown}>
        {/* ── Header ────────────────────────────────────────────────────────── */}
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader title="Indent header" subtitle="The indent number is issued by the system when you save" />
        <CardBody>
          <div className="form-grid">
            <Field label="Indent no.">
              <Input value={isEdit ? String((existing.data as { indent_no?: string })?.indent_no ?? '') : 'Auto-generated'} disabled />
            </Field>
            <Field label="Raised by" hint="From your signed-in session — not editable">
              <Input value={user ? `${user.employeeName} (${user.employeeId})` : ''} disabled />
            </Field>
            <Field label="Requested By" error={errors.requesterUserId} hint="The employee this indent is for (optional)">
              <RequesterSelect
                value={requesterUserId}
                selectedName={requesterName}
                invalid={Boolean(errors.requesterUserId)}
                onChange={(uid, u) => {
                  isDirtyRef.current = true;
                  setRequesterUserId(uid);
                  setRequesterName(u?.employeeName ?? null);
                }}
              />
            </Field>
            <Field label="Date" required error={errors.indentDate}>
              <Input type="date" value={indentDate} max={loadedIndentDate.current && loadedIndentDate.current > todayIst() ? undefined : todayIst()} invalid={Boolean(errors.indentDate)} onChange={(e) => { isDirtyRef.current = true; setIndentDate(e.target.value); }} />
            </Field>
            <Field label="Expected date" required error={errors.requiredByDate} hint="Mandatory delivery target">
              <Input
                type="date"
                value={requiredByDate}
                min={indentDate}
                invalid={Boolean(errors.requiredByDate)}
                onChange={(e) => { isDirtyRef.current = true; setRequiredByDate(e.target.value); }}
              />
            </Field>
            <Field
              label="Indent type" required
              error={errors.indentTypeId ?? (!itemMasterTypes.isError && !itemMasterTypes.isLoading && itemMasterTypes.types.length === 0
                ? 'Item Master column L classifies no active item yet: no Indent Type to choose from.'
                : undefined)}
              hint={itemMasterTypes.isError ? (
                <span className="field-error" role="alert">
                  Could not load the Indent Types.{' '}
                  <Button
                    variant="ghost" size="sm" type="button"
                    onClick={() => { void itemMasterTypes.refetch(); }}
                    disabled={itemMasterTypes.isFetching}
                  >
                    {itemMasterTypes.isFetching ? 'Retrying...' : 'Retry'}
                  </Button>
                </span>
              ) : indentTypeHint}
            >
              <Select
                value={indentTypeId ?? ''}
                placeholder={itemMasterTypes.isLoading ? 'Loading...' : itemMasterTypes.isError ? 'Not available' : 'Select type'}
                disabled={itemMasterTypes.isLoading || (itemMasterTypes.isError && indentTypes.length === 0)}
                invalid={Boolean(errors.indentTypeId) || itemMasterTypes.isError}
                onChange={(e) => {
                  isDirtyRef.current = true;
                  const newTypeId = e.target.value ? Number(e.target.value) : null;
                  // Owner rule 4: a new type removes only the lines whose item column L files under
                  // ANOTHER type, after a confirmation listing them; other lines stay.
                  const remove = newTypeId == null ? [] : lines.filter((l) => {
                    const t = l.itemId != null ? itemTypes.get(l.itemId) : undefined;
                    return t?.id != null && t.id !== newTypeId;
                  });
                  if (newTypeId != null && remove.length > 0) {
                    setTypeChange({ typeId: newTypeId, remove });
                    return;
                  }
                  setIndentTypeId(newTypeId);
                }}
                options={indentTypes}
              />
            </Field>
            <Field label="Department" required error={errors.departmentId} hint={amending ? 'An amendment keeps the department it was approved for' : 'Defaults onto each line'}>
              <Select value={departmentId ?? ''} placeholder="Select department"
                      invalid={Boolean(errors.departmentId)}
                      disabled={amending}
                      onChange={(e) => {
                        // A new department always gets a fresh Cost Centre match.
                        isDirtyRef.current = true;
                        costCentreManualRef.current = false;
                        setDepartmentId(e.target.value ? Number(e.target.value) : null);
                      }}
                      options={departments} />
            </Field>
            <Field label="Cost centre" required error={errors.costCentreId} hint="Auto-matched from department — change anytime">
              <Select value={costCentreId ?? ''} placeholder="Select cost centre"
                      invalid={Boolean(errors.costCentreId)}
                      onChange={(e) => {
                        isDirtyRef.current = true;
                        costCentreManualRef.current = true;
                        setCostCentreId(e.target.value ? Number(e.target.value) : null);
                      }}
                      options={costCentres} />
            </Field>
            <Field label="Remarks" span={2}>
                <Input value={remarks} onChange={(e) => { isDirtyRef.current = true; setRemarks(e.target.value); }} placeholder="Purpose of this requisition" />
              </Field>
          </div>
        </CardBody>
      </Card>

      {/* ── Lines ─────────────────────────────────────────────────────────── */}
      <Card>
        <CardHeader
          title="Item lines"
          subtitle={`${itemLines.length} item line(s)`}
          actions={
            <div className="row items-center" style={{ gap: 8 }}>
              {allowUnclassified && indentTypeId != null && (
                <span title="Items with no Indent Type in Item Master column L. They may be indented, with a warning, until column L classifies them.">
                  <Checkbox
                    label="Unclassified items (no Indent Type in column L)"
                    checked={showUnclassified}
                    onChange={setShowUnclassified}
                  />
                </span>
              )}
              <Button
                variant="secondary"
                size="sm"
                icon={<Layers size={13} />}
                onClick={() => setMultiPickerOpen(true)}
                title="Select multiple items from master"
              >
                Add Multiple Items
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<Plus size={13} />}
                onClick={() => { isDirtyRef.current = true; setLines((ls) => [...ls, newLine()]); }}
              >
                Add line
              </Button>
            </div>
          }
        />
        <CardBody flush>
          {errors.lines && (
            <div style={{ padding: 'var(--sp-3) var(--sp-4)', background: 'var(--danger-50)', color: 'var(--danger-700)', fontSize: 'var(--text-sm)', borderBottom: '1px solid var(--danger-100)' }}>
              {errors.lines}
            </div>
          )}

          <div className="table-with-actions-rail">
            <div className="table-wrap">
              <table className="table table-compact" ref={linesTableRef}>
                <thead>
                  <tr>
                    <th style={{ width: 34 }}>#</th>
                    <th style={{ minWidth: 220 }}>Item Code</th>
                    <th style={{ minWidth: 190 }}>Item Description</th>
                    <th className="right" style={{ width: 100, minWidth: 100 }}>Indent Qty</th>
                    <th style={{ width: 90, minWidth: 90 }}>UOM</th>
                    <th style={{ minWidth: 180 }}>Item Specification</th>
                    <th style={{ minWidth: 160 }}>Remark</th>
                    <th style={{ minWidth: 200 }}>Machine No.</th>
                    <th style={{ minWidth: 130 }}>URS</th>
                    <th className="right" style={{ width: 95 }}>Live Stock</th>
                    <th className="right" style={{ width: 115 }}>Pending GRN</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => {
                    const problem = lineProblem(l.uid);
                    return (
                    <tr key={l.uid}>
                      <td className="cell-muted num">{i + 1}</td>
                      <td>
                        <div className="row" style={{ gap: 4 }}>
                          <div className="grow" style={{ minWidth: 0 }}>
                            {l.lockReason ? (
                              // Decided by the HOD, closed or on a PO: its item, quantity and unit stay as decided.
                              <div title={`Already ${l.lockReason}: its item, quantity and unit can no longer be changed`}>
                                <span className="cell-code">{l.itemCode}</span>
                                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Already {l.lockReason}</div>
                              </div>
                            ) : l.itemLockReason ? (
                              // Amendment: a line on a purchase order keeps its item and unit; its quantity stays editable.
                              <div title={`Already ${l.itemLockReason}: its item and unit can no longer be changed, nor the line removed`}>
                                <span className="cell-code">{l.itemCode}</span>
                                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>Already {l.itemLockReason}</div>
                              </div>
                            ) : (
                            /* Searches the whole Item Master on the server (it used to
                                filter only the first 50 items that had been preloaded). The
                                line's own code/description keep an already-chosen item
                                showing whatever the latest results are. */
                            <ItemSelect
                              value={l.itemId}
                              selectedCode={l.itemCode}
                              selectedDescription={l.itemDescription}
                              indentTypeId={indentTypeId}
                              allowUnclassified={allowUnclassified}
                              includeUnclassified={showUnclassified}
                              onChange={(itemId, item) => {
                                if (item) noteItemTypes([item]);
                                void selectItem(l.uid, itemId);
                              }}
                            />
                            )}
                          </div>
                          {l.itemId != null && (
                            <Button variant="ghost" size="sm" title="Item history" icon={<History size={13} />}
                                    onClick={() => setHistoryItemId(l.itemId)} />
                          )}
                        </div>
                      </td>
                      <td className="cell-wrap cell-strong" style={{ minWidth: 160, maxWidth: 280 }}>
                        {l.itemName && l.itemName.trim() && l.itemName.trim().toLowerCase() !== l.itemDescription.trim().toLowerCase() && (
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 500 }}>{l.itemName}</div>
                        )}
                        {text(l.itemDescription)}
                      </td>
                      <td>
                        <QtyInput
                          className="input-sm"
                          value={l.indentQty}
                          onChange={(e) => updateLine(l.uid, { indentQty: e.target.value })}
                          placeholder="0"
                          integerOnly={isIntegerUom(l.itemUnit)}
                          disabled={Boolean(l.lockReason)}
                          invalid={Boolean(problem) || (l.itemId != null && qtyCheck.problems.has(l.uid))}
                          aria-label={`Indent quantity for ${l.itemCode || `line ${i + 1}`}`}
                        />
                        {problem && <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{problem}</div>}
                        {!problem && l.minQty != null && Number(l.minQty) > 0 && (
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginTop: 2 }}>Ordered {qty(l.minQty)}: not below</div>
                        )}
                      </td>
                      <td>
                        <Select
                          className="input-sm" value={l.uomId ?? ''}
                          disabled={Boolean(l.lockReason) || Boolean(l.itemLockReason)}
                          onChange={(e) => updateLine(l.uid, { uomId: e.target.value ? Number(e.target.value) : null })}
                          options={uoms} placeholder="—"
                        />
                      </td>
                      <td className="cell-wrap cell-muted" style={{ minWidth: 140, maxWidth: 240 }}>
                        {l.itemSpecification
                          ? <SpecCell spec={l.itemSpecification} itemCode={l.itemCode} itemName={l.itemDescription} />
                          : '—'}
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
                        <MachineSelect
                          value={l.machineId}
                          machineNo={l.machineNo}
                          invalid={Boolean(lineFieldIssue(l.uid, 'machineId'))}
                          onChange={(machineId, m) => updateLine(l.uid, withLineMachine(l, machineId, m?.name ?? null))}
                        />
                        {lineFieldIssue(l.uid, 'machineId') && (
                          <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{lineFieldIssue(l.uid, 'machineId')}</div>
                        )}
                      </td>
                      <td>
                        <UrsCell
                          line={l}
                          issue={lineFieldIssue(l.uid, 'urs')}
                          onOpen={() => urs.open(l.uid)}
                          savesWith="indent"
                          ursApplies={lineUrsApplies(l)}
                        />
                      </td>
                      <td className="right num cell-muted">{l.live ? qty(l.live.liveStockQty) : '—'}</td>
                      <td className="right num cell-muted">{l.live ? qty(l.live.pendingGrnQty) : '—'}</td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {lines.length > 0 && (
              <div className="actions-rail">
                <table className="table table-compact" ref={railTableRef}>
                  <thead><tr><th style={{ width: 44 }} /></tr></thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.uid}>
                        <td className="right">
                          <Button variant="ghost" size="sm" onClick={() => removeLine(l.uid)} disabled={Boolean(l.lockReason || l.itemLockReason)}
                                  title={l.lockReason || l.itemLockReason ? `Already ${l.lockReason ?? l.itemLockReason}: it cannot be removed` : 'Remove line'}
                                  icon={<Trash2 size={13} style={l.lockReason || l.itemLockReason ? { opacity: 0.35 } : undefined} />} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {lines.every((l) => !l.itemId) && (
            <EmptyState
              icon={<Package />}
              title="No items selected yet"
              message="Search an Item Code above — description, UOM and specification fill in automatically from the Item Master."
            />
          )}
        </CardBody>
      </Card>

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
          {amending ? (
            <>
              <strong>Save amendment</strong> asks for the reason, then saves the changes in place: the indent keeps its
              number and approval history, and the purchase orders on it are not changed.
            </>
          ) : editingPending ? (
            <>This indent is <strong>awaiting approval</strong>. Saving keeps it pending — no need to resubmit.</>
          ) : (
            <>
              <strong>Save draft</strong> keeps this editable. <strong>Submit for approval</strong> sends it to
              the Purchase Head — approved indents can then be converted into purchase orders. A Purchase Head
              may still adjust it while it is pending approval.
            </>
          )}
        </span>
      </div>
      </div>

      <ItemHistoryModal itemId={historyItemId} context="indent" onClose={() => setHistoryItemId(null)} />

      {urs.dialog}

      {multiPickerOpen && (
        <ItemPickerDialog
          open={multiPickerOpen}
          onClose={() => setMultiPickerOpen(false)}
          multiSelect={true}
          indentTypeId={indentTypeId}
          allowUnclassified={allowUnclassified}
          initialUnclassified={showUnclassified}
          excludeIds={new Set(lines.map((l) => l.itemId).filter((id): id is number => id != null))}
          onSelectMultiple={(items) => { noteItemTypes(items); void handleAddMultipleItems(items); }}
          onSelect={(it) => { noteItemTypes([it]); void handleAddMultipleItems([it]); }}
          title="Select Multiple Items for Indent"
        />
      )}

      <ConfirmDialog
        open={amendOpen}
        onClose={() => { if (!save.isPending) setAmendOpen(false); }}
        title="Save this amendment?"
        variant="primary"
        confirmLabel="Save amendment"
        loading={save.isPending}
        requireReason
        reasonLabel="Reason for the amendment (optional)"
        reasonValue={amendReason}
        onReasonChange={setAmendReason}
        message={(() => {
          const saved = new Map((((existing.data as { lines?: Record<string, unknown>[] } | undefined)?.lines) ?? [])
            .map((l) => [Number(l.indent_line_id), l]));
          const kept = new Set(itemLines.filter((l) => l.id != null).map((l) => l.id!));
          const removed = [...saved.values()].filter((l) => !kept.has(Number(l.indent_line_id)));
          const added = itemLines.filter((l) => l.id == null);
          const changed = itemLines.filter((l) => {
            if (l.id == null) return false;
            const s = saved.get(l.id);
            return s != null && (Number(s.indent_qty) !== Number(l.indentQty) || Number(s.item_id) !== l.itemId || (s.uom_id == null ? null : Number(s.uom_id)) !== l.uomId);
          });
          return (
            <>
              <p style={{ marginTop: 0 }}>
                Indent <strong>{String((existing.data as { indent_no?: string } | undefined)?.indent_no ?? '')}</strong> is approved. This saves:
              </p>
              <ul style={{ margin: '8px 0', paddingLeft: 20 }}>
                {added.length > 0 && <li>{added.length} new line(s): {added.map((l) => `${l.itemCode} × ${qty(l.indentQty)}`).join(', ')}</li>}
                {changed.map((l) => {
                  const s = saved.get(l.id!)!;
                  return <li key={l.uid}><strong>{l.itemCode}</strong>: {qty(String(s.indent_qty))} → {qty(l.indentQty)}{Number(s.item_id) !== l.itemId ? ' (item changed)' : ''}</li>;
                })}
                {removed.length > 0 && <li>{removed.length} line(s) removed: {removed.map((l) => String(l.item_code)).join(', ')}</li>}
                {added.length === 0 && changed.length === 0 && removed.length === 0 && <li>Header or line details only (no quantity, item or line change).</li>}
              </ul>
              <p style={{ marginBottom: 0 }}>
                {amendSelfDecides
                  ? 'New and increased lines are approved under your authority. '
                  : 'New and increased lines go to the HOD for a decision before they can be ordered. '}
                The old and new values, your name and the reason are recorded in the indent's history.
              </p>
            </>
          );
        })()}
        onConfirm={() => attemptSave(false, true)}
      />

      <ConfirmDialog
        open={typeChange != null}
        onClose={() => setTypeChange(null)}
        title="Change the Indent Type?"
        variant="danger"
        confirmLabel={`Remove ${typeChange?.remove.length ?? 0} line(s) and change`}
        message={typeChange && (
          <>
            <p style={{ marginTop: 0 }}>
              Item Master column L files these items under another Indent Type, so they cannot stay on an indent of
              type <strong>{indentTypes.find((o) => o.value === typeChange.typeId)?.label ?? 'the new type'}</strong>:
            </p>
            <ul style={{ margin: '8px 0', paddingLeft: 20 }}>
              {typeChange.remove.map((l) => (
                <li key={l.uid}>
                  <strong>{l.itemCode}</strong> {l.itemDescription}
                  {' '}({l.itemId != null ? itemTypes.get(l.itemId)?.name ?? 'another type' : 'another type'})
                </li>
              ))}
            </ul>
            <p style={{ marginBottom: 0 }}>They will be removed; the other lines stay.</p>
          </>
        )}
        onConfirm={() => {
          if (!typeChange) return;
          const drop = new Set(typeChange.remove.map((l) => l.uid));
          isDirtyRef.current = true;
          setLines((ls) => {
            const kept = ls.filter((l) => !drop.has(l.uid));
            return kept.length > 0 ? kept : [newLine()];
          });
          setIndentTypeId(typeChange.typeId);
          setTypeChange(null);
        }}
      />
    </>
  );
}
