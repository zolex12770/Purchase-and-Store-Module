/**
 * The final soft-copy formats (p2-docs): Purchase Indent, Purchase Order, GRN,
 * Requisition Slip and Material Issue Slip, and the URS (User Requirement
 * Specification, migration 148) of an indent line or a Direct-PO line.
 *
 * Every format is described ONCE as a DocModel, built from the database by
 * loaders.ts, and that one model is rendered three ways by render.ts: the HTML
 * the screens preview and print, the PDF (the same HTML through Chromium) and
 * the Excel workbook. So the preview, the paper, the PDF and the spreadsheet can
 * never carry different lines, quantities or totals.
 *
 * A model holds only values read from the database or the company settings
 * (app_settings company.*): no sample text, no default branding, no statutory
 * wording. A value the database does not have is printed as a dash, and a
 * section with nothing stored is left out.
 */
import type { CompanySettings } from '../../domain/company.js';

export type DocKind = 'indent' | 'po' | 'grn' | 'requisition' | 'issue-slip' | 'urs';

export type PrintDocType = 'INDENT' | 'PO' | 'GRN' | 'REQUISITION' | 'ISSUE_SLIP' | 'URS';

export interface DocKindDef {
  /** The document_prints.doc_type of this kind. */
  code: PrintDocType;
  /** What the document is called on screen. */
  label: string;
  /** Right needed to preview it. */
  view: string;
  /** Right needed to print it, download its PDF or Excel copy. */
  print: string;
  /** audit_logs.entity of this document (the same name its own module audits under). */
  entity: string;
}

export const DOC_KINDS: Readonly<Record<DocKind, DocKindDef>> = {
  indent: { code: 'INDENT', label: 'Purchase Indent', view: 'indent.view', print: 'indent.print', entity: 'purchase_indent' },
  po: { code: 'PO', label: 'Purchase Order', view: 'po.view', print: 'po.print', entity: 'purchase_order' },
  grn: { code: 'GRN', label: 'Goods Receipt Note', view: 'grn.view', print: 'grn.print', entity: 'grn' },
  requisition: {
    code: 'REQUISITION', label: 'Requisition Slip', view: 'requisition.view', print: 'requisition.print', entity: 'requisition',
  },
  'issue-slip': {
    code: 'ISSUE_SLIP', label: 'Material Issue Slip', view: 'requisition.view', print: 'requisition.print', entity: 'requisition_issue',
  },
  // The rights of an indent URS. A Direct-PO URS needs po.view / po.print instead (routes.ts
  // documentRights): a URS is part of the document it belongs to, never a document of its own.
  urs: {
    code: 'URS', label: 'User Requirement Specification', view: 'indent.view', print: 'indent.print', entity: 'urs_form',
  },
};

export const DOC_KIND_LIST = Object.keys(DOC_KINDS) as DocKind[];

export function isDocKind(v: unknown): v is DocKind {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(DOC_KINDS, v);
}

/**
 * How a cell value is shown: quantities and money are numbers in the Excel copy. A rate keeps
 * up to the 4 decimals it is stored with (a quoted rate of 12.3456 must not print as 12.35).
 */
export type CellKind = 'text' | 'qty' | 'money' | 'rate' | 'pct' | 'date' | 'datetime';

export interface DocColumn {
  key: string;
  header: string;
  kind?: CellKind;
  align?: 'l' | 'c' | 'r';
  /** CSS width of the column in the printed table. */
  width?: string;
  mono?: boolean;
  /**
   * A second value printed under this one in smaller type (e.g. the specification
   * under the description). The Excel copy gives it a column of its own.
   */
  subKey?: string;
  subHeader?: string;
}

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

export interface DocTable {
  columns: DocColumn[];
  rows: Row[];
  /** The totals row under the lines; keys are column keys. */
  totals?: Row | null;
  /** Shown instead of the table when it has no rows. */
  empty?: string;
}

export type Field = [label: string, value: string | null];

export interface DocSection {
  title: string;
  fields?: Field[];
  /** Tick boxes: every option is printed, ☑ when ticked and ☐ when not (a paper form shows them all). */
  checks?: { label: string; checked: boolean }[];
  /**
   * Long texts (a technical specification) printed one under the other across the section, each
   * label beside its full text with the line breaks it was typed with. A missing one prints as a dash.
   */
  paragraphs?: Field[];
  text?: string | null;
  table?: DocTable;
  /** Printed beside the section before it, in one row (two short sections, such as tick boxes). */
  beside?: boolean;
}

export interface DocSignature {
  label: string;
  /** The person the record names for this role; blank when it names nobody. */
  name: string | null;
  at?: string | null;
  /**
   * Information printed under the box, never in place of the signature: the URS HOD box shows
   * "Approved in ERP: <name>, <date>" while the HOD still signs the paper by hand.
   */
  note?: string | null;
}

export interface PrintStatus {
  printCount: number;
  firstPrintedAt: string | null;
  firstPrintedBy: string | null;
  lastPrintedAt: string | null;
  lastPrintedBy: string | null;
}

export interface PoPrintMeta {
  supplierName: string | null;
  supplierCode: string | null;
  supplierAddress: string | null;
  supplierGst: string | null;
  supplierStateCode: string | null;
  supplierStateName: string | null;
  supplierContact: string | null;
  supplierMobile: string | null;
  supplierEmail: string | null;
  quotationNo: string | null;
  quotationDate: string | null;
  expectedDate: string | null;
  deliveryAddress: string | null;
  indentNos: string | null;
  currencyCode: string | null;
  /**
   * INR for one unit of currencyCode, fixed when the PO was created (migration 150); null: the PO prints in INR
   * (an INR PO, or one created before order currencies had rates). Stored money is always INR.
   *
   * When it is set (and currencyCode is not INR) every money figure of the model is already in currencyCode:
   * the line rates and amounts, lines.totals.amount, gstBreakup, summary.fields, summary.grand and
   * summary.words (loaders.ts divides each INR part by the rate and adds up the converted parts, so the
   * printed figures add up). Quantities and percentages are unchanged.
   */
  exchangeRate?: number | null;
  /** When the exchange rate was fixed (purchase_order_headers.exchange_rate_at); printed beside the rate. */
  exchangeRateAt?: string | null;
  paymentTerms: string | null;
  remarks: string | null;
  /** The PO's own terms in print order (latest revision); printed grouped under their Terms Type. */
  terms: { typeName: string; typeOrder?: number; code: string; text: string }[];
  /** INTRA (CGST + SGST), INTER (IGST) or null (an order saved before the tax split: one GST figure). */
  taxType?: 'INTRA' | 'INTER' | null;
  /** The GST of the order by rate (lines and charges), summing to the stored tax totals; [] without tax. */
  gstBreakup?: PoGstBreakupRow[];
  preparedBy: string | null;
  preparedAt: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
}

/** One GST rate of a purchase order: its taxable value and tax, split as the order's tax type says. */
export interface PoGstBreakupRow {
  /** The rate in percent, e.g. "18". */
  rate: string;
  taxable: string;
  cgst: string | null;
  sgst: string | null;
  igst: string | null;
  tax: string;
}

export interface ReqPrintMeta {
  department: string | null;
  costCentre: string | null;
  machine: string | null;
  specialInstruction: string | null;
  preparedBy: string | null;
  preparedAt: string | null;
  issuedBy: string | null;
  issuedAt: string | null;
  approvedByHod: string | null;
  approvedAt: string | null;
  hodStatus: string | null;
  storeStatus: string | null;
}

export interface DocModel {
  kind: DocKind;
  /** The printed title, e.g. PURCHASE ORDER. */
  title: string;
  docNo: string;
  docDate: string | null;
  status: string | null;
  company: CompanySettings;
  /** The boxes under the title (party, references, request details). */
  boxes: { title: string; fields: Field[] }[];
  /** The lines table. A document of one item (the URS) has no columns: no lines table is printed. */
  lines: DocTable;
  /** The amounts panel beside the words box (PO), or none. */
  summary?: { fields: Field[]; grand: Field; words: string | null } | null;
  sections: DocSection[];
  signatures: DocSignature[];
  print: PrintStatus;
  poMeta?: PoPrintMeta;
  reqMeta?: ReqPrintMeta;
}
