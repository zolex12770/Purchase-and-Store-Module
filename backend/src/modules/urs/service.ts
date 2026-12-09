/**
 * URS (User Requirement Specification) - owner directive 5-Dec-2026, migration 148.
 *
 * A URS belongs to ONE indent line, or to ONE Direct-PO line (a PO line without indent sources). It is part of
 * that document, never a separate transaction: it is created / changed with the indent or PO form (same database
 * transaction) or from the URS page, and it goes when its line goes (ON DELETE CASCADE).
 *
 * It records two supplier quotations, the final supplier and negotiated rate (the quotations stay as they were),
 * the technical specification, the purpose ticks, the purchase type and the machine. HOD, G.M and M.D sign the
 * PRINTED URS by hand: nothing here approves, signs or restricts anything electronically. The HOD approval in
 * the ERP stays the indent's own approval.
 *
 * Owner 8-Dec-2026: the URS applies to the Maintenance department only (department.ts). A line of another
 * department needs no URS, and none can be filled or changed for it; one it already has stays as a record
 * (listed, viewed, printed).
 */
import { z } from 'zod';
import type { Queryable } from '../../db/driver.js';
import { txQuery, txQueryOne } from '../../db/index.js';
import { auditIn, type AuditActor } from '../../core/audit.js';
import { ConflictError, NotFoundError, ValidationError, type FieldIssue } from '../../core/errors.js';
import { env } from '../../config/env.js';
import { assertUnchangedSince, expectedUpdatedAtSchema } from '../../domain/edit-version.js';
import type { AuthUser } from '../../auth/middleware.js';
import { machineScope, resolveMachine, type MachineScope } from './machines.js';
import { ursItemSql, ursOutsideMaintenanceError } from './department.js';

/* ── Input ──────────────────────────────────────────────────────────────────────────────────────────────── */

const RATE_TEXT = /^\d{1,14}(\.\d{1,4})?$/;

/** A rate: number or decimal text, >= 0, at most 4 decimals. '' / null = no rate. */
const rateField = z
  .union([z.number(), z.string()])
  .nullable()
  .optional()
  .transform((v, ctx) => {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const text = (typeof v === 'number' ? String(v) : v).trim().replace(/,/g, '');
    if (text === '') return null;
    if (!RATE_TEXT.test(text)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter the rate as a number, 0 or more, with at most 4 decimals.' });
      return z.NEVER;
    }
    return text;
  });

const idField = z
  .preprocess((v) => (v === '' ? null : typeof v === 'string' ? Number(v) : v), z.number().int().positive().nullable())
  .optional();

const text = (max: number) => z.string().max(max, `At most ${max} characters.`).optional();

export const ursInputSchema = z.object({
  supplier1Id: idField,
  supplier1Rate: rateField,
  supplier1UomId: idField,
  supplier1Quotation: text(500),
  supplier2Id: idField,
  supplier2Rate: rateField,
  supplier2UomId: idField,
  supplier2Quotation: text(500),
  finalSupplierId: idField,
  finalRate: rateField,
  technicalSpecification: text(4000),
  requiredSpecification: text(4000),
  technicalRemarks: text(4000),
  additionalDetails: text(4000),
  priorities: z
    .object({
      breakdown: z.boolean().optional(),
      pm: z.boolean().optional(),
      stock: z.boolean().optional(),
      improvement: z.boolean().optional(),
      redTag: z.boolean().optional(),
      project: z.boolean().optional(),
    })
    .optional(),
  purchaseType: z.enum(['NEW_PURCHASE', 'JOB_WORK']).optional(),
  machineId: idField,
  remarks: text(1000),
  /** The saved URS's updated_at as the form loaded it: a newer save elsewhere is then refused (409). */
  expectedUpdatedAt: expectedUpdatedAtSchema,
});
export type UrsInput = z.infer<typeof ursInputSchema>;

/* ── Rows and views ─────────────────────────────────────────────────────────────────────────────────────── */

interface UrsRow {
  id: string;
  urs_no: string;
  indent_id: string | null;
  indent_line_id: string | null;
  po_id: string | null;
  po_line_id: string | null;
  item_id: string;
  item_code: string;
  item_description: string;
  supplier1_id: string | null;
  supplier1_rate: string | null;
  supplier1_uom_id: string | null;
  supplier1_quotation: string;
  supplier2_id: string | null;
  supplier2_rate: string | null;
  supplier2_uom_id: string | null;
  supplier2_quotation: string;
  final_supplier_id: string | null;
  final_rate: string | null;
  technical_specification: string;
  required_specification: string;
  technical_remarks: string;
  additional_details: string;
  priority_breakdown: boolean;
  priority_pm: boolean;
  priority_stock: boolean;
  priority_improvement: boolean;
  priority_red_tag: boolean;
  priority_project: boolean;
  purchase_type: string;
  machine_id: string | null;
  machine_no: string | null;
  machine_department_id: string | null;
  remarks: string;
  pdf_url: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_by: string | null;
  updated_at: Date | string;
}

/** The stored values a save works on (after merging the input into what is saved). */
interface UrsValues {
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
  technicalSpecification: string;
  requiredSpecification: string;
  technicalRemarks: string;
  additionalDetails: string;
  priorities: { breakdown: boolean; pm: boolean; stock: boolean; improvement: boolean; redTag: boolean; project: boolean };
  purchaseType: 'NEW_PURCHASE' | 'JOB_WORK';
  remarks: string;
}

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
  priorities: UrsValues['priorities'];
  purchaseType: 'NEW_PURCHASE' | 'JOB_WORK';
  machineId: number | null;
  machineNo: string | null;
  machineDepartmentId: number | null;
  machineDepartmentName: string | null;
  remarks: string;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: Date | string;
  updatedBy: number | null;
  updatedByName: string | null;
  updatedAt: Date | string;
  /**
   * Owner 8-Dec-2026: the line is a Maintenance line (department.ts), the only kind whose URS may be filled or
   * changed. False: a record kept from before, viewed and printed only (mayEdit is then false too).
   */
  ursApplies: boolean;
  mayEdit: boolean;
  sheet: {
    applicable: boolean;
    written: boolean;
    /** WRITTEN (link in column L, read back), QUEUED, FAILED (last write-back attempt failed), NOT_YET (draft), NOT_APPLICABLE. */
    state: 'WRITTEN' | 'QUEUED' | 'FAILED' | 'NOT_YET' | 'NOT_APPLICABLE';
    reason: string | null;
  };
  /** The existing HOD approval of the indent line (no G.M / M.D approval exists in the ERP: they sign the print). */
  hodApproval: { status: 'APPROVED' | 'PENDING' | 'REJECTED' | 'NOT_SUBMITTED' | 'NOT_APPLICABLE'; by: string | null; at: Date | string | null };
  printCount: number;
  /** Register status: IMPLEMENTED (URS saved), FAILED (saved, but the sheet write-back of its indent failed). */
  registerStatus: 'IMPLEMENTED' | 'FAILED';
}

const num = (v: string | number | null | undefined): number | null => (v == null ? null : Number(v));
/** NUMERIC text without trailing zeros ("125.5000" -> "125.5"). */
const rateText = (v: string | null | undefined): string | null => {
  if (v == null) return null;
  const s = String(v);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

function valuesOf(row: UrsRow | null): UrsValues {
  return {
    supplier1Id: num(row?.supplier1_id),
    supplier1Rate: rateText(row?.supplier1_rate),
    supplier1UomId: num(row?.supplier1_uom_id),
    supplier1Quotation: row?.supplier1_quotation ?? '',
    supplier2Id: num(row?.supplier2_id),
    supplier2Rate: rateText(row?.supplier2_rate),
    supplier2UomId: num(row?.supplier2_uom_id),
    supplier2Quotation: row?.supplier2_quotation ?? '',
    finalSupplierId: num(row?.final_supplier_id),
    finalRate: rateText(row?.final_rate),
    technicalSpecification: row?.technical_specification ?? '',
    requiredSpecification: row?.required_specification ?? '',
    technicalRemarks: row?.technical_remarks ?? '',
    additionalDetails: row?.additional_details ?? '',
    priorities: {
      breakdown: row?.priority_breakdown ?? false,
      pm: row?.priority_pm ?? false,
      stock: row?.priority_stock ?? false,
      improvement: row?.priority_improvement ?? false,
      redTag: row?.priority_red_tag ?? false,
      project: row?.priority_project ?? false,
    },
    purchaseType: row?.purchase_type === 'JOB_WORK' ? 'JOB_WORK' : 'NEW_PURCHASE',
    remarks: row?.remarks ?? '',
  };
}

/** Input fields that were sent replace the saved ones; fields left out keep what is saved (defaults on create). */
function mergeInput(base: UrsValues, input: UrsInput): UrsValues {
  const pick = <T>(sent: T | undefined, saved: T): T => (sent === undefined ? saved : sent);
  const trimmed = (sent: string | undefined, saved: string) => (sent === undefined ? saved : sent.trim());
  return {
    supplier1Id: pick(input.supplier1Id, base.supplier1Id),
    supplier1Rate: pick(input.supplier1Rate, base.supplier1Rate),
    supplier1UomId: pick(input.supplier1UomId, base.supplier1UomId),
    supplier1Quotation: trimmed(input.supplier1Quotation, base.supplier1Quotation),
    supplier2Id: pick(input.supplier2Id, base.supplier2Id),
    supplier2Rate: pick(input.supplier2Rate, base.supplier2Rate),
    supplier2UomId: pick(input.supplier2UomId, base.supplier2UomId),
    supplier2Quotation: trimmed(input.supplier2Quotation, base.supplier2Quotation),
    finalSupplierId: pick(input.finalSupplierId, base.finalSupplierId),
    finalRate: pick(input.finalRate, base.finalRate),
    technicalSpecification: trimmed(input.technicalSpecification, base.technicalSpecification),
    requiredSpecification: trimmed(input.requiredSpecification, base.requiredSpecification),
    technicalRemarks: trimmed(input.technicalRemarks, base.technicalRemarks),
    additionalDetails: trimmed(input.additionalDetails, base.additionalDetails),
    priorities: {
      breakdown: pick(input.priorities?.breakdown, base.priorities.breakdown),
      pm: pick(input.priorities?.pm, base.priorities.pm),
      stock: pick(input.priorities?.stock, base.priorities.stock),
      improvement: pick(input.priorities?.improvement, base.priorities.improvement),
      redTag: pick(input.priorities?.redTag, base.priorities.redTag),
      project: pick(input.priorities?.project, base.priorities.project),
    },
    purchaseType: pick(input.purchaseType, base.purchaseType),
    remarks: trimmed(input.remarks, base.remarks),
  };
}

/** Field-level checks of the merged values. `prefix` is e.g. 'lines.2.urs.' or ''. */
function checkValues(v: UrsValues, prefix: string): FieldIssue[] {
  const issues: FieldIssue[] = [];
  if (v.technicalSpecification === '') {
    issues.push({ field: `${prefix}technicalSpecification`, message: 'Enter the technical specification of the item.' });
  }
  if (v.supplier1Rate != null && v.supplier1Id == null) {
    issues.push({ field: `${prefix}supplier1Id`, message: 'Choose Supplier 1 for the rate entered.' });
  }
  if (v.supplier2Rate != null && v.supplier2Id == null) {
    issues.push({ field: `${prefix}supplier2Id`, message: 'Choose Supplier 2 for the rate entered.' });
  }
  if (v.finalRate != null && v.finalSupplierId == null) {
    issues.push({ field: `${prefix}finalSupplierId`, message: 'Choose the final supplier for the negotiated rate.' });
  }
  if (v.supplier1Id != null && v.supplier2Id != null && v.supplier1Id === v.supplier2Id) {
    issues.push({ field: `${prefix}supplier2Id`, message: 'Supplier 2 must be a different supplier from Supplier 1.' });
  }
  return issues;
}

/**
 * Suppliers and UOMs named by the save must exist and be usable. A value the URS already holds is accepted as
 * it is (a supplier merged or deactivated since must not block an unrelated edit).
 */
async function checkMasters(q: Queryable, v: UrsValues, saved: UrsValues | null, prefix: string): Promise<FieldIssue[]> {
  const issues: FieldIssue[] = [];
  const supplierFields = [
    ['supplier1Id', v.supplier1Id, saved?.supplier1Id],
    ['supplier2Id', v.supplier2Id, saved?.supplier2Id],
    ['finalSupplierId', v.finalSupplierId, saved?.finalSupplierId],
  ] as const;
  const newSuppliers = supplierFields.filter(([, id, old]) => id != null && id !== old).map(([, id]) => id as number);
  if (newSuppliers.length > 0) {
    const rows = await txQuery<{ id: string; supplier_name: string; is_active: boolean; deleted_at: unknown; verification_status: string | null }>(
      q,
      `SELECT id, supplier_name, is_active, deleted_at, verification_status FROM suppliers WHERE id = ANY($1::bigint[])`,
      [newSuppliers],
    );
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    for (const [field, id, old] of supplierFields) {
      if (id == null || id === old) continue;
      const s = byId.get(id);
      if (!s || s.deleted_at != null) issues.push({ field: `${prefix}${field}`, message: 'Choose a supplier from the Supplier Master.' });
      else if (s.verification_status === 'MERGED') issues.push({ field: `${prefix}${field}`, message: `Supplier ${s.supplier_name} was merged into another supplier: choose that one.` });
      else if (!s.is_active) issues.push({ field: `${prefix}${field}`, message: `Supplier ${s.supplier_name} is inactive: choose another supplier.` });
    }
  }
  const uomFields = [
    ['supplier1UomId', v.supplier1UomId, saved?.supplier1UomId],
    ['supplier2UomId', v.supplier2UomId, saved?.supplier2UomId],
  ] as const;
  const newUoms = uomFields.filter(([, id, old]) => id != null && id !== old).map(([, id]) => id as number);
  if (newUoms.length > 0) {
    const rows = await txQuery<{ id: string }>(
      q,
      `SELECT id FROM lookups WHERE id = ANY($1::bigint[]) AND category = 'UOM' AND deleted_at IS NULL`,
      [newUoms],
    );
    const ok = new Set(rows.map((r) => Number(r.id)));
    for (const [field, id, old] of uomFields) {
      if (id != null && id !== old && !ok.has(id)) issues.push({ field: `${prefix}${field}`, message: 'Choose a unit from the UOM master.' });
    }
  }
  return issues;
}

/* ── Saving ─────────────────────────────────────────────────────────────────────────────────────────────── */

export interface UrsSaveArgs {
  input: UrsInput;
  actor: AuditActor;
  /** Machines the saving user may choose (machines.ts). */
  scope: MachineScope;
  /** Prefix of issue fields, e.g. 'lines.0.urs.' for the indent form; '' for the URS page. */
  fieldPrefix?: string;
  /** The URS page sends the updated_at it was loaded with. */
  expectedUpdatedAt?: string | null;
  /** 'create' refuses when the line already has a URS (POST /urs); default 'upsert'. */
  mode?: 'create' | 'update' | 'upsert';
}

export interface UrsSaveResult {
  id: number;
  ursNo: string;
  created: boolean;
  changed: boolean;
}

interface LineFacts {
  kind: 'INDENT' | 'PO';
  headerId: number;
  lineId: number;
  lineNo: number;
  docNo: string;
  status: string;
  itemId: number;
  itemCode: string;
  itemDescription: string;
  machineId: number | null;
  machineNo: string | null;
  machineDepartmentId: number | null;
  sourced: boolean;
  /** Owner 8-Dec-2026: a Maintenance line (department.ts); only its URS may be filled or changed. */
  ursApplies: boolean;
  /** The line's department as that rule reads it (null: none). */
  departmentName: string | null;
}

async function indentLineFacts(q: Queryable, lineId: number): Promise<LineFacts> {
  const r = await txQueryOne<{
    id: string; indent_id: string; indent_no: string; status: string; line_no: number; item_id: string; item_code: string;
    item_description: string; machine_id: string | null; machine_no: string | null; machine_department_id: string | null;
    urs_applies: boolean; department_name: string | null;
  }>(
    q,
    `SELECT l.id, l.indent_id, h.indent_no, h.status, l.line_no, l.item_id, l.item_code, l.item_description,
            l.machine_id, l.machine_no, l.machine_department_id,
            ${ursItemSql('i')} AS urs_applies, d.name AS department_name
       FROM purchase_indent_lines l JOIN purchase_indent_headers h ON h.id = l.indent_id
       LEFT JOIN items i ON i.id = l.item_id
       LEFT JOIN lookups d ON d.id = COALESCE(l.department_id, h.department_id)
      WHERE l.id = $1`,
    [lineId],
  );
  if (!r) throw NotFoundError('Indent line');
  return {
    kind: 'INDENT', headerId: Number(r.indent_id), lineId: Number(r.id), lineNo: Number(r.line_no), docNo: r.indent_no, status: r.status,
    itemId: Number(r.item_id), itemCode: r.item_code, itemDescription: r.item_description,
    machineId: num(r.machine_id), machineNo: r.machine_no, machineDepartmentId: num(r.machine_department_id), sourced: false,
    ursApplies: r.urs_applies === true, departmentName: r.department_name,
  };
}

async function poLineFacts(q: Queryable, lineId: number): Promise<LineFacts> {
  const r = await txQueryOne<{
    id: string; po_id: string; po_no: string; status: string; line_no: number; item_id: string; item_code: string;
    item_description: string; machine_id: string | null; machine_no: string | null; machine_department_id: string | null;
    sourced: boolean; urs_applies: boolean; department_name: string | null;
  }>(
    q,
    `SELECT l.id, l.po_id, h.po_no, h.status, l.line_no, l.item_id, l.item_code, l.item_description,
            l.machine_id, l.machine_no, l.machine_department_id,
            EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = l.id) AS sourced,
            ${ursItemSql('i')} AS urs_applies, d.name AS department_name
       FROM purchase_order_lines l JOIN purchase_order_headers h ON h.id = l.po_id
       LEFT JOIN items i ON i.id = l.item_id
       LEFT JOIN users ru ON ru.id = h.requester_user_id
       LEFT JOIN lookups d ON d.id = COALESCE(l.machine_department_id, ru.department_id)
      WHERE l.id = $1`,
    [lineId],
  );
  if (!r) throw NotFoundError('Purchase order line');
  return {
    kind: 'PO', headerId: Number(r.po_id), lineId: Number(r.id), lineNo: Number(r.line_no), docNo: r.po_no, status: r.status,
    itemId: Number(r.item_id), itemCode: r.item_code, itemDescription: r.item_description,
    machineId: num(r.machine_id), machineNo: r.machine_no, machineDepartmentId: num(r.machine_department_id),
    sourced: Boolean(r.sourced), ursApplies: r.urs_applies === true, departmentName: r.department_name,
  };
}

const SELECT_URS = `SELECT * FROM urs_forms`;

const docOf = (line: LineFacts): string => (line.kind === 'INDENT' ? `indent ${line.docNo}` : `purchase order ${line.docNo}`);

/** Owner 8-Dec-2026: the 422 for a URS filled or changed on a line outside the Maintenance department (department.ts). */
function outsideMaintenance(line: LineFacts, prefix: string, ursNo: string | null | undefined) {
  return ursOutsideMaintenanceError({
    what: `Line ${line.lineNo} (${line.itemCode}) of ${docOf(line)}`, department: line.departmentName, directPo: line.kind === 'PO',
    field: prefix ? prefix.replace(/\.$/, '') : line.kind === 'INDENT' ? 'indentLineId' : 'poLineId', ursNo,
  });
}

async function saveUrs(q: Queryable, line: LineFacts, args: UrsSaveArgs): Promise<UrsSaveResult> {
  const prefix = args.fieldPrefix ?? '';
  const what = docOf(line);
  if (line.status === 'CANCELLED') {
    throw ValidationError(`The ${what} is cancelled: its URS cannot be changed.`, [{ field: `${prefix}status`, message: 'Document cancelled.' }]);
  }
  if (line.kind === 'PO' && line.sourced) {
    const message = `This line of purchase order ${line.docNo} comes from an indent: its URS belongs to the indent line. Open the indent to fill or change it.`;
    throw ValidationError(message, [{ field: `${prefix}poLineId`, message }]);
  }
  const existing = await txQueryOne<UrsRow>(
    q,
    `${SELECT_URS} WHERE ${line.kind === 'INDENT' ? 'indent_line_id' : 'po_line_id'} = $1 FOR UPDATE`,
    [line.lineId],
  );
  // Item Master Col V (urs_require = TRUE) enables URS; items with URS Require = NO/blank cannot create a new URS,
  // while existing historical URS records stay editable/viewable/printable if already attached.
  if (!line.ursApplies && !existing) throw outsideMaintenance(line, prefix, null);
  if (existing && args.mode === 'create') {
    throw ConflictError(`Line ${line.itemCode} of ${what} already has URS ${existing.urs_no}: open it to make changes.`, {
      rule: 'URS_EXISTS', ursId: Number(existing.id),
    });
  }
  if (!existing && args.mode === 'update') throw NotFoundError('URS');
  // Review 5-Dec-2026: the indent / PO forms send the version their URS was loaded with too (input.expectedUpdatedAt).
  if (existing) assertUnchangedSince(existing.updated_at, args.expectedUpdatedAt ?? args.input.expectedUpdatedAt, `URS ${existing.urs_no}`);

  const saved = existing ? valuesOf(existing) : null;
  const v = mergeInput(saved ?? valuesOf(null), args.input);
  const issues = [...checkValues(v, prefix), ...(await checkMasters(q, v, saved, prefix))];

  // Machine: the one sent; else the line's machine; else what the URS already has.
  let machine: { id: number; machineNo: string; departmentId: number | null } | null;
  const currentMachine = existing?.machine_id != null
    ? { id: existing.machine_id, machineNo: existing.machine_no, departmentId: existing.machine_department_id }
    : null;
  if (args.input.machineId !== undefined) {
    const keep = args.input.machineId != null && args.input.machineId === line.machineId
      ? { id: line.machineId, machineNo: line.machineNo, departmentId: line.machineDepartmentId }
      : currentMachine;
    try {
      machine = await resolveMachine(q, args.input.machineId, args.scope, `${prefix}machineId`, keep);
    } catch (err) {
      const e = err as { details?: { issues?: FieldIssue[] }; issues?: FieldIssue[] };
      const found = e.details?.issues ?? e.issues;
      if (found) { issues.push(...found); machine = null; } else throw err;
    }
  } else if (line.machineId != null) {
    machine = { id: line.machineId, machineNo: line.machineNo ?? '', departmentId: line.machineDepartmentId };
  } else {
    machine = currentMachine
      ? { id: Number(currentMachine.id), machineNo: currentMachine.machineNo ?? '', departmentId: num(currentMachine.departmentId) }
      : null;
  }
  if (issues.length > 0) {
    throw ValidationError(issues.length === 1 ? `URS: ${issues[0]!.message}` : 'Please correct the highlighted URS fields.', issues);
  }

  const params = [
    line.itemId, line.itemCode, line.itemDescription,
    v.supplier1Id, v.supplier1Rate, v.supplier1UomId, v.supplier1Quotation,
    v.supplier2Id, v.supplier2Rate, v.supplier2UomId, v.supplier2Quotation,
    v.finalSupplierId, v.finalRate,
    v.technicalSpecification, v.requiredSpecification, v.technicalRemarks, v.additionalDetails,
    v.priorities.breakdown, v.priorities.pm, v.priorities.stock, v.priorities.improvement, v.priorities.redTag, v.priorities.project,
    v.purchaseType, machine?.id ?? null, machine?.machineNo ?? null, machine?.departmentId ?? null, v.remarks,
    args.actor.userId ?? null,
  ];

  if (!existing) {
    const seq = await txQueryOne<{ id: string }>(q, `SELECT nextval(pg_get_serial_sequence('urs_forms', 'id')) AS id`);
    const id = Number(seq!.id);
    const pdfUrl = `${env.FRONTEND_URL.replace(/\/+$/, '')}/urs/${id}`;
    const row = await txQueryOne<UrsRow>(
      q,
      `INSERT INTO urs_forms (
         id, indent_id, indent_line_id, po_id, po_line_id,
         item_id, item_code, item_description,
         supplier1_id, supplier1_rate, supplier1_uom_id, supplier1_quotation,
         supplier2_id, supplier2_rate, supplier2_uom_id, supplier2_quotation,
         final_supplier_id, final_rate,
         technical_specification, required_specification, technical_remarks, additional_details,
         priority_breakdown, priority_pm, priority_stock, priority_improvement, priority_red_tag, priority_project,
         purchase_type, machine_id, machine_no, machine_department_id, remarks,
         created_by, updated_by, pdf_url)
       VALUES ($30, $31, $32, $33, $34,
               $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
               $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $29, $35)
       RETURNING *`,
      [
        ...params,
        id,
        line.kind === 'INDENT' ? line.headerId : null,
        line.kind === 'INDENT' ? line.lineId : null,
        line.kind === 'PO' ? line.headerId : null,
        line.kind === 'PO' ? line.lineId : null,
        pdfUrl,
      ],
    );
    await auditIn(q, {
      actor: args.actor,
      action: 'CREATE',
      entity: 'urs_form',
      entityId: id,
      entityLabel: row!.urs_no,
      after: auditShape(row!),
      message: `URS ${row!.urs_no} filled for ${line.itemCode} on ${what}.`,
    });
    return { id, ursNo: row!.urs_no, created: true, changed: true };
  }

  const before = auditShape(existing);
  const row = await txQueryOne<UrsRow>(
    q,
    `UPDATE urs_forms SET
        item_id = $1, item_code = $2, item_description = $3,
        supplier1_id = $4, supplier1_rate = $5, supplier1_uom_id = $6, supplier1_quotation = $7,
        supplier2_id = $8, supplier2_rate = $9, supplier2_uom_id = $10, supplier2_quotation = $11,
        final_supplier_id = $12, final_rate = $13,
        technical_specification = $14, required_specification = $15, technical_remarks = $16, additional_details = $17,
        priority_breakdown = $18, priority_pm = $19, priority_stock = $20, priority_improvement = $21,
        priority_red_tag = $22, priority_project = $23,
        purchase_type = $24, machine_id = $25, machine_no = $26, machine_department_id = $27, remarks = $28,
        updated_by = $29, updated_at = now()
      WHERE id = $30
        AND (item_id, item_code, item_description,
             supplier1_id, supplier1_rate, supplier1_uom_id, supplier1_quotation,
             supplier2_id, supplier2_rate, supplier2_uom_id, supplier2_quotation,
             final_supplier_id, final_rate,
             technical_specification, required_specification, technical_remarks, additional_details,
             priority_breakdown, priority_pm, priority_stock, priority_improvement, priority_red_tag, priority_project,
             purchase_type, machine_id, machine_no, machine_department_id, remarks)
            IS DISTINCT FROM
            ($1::bigint, $2::text, $3::text,
             $4::bigint, $5::numeric, $6::bigint, $7::text,
             $8::bigint, $9::numeric, $10::bigint, $11::text,
             $12::bigint, $13::numeric,
             $14::text, $15::text, $16::text, $17::text,
             $18::boolean, $19::boolean, $20::boolean, $21::boolean, $22::boolean, $23::boolean,
             $24::text, $25::bigint, $26::text, $27::bigint, $28::text)
      RETURNING *`,
    [...params, Number(existing.id)],
  );
  if (!row) return { id: Number(existing.id), ursNo: existing.urs_no, created: false, changed: false };
  await auditIn(q, {
    actor: args.actor,
    action: 'UPDATE',
    entity: 'urs_form',
    entityId: Number(row.id),
    entityLabel: row.urs_no,
    before,
    after: auditShape(row),
    message: `URS ${row.urs_no} changed (${line.itemCode} on ${what}).`,
  });
  return { id: Number(row.id), ursNo: row.urs_no, created: false, changed: true };
}

function auditShape(r: UrsRow): Record<string, unknown> {
  const v = valuesOf(r);
  return {
    ursNo: r.urs_no,
    indentId: num(r.indent_id), indentLineId: num(r.indent_line_id), poId: num(r.po_id), poLineId: num(r.po_line_id),
    itemId: num(r.item_id), itemCode: r.item_code,
    ...v,
    machineId: num(r.machine_id), machineNo: r.machine_no, machineDepartmentId: num(r.machine_department_id),
  };
}

/** Creates or changes the URS of an indent line (same transaction as the indent save when called from it). */
export async function upsertIndentLineUrs(q: Queryable, indentLineId: number, args: UrsSaveArgs): Promise<UrsSaveResult> {
  return saveUrs(q, await indentLineFacts(q, indentLineId), args);
}

/** Creates or changes the URS of a Direct-PO line (a PO line without indent sources). */
export async function upsertPoLineUrs(q: Queryable, poLineId: number, args: UrsSaveArgs): Promise<UrsSaveResult> {
  return saveUrs(q, await poLineFacts(q, poLineId), args);
}

/** The line a saved URS belongs to. */
async function lineOfUrs(q: Queryable, id: number): Promise<{ line: LineFacts; ursNo: string }> {
  const link = await txQueryOne<{ indent_line_id: string | null; po_line_id: string | null; urs_no: string }>(
    q, 'SELECT indent_line_id, po_line_id, urs_no FROM urs_forms WHERE id = $1', [id],
  );
  if (!link) throw NotFoundError('URS');
  const line = link.indent_line_id != null
    ? await indentLineFacts(q, Number(link.indent_line_id))
    : await poLineFacts(q, Number(link.po_line_id));
  return { line, ursNo: link.urs_no };
}

/** Changes a URS by id (the URS page). */
export async function updateUrsById(q: Queryable, id: number, args: UrsSaveArgs): Promise<UrsSaveResult> {
  const { line } = await lineOfUrs(q, id);
  return saveUrs(q, line, { ...args, mode: 'update' });
}

/**
 * Owner 8-Dec-2026: refuses (422) a change to URS `id` when its line is outside the Maintenance department: that URS
 * stays as a record (viewed and printed, never changed). Said before the rights, whoever asks.
 */
export async function assertUrsChangeable(q: Queryable, id: number): Promise<void> {
  const { line, ursNo } = await lineOfUrs(q, id);
  if (!line.ursApplies) throw outsideMaintenance(line, '', ursNo);
}

/**
 * After an indent / PO save changed its lines: every URS of the document takes the line's item snapshot again,
 * and the line's machine when the line has one. Returns the number of URS rows changed.
 */
export async function refreshUrsFromLines(q: Queryable, ref: { indentId?: number; poId?: number }): Promise<number> {
  if (ref.indentId != null) {
    const rows = await txQuery(
      q,
      `UPDATE urs_forms u SET item_id = l.item_id, item_code = l.item_code, item_description = l.item_description,
              machine_id = COALESCE(l.machine_id, u.machine_id),
              machine_no = CASE WHEN l.machine_id IS NOT NULL THEN l.machine_no ELSE u.machine_no END,
              machine_department_id = CASE WHEN l.machine_id IS NOT NULL THEN l.machine_department_id ELSE u.machine_department_id END,
              updated_at = now()
         FROM purchase_indent_lines l
        WHERE u.indent_id = $1 AND l.id = u.indent_line_id
          AND (u.item_id IS DISTINCT FROM l.item_id OR u.item_code IS DISTINCT FROM l.item_code
               OR u.item_description IS DISTINCT FROM l.item_description
               OR (l.machine_id IS NOT NULL AND (u.machine_id IS DISTINCT FROM l.machine_id
                   OR u.machine_no IS DISTINCT FROM l.machine_no
                   OR u.machine_department_id IS DISTINCT FROM l.machine_department_id)))
       RETURNING u.id`,
      [ref.indentId],
    );
    return rows.length;
  }
  if (ref.poId != null) {
    const rows = await txQuery(
      q,
      `UPDATE urs_forms u SET item_id = l.item_id, item_code = l.item_code, item_description = l.item_description,
              machine_id = COALESCE(l.machine_id, u.machine_id),
              machine_no = CASE WHEN l.machine_id IS NOT NULL THEN l.machine_no ELSE u.machine_no END,
              machine_department_id = CASE WHEN l.machine_id IS NOT NULL THEN l.machine_department_id ELSE u.machine_department_id END,
              updated_at = now()
         FROM purchase_order_lines l
        WHERE u.po_id = $1 AND l.id = u.po_line_id
          AND (u.item_id IS DISTINCT FROM l.item_id OR u.item_code IS DISTINCT FROM l.item_code
               OR u.item_description IS DISTINCT FROM l.item_description
               OR (l.machine_id IS NOT NULL AND (u.machine_id IS DISTINCT FROM l.machine_id
                   OR u.machine_no IS DISTINCT FROM l.machine_no
                   OR u.machine_department_id IS DISTINCT FROM l.machine_department_id)))
       RETURNING u.id`,
      [ref.poId],
    );
    return rows.length;
  }
  return 0;
}

/* ── Rule: a new item needs a URS before submit / issue ─────────────────────────────────────────────────── */

export interface MissingUrs {
  /** 0-based position of the line among the document's lines ordered by line_no. */
  index: number;
  lineId: number;
  lineNo: number;
  itemCode: string;
}

/**
 * Lines of an indent (not rejected) whose item is new and that have no URS, read from the database (call it after
 * the lines and their URS were saved in the same transaction). Empty when the setting is off. Owner 8-Dec-2026:
 * Maintenance lines only (the line's department, else the indent's: department.ts); another department's new item
 * goes for approval without a URS.
 */
export async function indentLinesMissingUrs(q: Queryable, indentId: number): Promise<MissingUrs[]> {
  const lines = await txQuery<{
    id: string; line_no: number; item_id: string; item_code: string; approval_status: string | null; has_urs: boolean; urs_applies: boolean;
  }>(
    q,
    `SELECT l.id, l.line_no, l.item_id, l.item_code, l.approval_status,
            EXISTS (SELECT 1 FROM urs_forms u WHERE u.indent_line_id = l.id) AS has_urs,
            ${ursItemSql('i')} AS urs_applies
       FROM purchase_indent_lines l
       LEFT JOIN items i ON i.id = l.item_id
      WHERE l.indent_id = $1 ORDER BY l.line_no`,
    [indentId],
  );
  // `index` is the line's position among ALL the indent's lines (the form's field), so it is taken before filtering.
  return lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => l.urs_applies === true && l.approval_status !== 'REJECTED' && !l.has_urs)
    .map(({ l, index }) => ({ index, lineId: Number(l.id), lineNo: Number(l.line_no), itemCode: l.item_code }));
}

/**
 * Direct lines (no indent source) of a PO whose item has Item Master URS Require = YES and that have no URS.
 */
export async function poLinesMissingUrs(q: Queryable, poId: number): Promise<MissingUrs[]> {
  const lines = await txQuery<{
    id: string; line_no: number; item_id: string; item_code: string; sourced: boolean; has_urs: boolean; urs_applies: boolean;
  }>(
    q,
    `SELECT l.id, l.line_no, l.item_id, l.item_code,
            EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = l.id) AS sourced,
            EXISTS (SELECT 1 FROM urs_forms u WHERE u.po_line_id = l.id) AS has_urs,
            ${ursItemSql('i')} AS urs_applies
       FROM purchase_order_lines l
       LEFT JOIN items i ON i.id = l.item_id
      WHERE l.po_id = $1 ORDER BY l.line_no`,
    [poId],
  );
  return lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => l.urs_applies === true && !l.sourced && !l.has_urs)
    .map(({ l, index }) => ({ index, lineId: Number(l.id), lineNo: Number(l.line_no), itemCode: l.item_code }));
}

/**
 * Throws 422 naming every line that still needs its URS. `fieldOf` maps a missing line to the form field
 * (default `lines.<index>.urs`; the /submit and /issue endpoints pass () => 'urs').
 */
export function assertNoMissingUrs(
  missing: readonly MissingUrs[],
  docLabel: string,
  action: 'submitted' | 'issued',
  fieldOf: (m: MissingUrs) => string = (m) => `lines.${m.index}.urs`,
): void {
  if (missing.length === 0) return;
  const items = missing.map((m) => `line ${m.lineNo} (${m.itemCode})`).join(', ');
  const message = `${docLabel} cannot be ${action} yet: ${items} ${missing.length === 1 ? 'requires a URS' : 'require a URS'} `
    + '(Item Master: URS Require is Yes). Fill the URS first.';
  throw ValidationError(message, missing.map((m) => ({
    field: fieldOf(m),
    message: `${m.itemCode} has URS Require = Yes: fill its URS (suppliers, technical specification, priority, purchase type).`,
  })));
}

/* ── Reading ────────────────────────────────────────────────────────────────────────────────────────────── */

const has = (user: Pick<AuthUser, 'isSuperAdmin' | 'permissions'> | null | undefined, code: string) =>
  Boolean(user && (user.isSuperAdmin || user.permissions.has(code)));

/**
 * Rights to change an indent-line URS (spec "URS rights").
 * Review 5-Dec-2026: an indent role without the full machine scope (an HOD) changes the URS of its own
 * departments' indents only (`scope`: machines.ts machineScope; the line's department, else the indent's);
 * the raiser no longer once the HOD has approved that line.
 */
export function mayEditIndentUrs(
  user: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null | undefined,
  indent: {
    status: string; created_by: string | number | null; requested_by_user_id: string | number | null; requester_user_id: string | number | null;
    department_id?: string | number | null; line_approval_status?: string | null;
  },
  scope?: MachineScope | null,
): boolean {
  if (!user || indent.status === 'CANCELLED') return false;
  if (['po.create', 'po.edit'].some((c) => has(user, c))) return true;
  if (['indent.edit', 'indent.adjust', 'indent.approve'].some((c) => has(user, c))) {
    if (user.isSuperAdmin || scope == null || scope.all) return true;
    if (indent.department_id != null && scope.departmentIds.includes(Number(indent.department_id))) return true;
  }
  const own = [indent.created_by, indent.requested_by_user_id, indent.requester_user_id].some((v) => v != null && Number(v) === user.id);
  return own && has(user, 'indent.create') && (indent.status === 'DRAFT' || indent.status === 'PENDING_APPROVAL')
    && indent.line_approval_status !== 'APPROVED';
}

/** Rights to change a Direct-PO-line URS. */
export function mayEditPoUrs(
  user: Pick<AuthUser, 'isSuperAdmin' | 'permissions'> | null | undefined,
  po: { status: string; sourced: boolean },
): boolean {
  if (!user || po.status === 'CANCELLED' || po.sourced) return false;
  return ['po.create', 'po.edit', 'po.adjust'].some((c) => has(user, c));
}

interface ViewRow extends UrsRow {
  indent_no: string | null;
  indent_date: string | null;
  indent_status: string | null;
  indent_created_by: string | null;
  requested_by_user_id: string | null;
  requester_user_id: string | null;
  indent_line_no: number | null;
  indent_qty: string | null;
  indent_uom_code: string | null;
  line_approval_status: string | null;
  indent_department_name: string | null;
  indent_department_id: string | null;
  po_no: string | null;
  po_date: string | null;
  po_status: string | null;
  po_created_by: string | null;
  po_line_no: number | null;
  po_qty: string | null;
  po_uom_code: string | null;
  po_line_sourced: boolean;
  supplier1_name: string | null;
  supplier2_name: string | null;
  final_supplier_name: string | null;
  supplier1_uom_code: string | null;
  supplier2_uom_code: string | null;
  machine_department_name: string | null;
  created_by_name: string | null;
  updated_by_name: string | null;
  sheet_written: boolean;
  line_decided_at: Date | string | null;
  line_decided_by_name: string | null;
  header_approved_at: Date | string | null;
  header_approved_by_name: string | null;
  sheet_job_status: string | null;
  sheet_job_error: string | null;
  print_count: string | number;
  /** Owner 8-Dec-2026: the line is a Maintenance line (department.ts). */
  urs_applies: boolean;
}

const VIEW_SQL = `
  SELECT u.*,
         h.indent_no, to_char(h.indent_date, 'YYYY-MM-DD') AS indent_date, h.status AS indent_status,
         h.created_by AS indent_created_by, h.requested_by_user_id, h.requester_user_id,
         il.line_no AS indent_line_no, il.indent_qty, ilu.code AS indent_uom_code, il.approval_status AS line_approval_status,
         dep.name AS indent_department_name, dep.id AS indent_department_id,
         ph.po_no, to_char(ph.po_date, 'YYYY-MM-DD') AS po_date, ph.status AS po_status, ph.created_by AS po_created_by,
         pl.line_no AS po_line_no, pl.po_qty, plu.code AS po_uom_code,
         (u.po_line_id IS NOT NULL AND EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = u.po_line_id)) AS po_line_sourced,
         s1.supplier_name AS supplier1_name, s2.supplier_name AS supplier2_name, sf.supplier_name AS final_supplier_name,
         u1.code AS supplier1_uom_code, u2.code AS supplier2_uom_code,
         md.name AS machine_department_name,
         cu.employee_name AS created_by_name, uu.employee_name AS updated_by_name,
         il.approval_decided_at AS line_decided_at, ld.employee_name AS line_decided_by_name,
         h.approved_at AS header_approved_at, ha.employee_name AS header_approved_by_name,
         sj.status AS sheet_job_status, sj.last_error AS sheet_job_error,
         (SELECT count(*) FROM document_prints dp WHERE dp.doc_type = 'URS' AND dp.doc_id = u.id) AS print_count,
         (u.indent_id IS NOT NULL AND u.pdf_url IS NOT NULL AND EXISTS (
            SELECT 1 FROM fms_writeback_rows r
             WHERE r.doc_type = 'INDENT' AND r.doc_id = u.indent_id AND r.tab = 'FMS' AND r.state = 'ACTIVE'
               AND r.cells->>'L' = u.pdf_url)) AS sheet_written,
         ${ursItemSql('it')} AS urs_applies
    FROM urs_forms u
    LEFT JOIN purchase_indent_headers h ON h.id = u.indent_id
    LEFT JOIN purchase_indent_lines il ON il.id = u.indent_line_id
    LEFT JOIN lookups ilu ON ilu.id = il.uom_id
    LEFT JOIN lookups dep ON dep.id = COALESCE(il.department_id, h.department_id)
    LEFT JOIN purchase_order_headers ph ON ph.id = u.po_id
    LEFT JOIN purchase_order_lines pl ON pl.id = u.po_line_id
    LEFT JOIN items it ON it.id = COALESCE(il.item_id, pl.item_id, u.item_id)
    LEFT JOIN users pru ON pru.id = ph.requester_user_id
    LEFT JOIN lookups pdep ON pdep.id = COALESCE(pl.machine_department_id, pru.department_id)
    LEFT JOIN lookups plu ON plu.id = pl.uom_id
    LEFT JOIN suppliers s1 ON s1.id = u.supplier1_id
    LEFT JOIN suppliers s2 ON s2.id = u.supplier2_id
    LEFT JOIN suppliers sf ON sf.id = u.final_supplier_id
    LEFT JOIN lookups u1 ON u1.id = u.supplier1_uom_id
    LEFT JOIN lookups u2 ON u2.id = u.supplier2_uom_id
    LEFT JOIN lookups md ON md.id = u.machine_department_id
    LEFT JOIN users cu ON cu.id = u.created_by
    LEFT JOIN users uu ON uu.id = u.updated_by
    LEFT JOIN users ld ON ld.id = il.approval_decided_by
    LEFT JOIN users ha ON ha.id = h.approved_by
    LEFT JOIN LATERAL (SELECT q.status, q.last_error FROM fms_writeback_queue q
                        WHERE u.indent_id IS NOT NULL AND q.doc_type = 'INDENT' AND q.doc_id = u.indent_id
                        ORDER BY q.id DESC LIMIT 1) sj ON TRUE`;

function sheetOf(r: ViewRow): UrsView['sheet'] {
  if (r.po_id != null) {
    return { applicable: false, written: false, state: 'NOT_APPLICABLE', reason: 'Direct purchase order: the Purchase FMS sheet has no row for it, so the URS stays in the ERP.' };
  }
  if (r.indent_created_by == null) {
    return { applicable: false, written: false, state: 'NOT_APPLICABLE', reason: 'This indent came from the Purchase FMS sheet: the ERP never writes to its rows.' };
  }
  if (r.indent_status === 'CANCELLED' || r.indent_status === 'REJECTED' || r.line_approval_status === 'REJECTED') {
    return { applicable: false, written: false, state: 'NOT_APPLICABLE', reason: 'The indent line is cancelled or rejected: nothing is written to the sheet.' };
  }
  if (r.sheet_job_status === 'FAILED') {
    return { applicable: true, written: Boolean(r.sheet_written), state: 'FAILED', reason: `The last Purchase FMS write-back of this indent failed: ${r.sheet_job_error ?? 'no detail recorded'}. It is retried automatically.` };
  }
  if (r.sheet_written) return { applicable: true, written: true, state: 'WRITTEN', reason: null };
  if (r.indent_status === 'DRAFT') {
    return { applicable: true, written: false, state: 'NOT_YET', reason: 'Written to Purchase FMS column L (URS link) and M (status) when the indent is submitted.' };
  }
  if (r.sheet_job_status === 'SKIPPED') {
    return { applicable: false, written: false, state: 'NOT_APPLICABLE', reason: 'The write-back skipped this indent (another financial year file, or not an ERP-owned row).' };
  }
  return { applicable: true, written: false, state: 'QUEUED', reason: 'Queued for the Purchase FMS sheet (column L URS link, M status).' };
}

function hodOf(r: ViewRow): UrsView['hodApproval'] {
  if (r.indent_id == null) return { status: 'NOT_APPLICABLE', by: null, at: null };
  if (r.line_approval_status === 'REJECTED') return { status: 'REJECTED', by: r.line_decided_by_name, at: r.line_decided_at };
  if (r.line_approval_status === 'APPROVED') return { status: 'APPROVED', by: r.line_decided_by_name, at: r.line_decided_at };
  if (r.indent_status === 'APPROVED' || r.indent_status === 'CLOSED') return { status: 'APPROVED', by: r.header_approved_by_name, at: r.header_approved_at };
  if (r.indent_status === 'REJECTED') return { status: 'REJECTED', by: r.header_approved_by_name, at: r.header_approved_at };
  if (r.indent_status === 'DRAFT') return { status: 'NOT_SUBMITTED', by: null, at: null };
  return { status: 'PENDING', by: null, at: null };
}

function toView(
  r: ViewRow, user: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null | undefined, scope: MachineScope | null,
): UrsView {
  const isIndent = r.indent_id != null;
  const v = valuesOf(r);
  const ursApplies = r.urs_applies === true;
  return {
    id: Number(r.id),
    ursNo: r.urs_no,
    pdfUrl: r.pdf_url,
    linkType: isIndent ? 'INDENT' : 'PO',
    indentId: num(r.indent_id),
    indentNo: r.indent_no,
    indentDate: r.indent_date,
    indentLineId: num(r.indent_line_id),
    poId: num(r.po_id),
    poNo: r.po_no,
    poDate: r.po_date,
    poLineId: num(r.po_line_id),
    lineNo: isIndent ? num(r.indent_line_no) : num(r.po_line_no),
    documentStatus: isIndent ? r.indent_status : r.po_status,
    sheetOwned: isIndent ? r.indent_created_by == null : r.po_created_by == null,
    itemId: Number(r.item_id),
    itemCode: r.item_code,
    itemDescription: r.item_description,
    requiredQty: rateText(isIndent ? r.indent_qty : r.po_qty),
    uomCode: isIndent ? r.indent_uom_code : r.po_uom_code,
    departmentName: isIndent ? r.indent_department_name : r.machine_department_name,
    supplier1Id: v.supplier1Id,
    supplier1Name: r.supplier1_name,
    supplier1Rate: v.supplier1Rate,
    supplier1UomId: v.supplier1UomId,
    supplier1UomCode: r.supplier1_uom_code,
    supplier1Quotation: v.supplier1Quotation,
    supplier2Id: v.supplier2Id,
    supplier2Name: r.supplier2_name,
    supplier2Rate: v.supplier2Rate,
    supplier2UomId: v.supplier2UomId,
    supplier2UomCode: r.supplier2_uom_code,
    supplier2Quotation: v.supplier2Quotation,
    finalSupplierId: v.finalSupplierId,
    finalSupplierName: r.final_supplier_name,
    finalRate: v.finalRate,
    technicalSpecification: v.technicalSpecification,
    requiredSpecification: v.requiredSpecification,
    technicalRemarks: v.technicalRemarks,
    additionalDetails: v.additionalDetails,
    priorities: v.priorities,
    purchaseType: v.purchaseType,
    machineId: num(r.machine_id),
    machineNo: r.machine_no,
    machineDepartmentId: num(r.machine_department_id),
    machineDepartmentName: r.machine_department_name,
    remarks: v.remarks,
    createdBy: num(r.created_by),
    createdByName: r.created_by_name,
    createdAt: r.created_at,
    updatedBy: num(r.updated_by),
    updatedByName: r.updated_by_name,
    updatedAt: r.updated_at,
    ursApplies,
    // Owner 8-Dec-2026: another department's URS is a record only (department.ts).
    mayEdit: ursApplies && (isIndent
      ? mayEditIndentUrs(user, {
          status: r.indent_status ?? 'CANCELLED',
          created_by: r.indent_created_by,
          requested_by_user_id: r.requested_by_user_id,
          requester_user_id: r.requester_user_id,
          department_id: r.indent_department_id,
          line_approval_status: r.line_approval_status,
        }, scope)
      : mayEditPoUrs(user, { status: r.po_status ?? 'CANCELLED', sourced: r.po_line_sourced })),
    sheet: sheetOf(r),
    hodApproval: hodOf(r),
    printCount: Number(r.print_count ?? 0),
    registerStatus: r.sheet_job_status === 'FAILED' ? 'FAILED' : 'IMPLEMENTED',
  };
}

export interface UrsFilter {
  /** Every URS (the register), newest change first, at most `limit` (default 500). */
  all?: boolean;
  limit?: number;
  ids?: readonly number[];
  indentId?: number;
  poId?: number;
}

/** URS views, ordered by document and line. `user` decides `mayEdit` (null = false). */
export async function loadUrsViews(
  q: Queryable,
  filter: UrsFilter,
  user: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null | undefined,
): Promise<UrsView[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.ids) { params.push(filter.ids.map(Number)); where.push(`u.id = ANY($${params.length}::bigint[])`); }
  if (filter.indentId != null) { params.push(filter.indentId); where.push(`u.indent_id = $${params.length}`); }
  if (filter.poId != null) { params.push(filter.poId); where.push(`u.po_id = $${params.length}`); }
  if (where.length === 0 && !filter.all) return [];
  const rows = await txQuery<ViewRow>(
    q,
    filter.all
      ? `${VIEW_SQL} ORDER BY u.updated_at DESC, u.id DESC LIMIT ${Math.min(Math.max(filter.limit ?? 500, 1), 2000)}`
      : `${VIEW_SQL} WHERE ${where.join(' AND ')}
      ORDER BY u.indent_id NULLS LAST, il.line_no NULLS LAST, u.po_id NULLS LAST, pl.line_no NULLS LAST, u.id`,
    params,
  );
  const scope = user && 'roles' in user && Array.isArray((user as { roles?: unknown }).roles) && rows.some((r) => r.indent_id != null)
    ? await machineScope(q, user as Pick<AuthUser, 'id' | 'roles' | 'isSuperAdmin'>)
    : null;
  return rows.map((r) => toView(r, user, scope));
}

export async function loadUrsView(
  q: Queryable, id: number, user: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null | undefined,
): Promise<UrsView> {
  const [view] = await loadUrsViews(q, { ids: [id] }, user);
  if (!view) throw NotFoundError('URS');
  return view;
}

/** URS views of an indent keyed by indent line id (for GET /indents/:id lines[].urs). */
export async function ursByIndentLine(
  q: Queryable, indentId: number, user: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null | undefined,
): Promise<Map<number, UrsView>> {
  const views = await loadUrsViews(q, { indentId }, user);
  return new Map(views.map((v) => [v.indentLineId!, v]));
}

/** URS views of a PO keyed by PO line id (for GET /purchase-orders/:id lines[].urs). */
export async function ursByPoLine(
  q: Queryable, poId: number, user: Pick<AuthUser, 'id' | 'isSuperAdmin' | 'permissions'> | null | undefined,
): Promise<Map<number, UrsView>> {
  const views = await loadUrsViews(q, { poId }, user);
  return new Map(views.map((v) => [v.poLineId!, v]));
}

/* ── Register: lines that still need a URS ──────────────────────────────────────────────────────────── */

export interface PendingUrsLine {
  linkType: 'INDENT' | 'PO';
  documentId: number;
  documentNo: string;
  documentStatus: string;
  documentDate: string | null;
  lineId: number;
  lineNo: number;
  itemId: number;
  itemCode: string;
  itemDescription: string;
  qty: string;
  uomCode: string | null;
  machineNo: string | null;
  departmentName: string | null;
  createdByName: string | null;
}

/**
 * ERP lines that need a URS and have none: lines of draft / pending-approval ERP indents and of draft Direct POs whose
 * item has no purchase history outside that document (the same rule as itemsWithoutHistory). Rejected lines and
 * sheet-owned documents are left out, and (owner 8-Dec-2026, department.ts) lines of departments other than
 * Maintenance: they need none.
 */
export async function loadPendingUrsLines(q: Queryable, limit = 500): Promise<PendingUrsLine[]> {
  const rows = await txQuery<{
    link_type: 'INDENT' | 'PO'; document_id: string; document_no: string; document_status: string; document_date: string | null;
    line_id: string; line_no: number; item_id: string; item_code: string; item_description: string; qty: string;
    uom_code: string | null; machine_no: string | null; department_name: string | null; created_by_name: string | null;
  }>(
    q,
    `SELECT link_type, document_id, document_no, document_status, document_date, line_id, line_no,
            item_id, item_code, item_description, qty, uom_code, machine_no, department_name, created_by_name
       FROM (
       SELECT 'INDENT'::text AS link_type, h.id AS document_id, h.indent_no AS document_no, h.status AS document_status,
              to_char(h.indent_date, 'YYYY-MM-DD') AS document_date, l.id AS line_id, l.line_no, l.item_id, l.item_code,
              l.item_description, l.indent_qty::text AS qty, uo.code AS uom_code, l.machine_no,
              d.name AS department_name, cu.employee_name AS created_by_name
         FROM purchase_indent_lines l
         JOIN purchase_indent_headers h ON h.id = l.indent_id
         JOIN items it ON it.id = l.item_id
         LEFT JOIN lookups uo ON uo.id = l.uom_id
         LEFT JOIN lookups d ON d.id = COALESCE(l.department_id, h.department_id)
         LEFT JOIN users cu ON cu.id = h.created_by
        WHERE h.status IN ('DRAFT', 'PENDING_APPROVAL') AND h.created_by IS NOT NULL
          AND l.approval_status IS DISTINCT FROM 'REJECTED'
          AND ${ursItemSql('it')}
          AND NOT EXISTS (SELECT 1 FROM urs_forms u WHERE u.indent_line_id = l.id)
       UNION ALL
       SELECT 'PO', h.id, h.po_no, h.status, to_char(h.po_date, 'YYYY-MM-DD'), l.id, l.line_no, l.item_id, l.item_code,
              l.item_description, l.po_qty::text, uo.code, l.machine_no, md.name, cu.employee_name
         FROM purchase_order_lines l
         JOIN purchase_order_headers h ON h.id = l.po_id
         JOIN items it ON it.id = l.item_id
         LEFT JOIN lookups uo ON uo.id = l.uom_id
         LEFT JOIN users ru ON ru.id = h.requester_user_id
         LEFT JOIN lookups md ON md.id = COALESCE(l.machine_department_id, ru.department_id)
         LEFT JOIN users cu ON cu.id = h.created_by
        WHERE h.status = 'DRAFT' AND h.created_by IS NOT NULL
          AND ${ursItemSql('it')}
          AND NOT EXISTS (SELECT 1 FROM po_indent_sources s WHERE s.po_line_id = l.id)
          AND NOT EXISTS (SELECT 1 FROM urs_forms u WHERE u.po_line_id = l.id)
     ) c
      ORDER BY c.document_date DESC NULLS LAST, c.document_no, c.line_no
      LIMIT $1`,
    [Math.min(Math.max(limit, 1), 2000)],
  );
  return rows.map((r) => ({
    linkType: r.link_type, documentId: Number(r.document_id), documentNo: r.document_no, documentStatus: r.document_status,
    documentDate: r.document_date, lineId: Number(r.line_id), lineNo: Number(r.line_no), itemId: Number(r.item_id),
    itemCode: r.item_code, itemDescription: r.item_description, qty: rateText(r.qty) ?? r.qty, uomCode: r.uom_code,
    machineNo: r.machine_no, departmentName: r.department_name, createdByName: r.created_by_name,
  }));
}