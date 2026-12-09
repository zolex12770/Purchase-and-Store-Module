/**
 * URS: the User Requirement Specification of an indent line or a Direct-PO line (owner directive
 * 5-Dec-2026 "URS SYSTEM IMPLEMENTATION", migration 148; contract: .claude/urs/URS_SPEC.md).
 *
 * A URS records two supplier quotations, the final supplier and negotiated rate, the technical
 * specification, the purpose ticks, the purchase type and the machine. An item the business has
 * never indented, ordered or received (a "new item") needs one before its indent is submitted, or
 * before a Direct PO for it is issued (setting urs.required_for_new_items). HOD, G.M and M.D sign
 * the printed URS by hand: nothing here approves a URS electronically.
 *
 * The types mirror the API. The pure helpers below are what the forms send and show; they are
 * unit-tested (urs.test.ts) because the forms themselves have no render harness.
 */
import { useQuery } from '@tanstack/react-query';
import { api, qs } from './api';
import { money } from './format';
import { STALE } from './queryPolicy';
import { QTY_PATTERN, plainQty } from './quantity';

/* ── Types (the API contract) ────────────────────────────────────────────────────────── */

export type UrsPurchaseType = 'NEW_PURCHASE' | 'JOB_WORK';

/** C. Purpose / priority: several may be ticked. */
export interface UrsPriorities {
  breakdown: boolean;
  pm: boolean;
  stock: boolean;
  improvement: boolean;
  redTag: boolean;
  project: boolean;
}

/**
 * What a URS form sends: POST /urs, PUT /urs/:id, and `urs` on an indent / Direct-PO line.
 * The server takes every field as optional (defaults '' / null / false / 'NEW_PURCHASE'); this client
 * always sends the whole form. Rates are decimal text (>= 0, at most 4 decimals) or null.
 */
export interface UrsInput {
  supplier1Id: number | null;
  supplier1Rate: string | null;
  supplier1UomId: number | null;
  supplier1Quotation: string;
  supplier2Id: number | null;
  supplier2Rate: string | null;
  supplier2UomId: number | null;
  supplier2Quotation: string;
  finalSupplierId: number | null;
  finalRate: string | null;
  /** Required, not blank, at most 4,000 characters. */
  technicalSpecification: string;
  requiredSpecification: string;
  technicalRemarks: string;
  additionalDetails: string;
  priorities: UrsPriorities;
  purchaseType: UrsPurchaseType;
  /** Absent: the URS takes its line's machine. */
  machineId: number | null;
  remarks: string;
}

/** A saved URS as GET /urs/:id (and an indent / PO line's `urs`) returns it. */
export interface UrsView {
  id: number;
  ursNo: string;
  pdfUrl: string | null;
  linkType: 'INDENT' | 'PO';
  indentId: number | null;
  indentNo: string | null;
  indentDate: string | null;
  indentLineId: number | null;
  poId: number | null;
  poNo: string | null;
  poDate: string | null;
  poLineId: number | null;
  lineNo: number | null;
  documentStatus: string | null;
  sheetOwned: boolean;
  itemId: number;
  itemCode: string;
  itemDescription: string;
  requiredQty: string | null;
  uomCode: string | null;
  departmentName: string | null;
  supplier1Id: number | null;
  supplier1Name: string | null;
  supplier1Rate: string | null;
  supplier1UomId: number | null;
  supplier1UomCode: string | null;
  supplier1Quotation: string;
  supplier2Id: number | null;
  supplier2Name: string | null;
  supplier2Rate: string | null;
  supplier2UomId: number | null;
  supplier2UomCode: string | null;
  supplier2Quotation: string;
  finalSupplierId: number | null;
  finalSupplierName: string | null;
  finalRate: string | null;
  technicalSpecification: string;
  requiredSpecification: string;
  technicalRemarks: string;
  additionalDetails: string;
  priorities: UrsPriorities;
  purchaseType: UrsPurchaseType;
  machineId: number | null;
  machineNo: string | null;
  machineDepartmentId: number | null;
  machineDepartmentName: string | null;
  remarks: string;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: string;
  updatedBy: number | null;
  updatedByName: string | null;
  updatedAt: string;
  /** May the signed-in user change this URS (the server's answer). */
  mayEdit: boolean;
  /** Purchase FMS columns L (URS link) / M (status): does the sheet get it, is it there yet, and why not. */
  sheet: { applicable: boolean; written?: boolean; reason: string | null };
}

/** A machine the signed-in user may choose (GET /urs/machines): `name` is the Machine No (PPA-11). */
export interface MachineOption {
  id: number;
  code: string;
  name: string;
  departmentId: number | null;
  departmentName: string | null;
}

/** GET /urs/machines meta: every machine, or only those of these departments. */
export interface MachineScopeMeta {
  all: boolean;
  departmentIds: number[];
}

/** GET /urs/suppliers: the supplier picker of the URS (ordinary users hold no supplier.view). */
export interface UrsSupplierOption {
  id: number;
  supplierCode: string;
  supplierName: string;
  city: string | null;
  verificationStatus: string | null;
}

/** GET /urs/new-items: is the URS switched on, which items are new, and which departments take a URS (Maintenance). */
export interface NewItemsCheck {
  required: boolean;
  departmentIds?: number[];
  departments?: { id: number; name: string }[];
  items: Record<string, { isNew: boolean }>;
}

const URS_DEPT_RE = /\b(maintenance|maint)\b/i;

/**
 * Owner 8-Dec-2026: URS applies strictly to the Maintenance department.
 * Uses server-returned `departmentIds` when available, falling back to department name match.
 */
export function isUrsDepartment(
  departmentId: number | string | null | undefined,
  ursDepartmentIds?: readonly number[] | null,
  departmentName?: string | null,
): boolean {
  if (ursDepartmentIds && ursDepartmentIds.length > 0) {
    return departmentId != null && departmentId !== '' && ursDepartmentIds.includes(Number(departmentId));
  }
  return Boolean(departmentName && URS_DEPT_RE.test(departmentName));
}

/** Names for the ids a UrsInput holds, so a reopened form shows them. Display only: never sent. */
export interface UrsLabels {
  supplier1Name: string | null;
  supplier2Name: string | null;
  finalSupplierName: string | null;
  machineNo: string | null;
}

/* ── Constants ───────────────────────────────────────────────────────────────────────── */

export const URS_PRIORITIES: ReadonlyArray<{ key: keyof UrsPriorities; label: string }> = [
  { key: 'breakdown', label: 'Breakdown' },
  { key: 'pm', label: 'Preventive Maintenance (PM)' },
  { key: 'stock', label: 'Stock' },
  { key: 'improvement', label: 'Improvement' },
  { key: 'redTag', label: 'Red Tag' },
  { key: 'project', label: 'Project' },
];

export const URS_PURCHASE_TYPES: ReadonlyArray<{ value: UrsPurchaseType; label: string }> = [
  { value: 'NEW_PURCHASE', label: 'New Purchase' },
  { value: 'JOB_WORK', label: 'Job Work' },
];

/** The server's limits (characters): the form stops typing there and says so before saving. */
export const URS_LIMITS = { text: 4000, quotation: 500, remarks: 1000 } as const;

export const purchaseTypeLabel = (t: string | null | undefined): string =>
  URS_PURCHASE_TYPES.find((p) => p.value === t)?.label ?? 'New Purchase';

/* ── Empty values and mapping ────────────────────────────────────────────────────────── */

const noPriorities = (): UrsPriorities => ({ breakdown: false, pm: false, stock: false, improvement: false, redTag: false, project: false });

export function emptyUrs(): UrsInput {
  return {
    supplier1Id: null, supplier1Rate: null, supplier1UomId: null, supplier1Quotation: '',
    supplier2Id: null, supplier2Rate: null, supplier2UomId: null, supplier2Quotation: '',
    finalSupplierId: null, finalRate: null,
    technicalSpecification: '', requiredSpecification: '', technicalRemarks: '', additionalDetails: '',
    priorities: noPriorities(),
    purchaseType: 'NEW_PURCHASE',
    machineId: null,
    remarks: '',
  };
}

export const emptyUrsLabels = (): UrsLabels => ({ supplier1Name: null, supplier2Name: null, finalSupplierName: null, machineNo: null });

/** An id the API may send as text (BIGINT): a number, or null. */
const idOf = (v: unknown): number | null => (v == null || v === '' ? null : Number(v));
const textOf = (v: unknown): string => (v == null ? '' : String(v));
/** A stored NUMERIC(18,4) rate as the form shows it: '125.5000' -> '125.5'; none -> null. */
const rateOf = (v: unknown): string | null => (v == null || String(v).trim() === '' ? null : plainQty(String(v)));

/** A saved URS as the form edits it. */
export function ursFromView(v: UrsView): UrsInput {
  const p = (v.priorities ?? {}) as Partial<UrsPriorities>;
  return {
    supplier1Id: idOf(v.supplier1Id), supplier1Rate: rateOf(v.supplier1Rate), supplier1UomId: idOf(v.supplier1UomId),
    supplier1Quotation: textOf(v.supplier1Quotation),
    supplier2Id: idOf(v.supplier2Id), supplier2Rate: rateOf(v.supplier2Rate), supplier2UomId: idOf(v.supplier2UomId),
    supplier2Quotation: textOf(v.supplier2Quotation),
    finalSupplierId: idOf(v.finalSupplierId), finalRate: rateOf(v.finalRate),
    technicalSpecification: textOf(v.technicalSpecification),
    requiredSpecification: textOf(v.requiredSpecification),
    technicalRemarks: textOf(v.technicalRemarks),
    additionalDetails: textOf(v.additionalDetails),
    priorities: {
      breakdown: p.breakdown === true, pm: p.pm === true, stock: p.stock === true,
      improvement: p.improvement === true, redTag: p.redTag === true, project: p.project === true,
    },
    purchaseType: v.purchaseType === 'JOB_WORK' ? 'JOB_WORK' : 'NEW_PURCHASE',
    machineId: idOf(v.machineId),
    remarks: textOf(v.remarks),
  };
}

export function ursLabelsFromView(v: UrsView): UrsLabels {
  return {
    supplier1Name: v.supplier1Name ?? null,
    supplier2Name: v.supplier2Name ?? null,
    finalSupplierName: v.finalSupplierName ?? null,
    machineNo: v.machineNo ?? null,
  };
}

/* ── Validation and what is sent ─────────────────────────────────────────────────────── */

type RateKey = 'supplier1Rate' | 'supplier2Rate' | 'finalRate';
type SupplierKey = 'supplier1Id' | 'supplier2Id' | 'finalSupplierId';
const RATES: ReadonlyArray<{ rate: RateKey; supplier: SupplierKey; label: string; needsSupplier: string }> = [
  { rate: 'supplier1Rate', supplier: 'supplier1Id', label: 'Supplier 1 rate', needsSupplier: 'Choose Supplier 1 for this rate, or clear the rate.' },
  { rate: 'supplier2Rate', supplier: 'supplier2Id', label: 'Supplier 2 rate', needsSupplier: 'Choose Supplier 2 for this rate, or clear the rate.' },
  { rate: 'finalRate', supplier: 'finalSupplierId', label: 'The final rate', needsSupplier: 'Choose the final supplier for the negotiated rate, or clear the rate.' },
];
/** Each long text, named with its verb for the message ("The technical remarks are too long"). */
const TEXTS: ReadonlyArray<{ key: 'technicalSpecification' | 'requiredSpecification' | 'technicalRemarks' | 'additionalDetails'; subject: string }> = [
  { key: 'technicalSpecification', subject: 'The technical specification is' },
  { key: 'requiredSpecification', subject: 'The required specifications are' },
  { key: 'technicalRemarks', subject: 'The technical remarks are' },
  { key: 'additionalDetails', subject: 'The additional details are' },
];

/** A rate as typed, without spaces or thousands commas ("1,250.50" -> "1250.50"), as the server reads it. */
const rateText = (r: string | null): string => (r ?? '').trim().replace(/,/g, '');

/**
 * What is wrong with a URS form, by field (empty: nothing). The browser half of the server's check,
 * so the user is told before saving: the technical specification is required; a rate is a number of
 * 0 or more with at most 4 decimals, and needs its supplier; texts stay within the server's limits.
 */
export function validateUrs(v: UrsInput): Record<string, string> {
  const e: Record<string, string> = {};
  if (!v.technicalSpecification.trim()) {
    e.technicalSpecification = 'Enter the technical specification / description: a URS needs it.';
  }
  for (const t of TEXTS) {
    if (!e[t.key] && v[t.key].length > URS_LIMITS.text) {
      e[t.key] = `${t.subject} too long: at most ${URS_LIMITS.text.toLocaleString('en-IN')} characters.`;
    }
  }
  for (const r of RATES) {
    const rate = rateText(v[r.rate]);
    if (!rate) continue;
    if (!QTY_PATTERN.test(rate)) {
      e[r.rate] = `${r.label} must be a number of 0 or more, with at most 4 decimals (for example 125.50).`;
    } else if (v[r.supplier] == null) {
      e[r.rate] = r.needsSupplier;
    }
  }
  if (v.supplier1Id != null && v.supplier2Id != null && v.supplier1Id === v.supplier2Id) {
    e.supplier2Id = 'Supplier 2 must be a different supplier from Supplier 1.';
  }
  if (v.supplier1Quotation.length > URS_LIMITS.quotation) e.supplier1Quotation = `Supplier 1 quotation details are too long: at most ${URS_LIMITS.quotation} characters.`;
  if (v.supplier2Quotation.length > URS_LIMITS.quotation) e.supplier2Quotation = `Supplier 2 quotation details are too long: at most ${URS_LIMITS.quotation} characters.`;
  if (v.remarks.length > URS_LIMITS.remarks) e.remarks = `The remarks are too long: at most ${URS_LIMITS.remarks.toLocaleString('en-IN')} characters.`;
  return e;
}

/** A rate as sent: blank -> null, else the typed decimal text (validateUrs has checked it). */
const rateToSend = (r: string | null): string | null => {
  const t = rateText(r);
  return t === '' ? null : t;
};

/** What is sent for a URS: texts trimmed at their ends, a blank rate as null, nothing else added. */
export function ursPayload(v: UrsInput): UrsInput {
  return {
    supplier1Id: v.supplier1Id, supplier1Rate: rateToSend(v.supplier1Rate), supplier1UomId: v.supplier1UomId,
    supplier1Quotation: v.supplier1Quotation.trim(),
    supplier2Id: v.supplier2Id, supplier2Rate: rateToSend(v.supplier2Rate), supplier2UomId: v.supplier2UomId,
    supplier2Quotation: v.supplier2Quotation.trim(),
    finalSupplierId: v.finalSupplierId, finalRate: rateToSend(v.finalRate),
    technicalSpecification: v.technicalSpecification.trim(),
    requiredSpecification: v.requiredSpecification.trim(),
    technicalRemarks: v.technicalRemarks.trim(),
    additionalDetails: v.additionalDetails.trim(),
    priorities: {
      breakdown: v.priorities.breakdown === true, pm: v.priorities.pm === true, stock: v.priorities.stock === true,
      improvement: v.priorities.improvement === true, redTag: v.priorities.redTag === true, project: v.priorities.project === true,
    },
    purchaseType: v.purchaseType === 'JOB_WORK' ? 'JOB_WORK' : 'NEW_PURCHASE',
    machineId: v.machineId,
    remarks: v.remarks.trim(),
  };
}

/* ── A form line's machine and URS (IndentForm, PoForm Direct lines) ─────────────────── */

export interface LineUrsState {
  /** Machine No. of the line (Machine Master), optional. */
  machineId: number | null;
  /** The machine's number as saved or chosen, shown even when it is not in the user's list. */
  machineNo: string | null;
  /** The machine's department id (for Maintenance-only URS applicability on Direct PO lines). */
  machineDepartmentId?: number | null;
  /** The URS as the form holds it; null: none filled. */
  urs: UrsInput | null;
  /** The saved URS's id and number (an edit), or null. */
  ursId: number | null;
  ursNo: string | null;
  /** The saved URS's updated_at as loaded: sent with a changed URS so a newer save elsewhere is refused (409). */
  ursUpdatedAt?: string | null;
  /** Filled or changed in this form: only then is the URS sent with the save. */
  ursDirty: boolean;
  ursLabels: UrsLabels | null;
  /** A new item while the URS is required: it needs its URS before submitting / issuing. */
  isNewItem: boolean;
}

export const noLineUrs = (): LineUrsState => ({
  machineId: null, machineNo: null, machineDepartmentId: null, urs: null, ursId: null, ursNo: null, ursDirty: false, ursLabels: null, isNewItem: false,
});

/**
 * A line's machine and URS when its item is cleared or changed: both belong to the line (the server moves a
 * saved URS with its line), so they stay. Whether the new item needs a URS is asked again.
 */
export const keepLineUrs = (l: LineUrsState): LineUrsState => ({
  machineId: l.machineId, machineNo: l.machineNo, machineDepartmentId: l.machineDepartmentId ?? null,
  urs: l.urs, ursId: l.ursId, ursNo: l.ursNo, ursUpdatedAt: l.ursUpdatedAt,
  ursDirty: l.ursDirty, ursLabels: l.ursLabels, isNewItem: false,
});

/** A saved line's machine and URS (GET /indents/:id and GET /purchase-orders/:id lines). */
export function lineUrsFromServer(l: Record<string, unknown>): LineUrsState {
  const view = (l.urs ?? null) as UrsView | null;
  return {
    machineId: idOf(l.machine_id),
    machineNo: l.machine_no == null || l.machine_no === '' ? null : String(l.machine_no),
    machineDepartmentId: idOf(l.machine_department_id) ?? (view ? idOf(view.machineDepartmentId) : null),
    urs: view ? ursFromView(view) : null,
    ursId: view ? Number(view.id) : null,
    ursNo: view?.ursNo ?? null,
    ...(view?.updatedAt ? { ursUpdatedAt: view.updatedAt } : {}),
    ursDirty: false,
    ursLabels: view ? ursLabelsFromView(view) : null,
    isNewItem: l.is_new_item === true,
  };
}

/**
 * What one line sends with POST/PUT /indents, and with a Direct line of /purchase-orders: its machine
 * always (null clears it), its URS only when filled or changed in this form, with the URS's own machine
 * (an unchanged one is always accepted; the server then gives the URS the line's machine when the line has one).
 */
export function lineUrsPayload(
  l: Pick<LineUrsState, 'machineId' | 'urs' | 'ursDirty'> & { ursUpdatedAt?: string | null },
): { machineId: number | null; urs?: UrsInput & { expectedUpdatedAt?: string } } {
  return {
    machineId: l.machineId,
    ...(l.urs && l.ursDirty
      ? { urs: { ...ursPayload(l.urs), ...(l.ursUpdatedAt ? { expectedUpdatedAt: l.ursUpdatedAt } : {}) } }
      : {}),
  };
}

export const hasUrs = (l: Pick<LineUrsState, 'urs' | 'ursId'>): boolean => l.urs != null || l.ursId != null;

/**
 * The machine a line's URS has once saved: the line's when the line has one, else the URS's own (the
 * server's rule: a save gives every URS its line's machine, and keeps the URS's own when the line has none).
 */
export function ursMachineOf(l: Pick<LineUrsState, 'urs' | 'ursLabels' | 'machineId' | 'machineNo'>): { id: number | null; no: string | null } {
  if (l.machineId != null) return { id: l.machineId, no: l.machineNo };
  const id = l.urs?.machineId ?? null;
  return { id, no: id == null ? null : l.ursLabels?.machineNo ?? null };
}

/** What the URS form of a line starts from: its URS (or an empty one), with the machine it will have. */
export function ursDialogStart(l: Pick<LineUrsState, 'urs' | 'ursLabels' | 'machineId' | 'machineNo'>): { value: UrsInput; labels: UrsLabels } {
  const machine = ursMachineOf(l);
  return {
    value: { ...(l.urs ?? emptyUrs()), machineId: machine.id },
    labels: { ...(l.ursLabels ?? emptyUrsLabels()), machineNo: machine.no },
  };
}

/**
 * A line after its URS form was filled: the URS is kept to go with the document's save. A machine changed
 * in the form becomes the line's too: the line's machine would otherwise replace it on save. One left as it
 * started stays only the URS's (no new machine is put on the line, so none is checked against the user's).
 */
export function withFilledUrs(input: UrsInput, labels: UrsLabels, startMachineId: number | null): Partial<LineUrsState> {
  return {
    urs: input,
    ursLabels: labels,
    ursDirty: true,
    ...(input.machineId !== startMachineId
      ? { machineId: input.machineId, machineNo: input.machineId == null ? null : labels.machineNo }
      : {}),
  };
}

/**
 * A line's machine chosen in its column. A URS held in the form follows a machine chosen (the line's wins on
 * save anyway); cleared, the URS keeps its own, as the server keeps it.
 */
export function withLineMachine(
  l: Pick<LineUrsState, 'urs' | 'ursLabels'>, machineId: number | null, machineNo: string | null, departmentId?: number | null,
): Partial<LineUrsState> {
  return {
    machineId,
    machineNo: machineId == null ? null : machineNo,
    ...(departmentId !== undefined ? { machineDepartmentId: machineId == null ? null : departmentId } : {}),
    ...(l.urs && machineId != null
      ? { urs: { ...l.urs, machineId }, ursLabels: { ...(l.ursLabels ?? emptyUrsLabels()), machineNo } }
      : {}),
  };
}

/** The lines that may not go on without their URS: a new item (in Maintenance when `takesUrs` given) without one. */
export function linesMissingUrs<T extends Pick<LineUrsState, 'isNewItem' | 'urs' | 'ursId'>>(
  lines: readonly T[],
  takesUrs?: (line: T) => boolean,
): T[] {
  return lines.filter((l) => (takesUrs ? takesUrs(l) : true) && l.isNewItem && !hasUrs(l));
}

/** The URS button of a line: none (no item yet), required (a new item without one), filled, optional. */
export function ursButtonState(l: Pick<LineUrsState, 'isNewItem' | 'urs' | 'ursId'> & { itemId: number | null }): 'none' | 'required' | 'filled' | 'optional' {
  if (l.itemId == null) return 'none';
  if (hasUrs(l)) return 'filled';
  return l.isNewItem ? 'required' : 'optional';
}

/** Is this item new while the URS is required (GET /urs/new-items)? */
export const isNewItemIn = (check: NewItemsCheck | null | undefined, itemId: number): boolean =>
  check?.required === true && check.items?.[String(itemId)]?.isNew === true;

/**
 * The server's 422 issue for one field of line n ('lines.3.urs', 'lines.3.urs.supplier1Rate',
 * 'lines.3.machineId'), or undefined.
 */
export function lineIssue(errors: Readonly<Record<string, string>>, n: number, field: 'urs' | 'machineId'): string | undefined {
  if (n < 0) return undefined;
  const exact = errors[`lines.${n}.${field}`];
  if (exact) return exact;
  const nested = Object.entries(errors).find(([k]) => k.startsWith(`lines.${n}.${field}.`));
  return nested?.[1];
}

/** The machine and URS issues are shown in their own columns, not under the quantity. */
export const isUrsOrMachineIssue = (key: string): boolean => /^lines\.\d+\.(urs|machineId)(\.|$)/.test(key);

/** The server's issues of one URS by its field: those under `prefix` ('lines.3.urs.'), the prefix taken off. */
export function ursIssuesOf(errors: Readonly<Record<string, string>>, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, message] of Object.entries(errors)) {
    if (key.startsWith(prefix) && key.length > prefix.length) out[key.slice(prefix.length)] = message;
  }
  return out;
}

/**
 * The first line (by its number in the save) whose URS the server refused or asks for ('lines.N.urs',
 * 'lines.N.urs.supplier1Id'), or null: its URS form is opened, the issues on their fields.
 */
export function firstLineNeedingUrs(errors: Readonly<Record<string, string>>): number | null {
  const ns = Object.keys(errors)
    .map((k) => /^lines\.(\d+)\.urs(\.|$)/.exec(k)?.[1])
    .filter((n): n is string => n != null)
    .map(Number);
  return ns.length > 0 ? Math.min(...ns) : null;
}

/**
 * Why a submit / issue stops: the new items still without their URS, named. The server refuses the same
 * (422 'lines.N.urs'); saying it first saves a round trip and opens the right form.
 */
export function missingUrsMessage(items: readonly { itemCode: string }[], doc: 'indent' | 'purchase order', action: 'submitted' | 'issued'): string {
  const codes = items.map((l) => l.itemCode || 'An item').join(', ');
  return items.length === 1
    ? `${codes} has URS Require enabled in Item Master: fill its URS before the ${doc} is ${action}. Use the red Fill URS button on its line.`
    : `${codes} have URS Require enabled in Item Master: fill their URS before the ${doc} is ${action}. Use the red Fill URS buttons on their lines.`;
}

/** The view and print rights of a URS: those of the document it belongs to (a Direct-PO URS: the purchase order's). */
export const ursDocRights = (linkType: UrsView['linkType']): { view: string; print: string } =>
  (linkType === 'PO' ? { view: 'po.view', print: 'po.print' } : { view: 'indent.view', print: 'indent.print' });

/** A quoted rate as shown: 2 decimals, or up to the 4 it was typed with ('₹1,250.50', '₹12.3456'); none: '—'. */
export function ursRateText(rate: string | null | undefined): string {
  if (rate == null || String(rate).trim() === '') return '—';
  const decimals = (String(rate).split('.')[1] ?? '').replace(/0+$/, '').length;
  return money(rate, Math.min(4, Math.max(2, decimals)));
}

/** "PPA-11 · Power Press": the Machine No and its department. */
export const machineLabel = (m: Pick<MachineOption, 'name' | 'departmentName'>): string =>
  (m.departmentName ? `${m.name} · ${m.departmentName}` : m.name);

/* ── API ─────────────────────────────────────────────────────────────────────────────── */

/** The machines the signed-in user may choose, for every Machine No. picker. */
export const ursMachinesQuery = () => ({
  queryKey: ['urs', 'machines'] as const,
  queryFn: ({ signal }: { signal?: AbortSignal }) => api.getWithMeta<MachineOption[], MachineScopeMeta>('/urs/machines', signal),
  staleTime: STALE.master,
});

export function useAllowedMachines(enabled = true) {
  return useQuery({ ...ursMachinesQuery(), enabled });
}

export const ursSupplierSearchQuery = (term: string, limit = 25) => ({
  queryKey: ['urs', 'suppliers', term, limit] as const,
  queryFn: ({ signal }: { signal?: AbortSignal }) => api.get<UrsSupplierOption[]>(`/urs/suppliers${qs({ q: term || undefined, limit })}`, signal),
  staleTime: STALE.picker,
});

export function useUrsSupplierSearch(term: string, enabled = true) {
  return useQuery({ ...ursSupplierSearchQuery(term), enabled });
}

/** Which of these items are new (no earlier indent, order or receipt outside this indent / PO). */
export function checkNewItems(
  itemIds: readonly number[],
  context: { indentId?: number | null; poId?: number | null } = {},
): Promise<NewItemsCheck> {
  const ids = [...new Set(itemIds.filter((n) => Number.isInteger(n) && n > 0))];
  return api.get<NewItemsCheck>(`/urs/new-items${qs({
    itemIds: ids, indentId: context.indentId ?? undefined, poId: context.poId ?? undefined,
  })}`);
}

/**
 * GET /urs/new-items for a saved document's items (its page): whether the URS is switched on and which
 * items are new, asked as the forms ask (the document's own lines are not the item's history).
 */
export function useNewItemsCheck(
  itemIds: readonly number[],
  context: { indentId?: number | null; poId?: number | null },
  enabled = true,
) {
  const ids = [...new Set(itemIds.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  return useQuery({
    queryKey: ['urs', 'new-items', context.indentId ?? null, context.poId ?? null, ids.join(',')] as const,
    queryFn: () => checkNewItems(ids, context),
    enabled: enabled && ids.length > 0,
  });
}

/**
 * Does a saved line still need its URS: a new item without one. The check's word when it is in (it also
 * knows whether the URS is switched on), else the page's own `is_new_item`.
 */
export function lineNeedsUrs(
  line: { item_id: number | string; is_new_item?: boolean | null; urs?: unknown },
  check: NewItemsCheck | null | undefined,
): boolean {
  if (line.urs != null) return false;
  return check ? isNewItemIn(check, Number(line.item_id)) : line.is_new_item === true;
}

export const ursQuery = (id: string | number) => ({
  queryKey: ['urs', String(id)] as const,
  queryFn: ({ signal }: { signal?: AbortSignal }) => api.get<UrsView>(`/urs/${id}`, signal),
});

/** Every URS of an indent or of a purchase order. */
export const listUrs = (by: { indentId: number } | { poId: number }) => api.get<UrsView[]>(`/urs${qs(by)}`);

/** POST /urs: a URS for a saved indent line or Direct-PO line (409 when the line already has one). */
export const createUrs = (link: { indentLineId: number } | { poLineId: number }, input: UrsInput) =>
  api.post<UrsView>('/urs', { ...link, ...ursPayload(input) });

/** PUT /urs/:id, refused (409) when someone saved it after `expectedUpdatedAt`. */
export const updateUrs = (id: number, input: UrsInput, expectedUpdatedAt?: string | null) =>
  api.put<UrsView>(`/urs/${id}`, { ...ursPayload(input), ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) });
