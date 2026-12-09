/**
 * The Terms & Conditions of a purchase order (migration 078, owner directive 2026-12-01).
 *
 *  - A new PO starts, type by type in print order, with its supplier's own terms; else (Payment
 *    Terms only) the supplier's payment_terms: the master term with that text, or the text itself
 *    when the master has none (as every PO carried it before 078); else the type's default terms.
 *  - The PO keeps its own copy (purchase_order_terms): type, code and text are copied, so a master
 *    edit never changes an existing PO. A draft's copy (revision 0) is replaced on every save, and
 *    only a holder of po_terms.edit may make it differ from what the supplier and the defaults give.
 *    Issuing freezes it; afterwards it changes only by an amendment (po_terms.adjust, with a
 *    reason), which adds revision n. The database refuses any change to a frozen copy.
 *  - purchase_order_headers.payment_terms is kept equal to the PO's Payment Terms rows (lists,
 *    exports and the Google replica read that column).
 */
import { z } from 'zod';
import { txQuery, txQueryOne, type Queryable } from '../../db/index.js';
import {
  AuthorizationError, BusinessRuleError, ConflictError, NotFoundError, ValidationError,
} from '../../core/errors.js';
import { setHistoryReason } from '../../core/actor-context.js';
import { statusLabel, type PoStatus } from '../../domain/status.js';

/** The seeded type whose rows make up purchase_order_headers.payment_terms. */
export const PAYMENT_TYPE_CODE = 'PAYMENT';

export const AMEND_TERMS_MESSAGE =
  'The terms of an issued purchase order are changed with "Amend terms" (needs po_terms.adjust and a reason), not by editing the order.';

export type PoTermSource = 'SUPPLIER' | 'DEFAULT' | 'MANUAL_PICK' | 'MANUAL_TEXT' | 'LEGACY';

/** One term of a PO as it is kept (purchase_order_terms). */
export interface PoTermRow {
  termsTypeId: number;
  typeCode: string;
  typeName: string;
  typeSortOrder: number;
  termId: number | null;
  termCode: string;
  termVersion: number | null;
  text: string;
  source: PoTermSource;
  isIncomplete: boolean;
}

/** The longest term text (chk_po_terms_text, chk_terms_description). */
const MAX_TERM_TEXT = 2000;

/**
 * Terms on one purchase order: any number may be chosen (owner, 2026-12-03); the cap only guards
 * the request size. The whole master is about 100 terms.
 */
export const MAX_TERMS_PER_PO = 300;

/** One term as the PO form sends it. The array order is the order within each type. */
export const poTermInputSchema = z.object({
  termId: z.coerce.number().int().positive().nullable().default(null),
  termsTypeId: z.coerce.number().int().positive(),
  text: z.string().trim().min(1, 'Enter the text of the term.').max(MAX_TERM_TEXT, 'A term is at most 2,000 characters.'),
});
export type PoTermInput = z.infer<typeof poTermInputSchema>;

/** A PO's terms as sent (create, edit, amend), in order. */
export const poTermsListSchema = z.array(poTermInputSchema)
  .max(MAX_TERMS_PER_PO, `At most ${MAX_TERMS_PER_PO} terms on one purchase order.`);

export interface TermsActor { userId: number | null; name: string | null }

/** What the PO form, the print and the audit trail are given for one row. */
export const termSummary = (r: PoTermRow) => ({ type: r.typeName, code: r.termCode, text: r.text, source: r.source });

/* ── Master reads ────────────────────────────────────────────────────────────────────────────── */

interface TypeRow {
  id: number; code: string; name: string; sort_order: number;
  allow_multiple: boolean; is_required: boolean; is_active: boolean;
}

interface MasterRow {
  id: number; code: string; terms_type_id: number; description: string; version: number;
  is_active: boolean; is_incomplete: boolean;
}

async function loadTypes(q: Queryable): Promise<Map<number, TypeRow>> {
  const rows = await txQuery<TypeRow>(
    q, 'SELECT id, code, name, sort_order, allow_multiple, is_required, is_active FROM terms_types',
  );
  return new Map(rows.map((t) => [Number(t.id), { ...t, id: Number(t.id), sort_order: Number(t.sort_order) }]));
}

const MASTER_COLUMNS = 'c.id, c.code, c.terms_type_id, c.description, c.version, c.is_active, c.is_incomplete';

const byTypeOrder = (a: TypeRow, b: TypeRow) => a.sort_order - b.sort_order || a.name.localeCompare(b.name);

/** Print order: type by type (the type's order, then its name); within a type the order given. */
export function inPrintOrder<T extends { typeSortOrder: number; typeName: string }>(rows: readonly T[]): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.typeSortOrder - b.r.typeSortOrder || a.r.typeName.localeCompare(b.r.typeName) || a.i - b.i)
    .map((x) => x.r);
}

function fromMaster(t: TypeRow, m: MasterRow, source: PoTermSource): PoTermRow {
  return {
    termsTypeId: t.id, typeCode: t.code, typeName: t.name, typeSortOrder: t.sort_order,
    termId: Number(m.id), termCode: m.code, termVersion: Number(m.version), text: m.description, source,
    isIncomplete: Boolean(m.is_incomplete),
  };
}

const typedRow = (t: TypeRow, text: string, source: PoTermSource): PoTermRow => ({
  termsTypeId: t.id, typeCode: t.code, typeName: t.name, typeSortOrder: t.sort_order,
  termId: null, termCode: '', termVersion: null, text, source, isIncomplete: false,
});

/** Texts compare as the owner reads them: case and runs of spaces do not matter. */
const sameText = (a: string, b: string) =>
  a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

async function paymentType(q: Queryable): Promise<TypeRow> {
  const t = [...(await loadTypes(q)).values()].find((x) => x.code === PAYMENT_TYPE_CODE);
  if (!t) throw BusinessRuleError('The Payment Terms type is missing from the Terms & Conditions master.');
  return t;
}

/** The active Payment Terms master entry whose text is `text`, if there is one. */
async function paymentTermWithText(q: Queryable, text: string): Promise<MasterRow | null> {
  if (!text.trim()) return null;
  const rows = await txQuery<MasterRow>(
    q,
    `SELECT ${MASTER_COLUMNS} FROM terms_conditions c JOIN terms_types t ON t.id = c.terms_type_id
      WHERE t.code = $1 AND t.is_active AND c.is_active ORDER BY c.sort_order, c.id`,
    [PAYMENT_TYPE_CODE],
  );
  return rows.find((m) => sameText(m.description, text)) ?? null;
}

/**
 * The terms a new PO for this supplier starts with (owner, 2026-12-01), per active type in print
 * order: the supplier's own terms of the type; else, for Payment Terms, the master term whose text
 * equals the supplier's payment_terms (preselected), or that text as typed when the master has no
 * such entry (a PO has always carried its supplier's payment terms); else the type's default
 * terms. Inactive terms never come.
 */
export async function resolvePoTerms(q: Queryable, supplierId: number | null): Promise<PoTermRow[]> {
  const types = [...(await loadTypes(q)).values()].filter((t) => t.is_active).sort(byTypeOrder);
  const own = supplierId
    ? await txQuery<MasterRow>(
      q,
      `SELECT ${MASTER_COLUMNS} FROM supplier_terms st JOIN terms_conditions c ON c.id = st.term_id
        WHERE st.supplier_id = $1 AND c.is_active ORDER BY st.sort_order, st.id`,
      [supplierId],
    )
    : [];
  const defaults = await txQuery<MasterRow>(
    q, `SELECT ${MASTER_COLUMNS} FROM terms_conditions c WHERE c.is_default AND c.is_active ORDER BY c.sort_order, c.id`,
  );
  const supplierPayment = (supplierId
    ? (await txQueryOne<{ payment_terms: string | null }>(q, 'SELECT payment_terms FROM suppliers WHERE id = $1', [supplierId]))?.payment_terms ?? ''
    : '').trim();
  const paymentMatch = await paymentTermWithText(q, supplierPayment);

  const out: PoTermRow[] = [];
  for (const t of types) {
    const mine = own.filter((m) => Number(m.terms_type_id) === t.id);
    if (mine.length > 0) out.push(...mine.map((m) => fromMaster(t, m, 'SUPPLIER')));
    else if (t.code === PAYMENT_TYPE_CODE && paymentMatch) out.push(fromMaster(t, paymentMatch, 'SUPPLIER'));
    else if (t.code === PAYMENT_TYPE_CODE && supplierPayment && supplierPayment.length <= MAX_TERM_TEXT) {
      out.push(typedRow(t, supplierPayment, 'SUPPLIER'));
    } else out.push(...defaults.filter((m) => Number(m.terms_type_id) === t.id).map((m) => fromMaster(t, m, 'DEFAULT')));
  }
  return out;
}

/* ── Checking what was sent ──────────────────────────────────────────────────────────────────── */

const rowKey = (r: Pick<PoTermRow, 'termsTypeId' | 'termId' | 'text'>) => `${r.termsTypeId}|${r.termId ?? ''}|${r.text}`;

/** Same terms, in the same order: what a PO prints would not change. */
export function sameTerms(a: readonly PoTermRow[], b: readonly PoTermRow[]): boolean {
  return a.length === b.length && a.every((r, i) => rowKey(r) === rowKey(b[i]!));
}

/** The PO's payment_terms column: its Payment Terms rows. */
export function paymentTermsText(rows: readonly PoTermRow[]): string {
  return rows.filter((r) => r.typeCode === PAYMENT_TYPE_CODE).map((r) => r.text).join('; ');
}

/**
 * The rows a PO keeps from what the form sent, in print order. The server takes the type, code,
 * version and incomplete flag from the master, never from the client; a term must be active unless
 * the PO already carries it. A row the PO (or the supplier's resolution) already has with the same
 * text keeps its copy and where it came from; a master term picked on the PO is MANUAL_PICK, and
 * text typed or edited on the PO is MANUAL_TEXT.
 */
export async function normalizePoTerms(
  q: Queryable,
  input: readonly PoTermInput[],
  ctx: { resolved: readonly PoTermRow[]; current: readonly PoTermRow[] },
): Promise<PoTermRow[]> {
  const types = await loadTypes(q);
  const ids = [...new Set(input.map((r) => r.termId).filter((v): v is number => v != null))];
  const masters = new Map(
    (ids.length > 0 ? await txQuery<MasterRow>(q, `SELECT ${MASTER_COLUMNS} FROM terms_conditions c WHERE c.id = ANY($1)`, [ids]) : [])
      .map((m) => [Number(m.id), m]),
  );
  const carried = (termId: number | null, typeId: number) => ctx.current.some((c) => c.termId === termId && c.termsTypeId === typeId);
  const seen = new Set<number>();

  const rows = input.map((r, i): PoTermRow => {
    const text = r.text.trim();
    const field = `terms.${i}`;
    if (r.termId != null) {
      if (seen.has(r.termId)) {
        throw ValidationError(`Term ${masters.get(r.termId)?.code ?? r.termId} is listed twice.`, [{ field: `${field}.termId`, message: 'Listed twice.' }]);
      }
      seen.add(r.termId);
      // The PO's own copy sent back unchanged is that copy, whatever the master says now (a master
      // edit never changes a PO, even a term since moved to another type or deactivated).
      const own = ctx.current.find((c) => c.termId === r.termId && c.termsTypeId === r.termsTypeId && c.text === text);
      if (own) return { ...own };
      const m = masters.get(r.termId);
      if (!m) throw ValidationError(`Term ${i + 1} is not in the Terms & Conditions master.`, [{ field: `${field}.termId`, message: 'Not found.' }]);
      const t = types.get(Number(m.terms_type_id))!;
      if (r.termsTypeId !== t.id) {
        throw ValidationError(`Term ${m.code} belongs to ${t.name}.`, [{ field: `${field}.termsTypeId`, message: `Must be ${t.name}.` }]);
      }
      if (!(m.is_active && t.is_active) && !carried(r.termId, t.id)) {
        throw BusinessRuleError(`Term ${m.code} is inactive in the Terms & Conditions master and cannot be added to a purchase order.`);
      }
      const kept = ctx.resolved.find((c) => c.termId === r.termId && c.text === text);
      if (kept) return { ...kept };
      const edited = text !== m.description;
      return { ...fromMaster(t, m, edited ? 'MANUAL_TEXT' : 'MANUAL_PICK'), text, isIncomplete: edited ? false : Boolean(m.is_incomplete) };
    }
    const t = types.get(r.termsTypeId);
    if (!t) throw ValidationError(`Term ${i + 1} names a terms type that does not exist.`, [{ field: `${field}.termsTypeId`, message: 'Not found.' }]);
    if (!t.is_active && !carried(null, t.id)) {
      throw BusinessRuleError(`${t.name} is inactive in the Terms & Conditions master and cannot be added to a purchase order.`);
    }
    const kept = ctx.current.find((c) => c.termId === null && c.termsTypeId === t.id && c.text === text);
    return kept ? { ...kept } : typedRow(t, text, 'MANUAL_TEXT');
  });

  const perType = new Map<number, number>();
  for (const r of rows) perType.set(r.termsTypeId, (perType.get(r.termsTypeId) ?? 0) + 1);
  for (const [typeId, n] of perType) {
    const t = types.get(typeId)!;
    if (n > 1 && !t.allow_multiple) throw BusinessRuleError(`${t.name} takes one term per purchase order; ${n} were given.`);
  }
  return inPrintOrder(rows);
}

/**
 * `rows` with their Payment Terms replaced by `text` (the PO API's older paymentTerms field, and
 * the payment_terms of a draft saved before migration 078): none when blank, the master term with
 * that text when there is one, else the text itself. Unchanged when it already says that.
 */
export async function withPaymentTermsText(q: Queryable, rows: readonly PoTermRow[], text: string, resolved: readonly PoTermRow[]): Promise<PoTermRow[]> {
  if (sameText(paymentTermsText(rows), text)) return [...rows];
  const others = rows.filter((r) => r.typeCode !== PAYMENT_TYPE_CODE);
  if (!text.trim()) return others;
  const type = await paymentType(q);
  const match = await paymentTermWithText(q, text);
  const row = match
    ? resolved.find((r) => r.termId === Number(match.id)) ?? fromMaster(type, match, 'MANUAL_PICK')
    : typedRow(type, text.trim(), 'MANUAL_TEXT');
  return inPrintOrder([...others, row]);
}

/* ── Reading a PO's terms ────────────────────────────────────────────────────────────────────── */

interface StoredRow {
  terms_type_id: number; type_code: string; type_name: string; type_sort_order: number;
  term_id: number | null; term_code: string; term_version: number | null; term_text: string;
  source: PoTermSource; is_incomplete: boolean;
}

const fromStored = (r: StoredRow): PoTermRow => ({
  termsTypeId: Number(r.terms_type_id), typeCode: r.type_code, typeName: r.type_name, typeSortOrder: Number(r.type_sort_order),
  termId: r.term_id == null ? null : Number(r.term_id), termCode: r.term_code,
  termVersion: r.term_version == null ? null : Number(r.term_version), text: r.term_text, source: r.source,
  isIncomplete: Boolean(r.is_incomplete),
});

export async function loadPoTermRows(q: Queryable, poId: number, revision: number): Promise<PoTermRow[]> {
  const rows = await txQuery<StoredRow>(
    q,
    `SELECT terms_type_id, type_code, type_name, type_sort_order, term_id, term_code, term_version, term_text, source, is_incomplete
       FROM purchase_order_terms WHERE po_id = $1 AND revision = $2 ORDER BY line_order`,
    [poId, revision],
  );
  return rows.map(fromStored);
}

/** The latest frozen revision of an issued PO; null when it was never frozen (issued before 078). */
async function latestFrozenRevision(q: Queryable, poId: number): Promise<number | null> {
  const row = await txQueryOne<{ r: number | null }>(q, 'SELECT MAX(revision) AS r FROM purchase_order_terms_revisions WHERE po_id = $1', [poId]);
  return row?.r == null ? null : Number(row.r);
}

/**
 * The revision an order that is no longer a draft carries: its latest frozen one; else its kept
 * copy (revision 0: a draft cancelled before it was issued); null when it never had a copy.
 */
async function currentRevision(q: Queryable, h: Pick<PoTermsHeader, 'id' | 'terms_revision'>): Promise<number | null> {
  return (await latestFrozenRevision(q, h.id)) ?? (h.terms_revision == null ? null : 0);
}

/** An order issued before migration 078 kept only its payment_terms text: that, as a Payment Terms row. */
async function legacyRows(q: Queryable, paymentTerms: string): Promise<PoTermRow[]> {
  return paymentTerms.trim() ? [typedRow(await paymentType(q), paymentTerms.trim(), 'LEGACY')] : [];
}

/**
 * The print contract (decisions.md, PO print package): the PO's terms of its latest revision, in
 * print order, as kept on the PO; [] when it has none (an order issued before migration 078 prints
 * its payment_terms text instead).
 */
export async function loadPoTermsForPrint(q: Queryable, poId: number): Promise<{ typeName: string; typeOrder: number; code: string; text: string }[]> {
  const rows = await txQuery<{ type_name: string; type_sort_order: number; term_code: string; term_text: string }>(
    q,
    `SELECT type_name, type_sort_order, term_code, term_text FROM purchase_order_terms
      WHERE po_id = $1
        AND revision = (SELECT COALESCE(MAX(revision), 0) FROM purchase_order_terms_revisions WHERE po_id = $1)
      ORDER BY line_order`,
    [poId],
  );
  return rows.map((r) => ({ typeName: r.type_name, typeOrder: Number(r.type_sort_order), code: r.term_code, text: r.term_text }));
}

interface PoTermsHeader {
  id: number; po_no: string; status: PoStatus; supplier_id: number; payment_terms: string; terms_revision: number | null;
}

async function loadHeader(q: Queryable, poId: number, forUpdate = false): Promise<PoTermsHeader> {
  const h = await txQueryOne<PoTermsHeader>(
    q,
    `SELECT id, po_no, status, supplier_id, payment_terms, terms_revision FROM purchase_order_headers WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [poId],
  );
  if (!h) throw NotFoundError('Purchase order');
  return { ...h, id: Number(h.id), supplier_id: Number(h.supplier_id), terms_revision: h.terms_revision == null ? null : Number(h.terms_revision) };
}

/** What a draft saved before migration 078 would be issued with: its supplier's resolution, with its payment_terms text when it has one. */
async function plannedLegacyDraftRows(q: Queryable, h: Pick<PoTermsHeader, 'payment_terms'>, supplierId: number): Promise<PoTermRow[]> {
  const resolved = await resolvePoTerms(q, supplierId);
  return h.payment_terms?.trim() ? withPaymentTermsText(q, resolved, h.payment_terms, resolved) : resolved;
}

export interface PoTermsViewRow extends PoTermRow {
  /** The master term's text and version now: shows when the PO's copy differs from the master. */
  masterText: string | null;
  masterVersion: number | null;
  masterActive: boolean | null;
}

export interface PoTermsView {
  status: PoStatus;
  /** Latest revision: 0 for a draft or as issued, n after n amendments; null for an order issued before 078. */
  revision: number | null;
  /** Issued and frozen: changed only by an amendment. */
  frozen: boolean;
  /** Issued before migration 078: no copy was kept; its payment_terms text is what it carries. */
  legacy: boolean;
  legacyPaymentTerms: string;
  lastAmendment: { revision: number; reason: string; at: string; byName: string | null } | null;
  rows: PoTermsViewRow[];
}

async function withMaster(q: Queryable, rows: PoTermRow[]): Promise<PoTermsViewRow[]> {
  const ids = [...new Set(rows.map((r) => r.termId).filter((v): v is number => v != null))];
  const masters = new Map(
    (ids.length > 0 ? await txQuery<MasterRow>(q, `SELECT ${MASTER_COLUMNS} FROM terms_conditions c WHERE c.id = ANY($1)`, [ids]) : [])
      .map((m) => [Number(m.id), m]),
  );
  return rows.map((r) => {
    const m = r.termId != null ? masters.get(r.termId) : undefined;
    return { ...r, masterText: m?.description ?? null, masterVersion: m ? Number(m.version) : null, masterActive: m ? Boolean(m.is_active) : null };
  });
}

/** GET /purchase-orders/:id/terms: the terms the PO carries now (a draft saved before 078: what it would be issued with). */
export async function loadPoTermsView(q: Queryable, poId: number): Promise<PoTermsView> {
  const h = await loadHeader(q, poId);
  const base = { status: h.status, legacyPaymentTerms: h.payment_terms ?? '' };
  if (h.status === 'DRAFT') {
    const rows = h.terms_revision == null ? await plannedLegacyDraftRows(q, h, h.supplier_id) : await loadPoTermRows(q, poId, 0);
    return { ...base, revision: 0, frozen: false, legacy: false, lastAmendment: null, rows: await withMaster(q, rows) };
  }
  const revision = await currentRevision(q, h);
  if (revision == null) {
    return { ...base, revision: null, frozen: true, legacy: true, lastAmendment: null, rows: await withMaster(q, await legacyRows(q, h.payment_terms ?? '')) };
  }
  const last = await txQueryOne<{ revision: number; reason: string; created_at: string; created_by_name: string | null }>(
    q,
    `SELECT revision, reason, created_at, created_by_name FROM purchase_order_terms_revisions
      WHERE po_id = $1 AND kind = 'AMENDMENT' ORDER BY revision DESC LIMIT 1`,
    [poId],
  );
  return {
    ...base, revision, frozen: true, legacy: false,
    lastAmendment: last ? { revision: Number(last.revision), reason: last.reason, at: last.created_at, byName: last.created_by_name } : null,
    rows: await withMaster(q, await loadPoTermRows(q, poId, revision)),
  };
}

/** GET /purchase-orders/:id/terms/revisions: every kept revision with its rows, newest first. */
export async function loadPoTermRevisions(q: Queryable, poId: number): Promise<{
  revision: number; kind: string; reason: string; createdAt: string; createdByName: string | null; rows: PoTermRow[];
}[]> {
  await loadHeader(q, poId);
  const revisions = await txQuery<{ revision: number; kind: string; reason: string; created_at: string; created_by_name: string | null }>(
    q, 'SELECT revision, kind, reason, created_at, created_by_name FROM purchase_order_terms_revisions WHERE po_id = $1 ORDER BY revision DESC', [poId],
  );
  const out = [];
  for (const r of revisions) {
    out.push({
      revision: Number(r.revision), kind: r.kind, reason: r.reason, createdAt: r.created_at, createdByName: r.created_by_name,
      rows: await loadPoTermRows(q, poId, Number(r.revision)),
    });
  }
  return out;
}

/* ── Writing ─────────────────────────────────────────────────────────────────────────────────── */

async function insertRows(tx: Queryable, poId: number, revision: number, rows: readonly PoTermRow[], actor: TermsActor): Promise<void> {
  for (const [i, r] of rows.entries()) {
    await tx.query(
      `INSERT INTO purchase_order_terms
         (po_id, revision, line_order, terms_type_id, type_code, type_name, type_sort_order,
          term_id, term_code, term_version, term_text, source, is_incomplete, created_by_id, created_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [poId, revision, i + 1, r.termsTypeId, r.typeCode, r.typeName, r.typeSortOrder,
        r.termId, r.termCode, r.termVersion, r.text, r.source, r.isIncomplete, actor.userId, actor.name],
    );
  }
}

/**
 * Issuing freezes the PO's copy as revision 0 (any of the three issue paths). A type marked
 * required in the master must be present.
 */
async function freeze(tx: Queryable, poId: number, rows: readonly PoTermRow[], actor: TermsActor): Promise<void> {
  const present = new Set(rows.map((r) => r.termsTypeId));
  const missing = [...(await loadTypes(tx)).values()].filter((t) => t.is_active && t.is_required && !present.has(t.id)).sort(byTypeOrder);
  if (missing.length > 0) {
    throw BusinessRuleError(
      `This purchase order cannot be issued without ${missing.map((t) => t.name).join(', ')} in its Terms & Conditions. Add them and issue it again.`,
      { missingTypes: missing.map((t) => t.name) },
    );
  }
  await tx.query(
    // ON CONFLICT: an order unapproved back to draft (POST /purchase-orders/:id/unapprove, owner
    // 2026-12-04) and issued again keeps the record of its first issue (that row is never changed).
    `INSERT INTO purchase_order_terms_revisions (po_id, revision, kind, created_by_id, created_by_name) VALUES ($1, 0, 'ISSUED', $2, $3)
     ON CONFLICT (po_id, revision) DO NOTHING`,
    [poId, actor.userId, actor.name],
  );
}

/** May the user save these terms? Without po_terms.edit only what the PO already has, or what the supplier and the defaults give. */
function assertMayKeep(rows: readonly PoTermRow[], allowed: readonly (readonly PoTermRow[] | null)[], mayEdit: boolean): void {
  if (mayEdit || allowed.some((a) => a !== null && sameTerms(rows, a))) return;
  throw AuthorizationError(
    'Changing the Terms & Conditions of a purchase order needs the po_terms.edit right. Save it with the terms filled in from the supplier and the defaults, or ask a person who may change them.',
  );
}

export interface NewPoTermsArgs {
  supplierId: number;
  terms?: readonly PoTermInput[];
  /** The older free-text field: replaces the Payment Terms rows. */
  paymentTerms?: string;
  mayEdit: boolean;
}

/** The terms of a PO being created (before its header is written: its payment_terms comes from them). */
export async function planNewPoTerms(q: Queryable, args: NewPoTermsArgs): Promise<PoTermRow[]> {
  const resolved = await resolvePoTerms(q, args.supplierId);
  let rows = args.terms !== undefined
    ? await normalizePoTerms(q, args.terms, { resolved, current: [] })
    : resolved;
  if (args.terms === undefined && args.paymentTerms !== undefined) rows = await withPaymentTermsText(q, rows, args.paymentTerms, resolved);
  assertMayKeep(rows, [resolved], args.mayEdit);
  return rows;
}

/**
 * Writes a new PO's terms (revision 0), and freezes them when it is issued at once. The header is
 * inserted with terms_revision 0 and payment_terms = paymentTermsText(rows) by the caller.
 */
export async function saveNewPoTerms(tx: Queryable, poId: number, rows: readonly PoTermRow[], issue: boolean, actor: TermsActor): Promise<void> {
  await insertRows(tx, poId, 0, rows, actor);
  if (issue) await freeze(tx, poId, rows, actor);
}

export interface EditPoTermsArgs {
  supplierId: number;
  terms?: readonly PoTermInput[];
  paymentTerms?: string;
  issuing: boolean;
  mayEdit: boolean;
  actor: TermsActor;
}

/** What an edit or an issue leaves on the header (written by the route's own UPDATE). */
export interface PoTermsOutcome {
  paymentTerms: string;
  termsRevision: number | null;
  rows: PoTermRow[];
  /** The terms before this save, and whether they changed (for the audit row). */
  previous: PoTermRow[];
  changed: boolean;
}

/**
 * PUT /purchase-orders/:id, before the header is updated (the guard lets a draft's copy be replaced
 * only while it is a draft). A draft: the sent terms; else, when its supplier changes, the new
 * supplier's resolution; else its copy as it is. An issued order: its terms cannot change here
 * (409, use Amend terms: owner, issued POs only via po_terms.adjust with a reason); the same terms
 * sent again are fine. Returns the payment_terms and terms_revision the header is to carry.
 */
export async function applyPoTermsOnEdit(tx: Queryable, poId: number, args: EditPoTermsArgs): Promise<PoTermsOutcome> {
  const h = await loadHeader(tx, poId);
  if (h.status !== 'DRAFT') {
    const revision = await currentRevision(tx, h);
    const current = revision == null ? await legacyRows(tx, h.payment_terms ?? '') : await loadPoTermRows(tx, poId, revision);
    if (args.terms !== undefined && !sameTerms(await normalizePoTerms(tx, args.terms, { resolved: [], current }), current)) {
      throw ConflictError(AMEND_TERMS_MESSAGE, { rule: 'PO_TERMS_AMEND_ONLY' });
    }
    if (args.paymentTerms !== undefined && !sameText(args.paymentTerms, h.payment_terms ?? '')) {
      throw ConflictError(AMEND_TERMS_MESSAGE, { rule: 'PO_TERMS_AMEND_ONLY' });
    }
    return { paymentTerms: h.payment_terms ?? '', termsRevision: h.terms_revision, rows: current, previous: current, changed: false };
  }

  const current = h.terms_revision == null ? null : await loadPoTermRows(tx, poId, 0);
  const resolved = await resolvePoTerms(tx, args.supplierId);
  const auto = current ?? await plannedLegacyDraftRows(tx, h, args.supplierId);
  let rows: PoTermRow[];
  if (args.terms !== undefined) rows = await normalizePoTerms(tx, args.terms, { resolved, current: current ?? [] });
  else if (args.supplierId !== h.supplier_id) rows = resolved;
  else rows = auto;
  if (args.terms === undefined && args.paymentTerms !== undefined) rows = await withPaymentTermsText(tx, rows, args.paymentTerms, resolved);
  assertMayKeep(rows, [current, auto, resolved], args.mayEdit);

  const changed = current === null || !sameTerms(rows, current);
  if (changed) {
    await tx.query('DELETE FROM purchase_order_terms WHERE po_id = $1 AND revision = 0', [poId]);
    await insertRows(tx, poId, 0, rows, args.actor);
  }
  if (args.issuing) await freeze(tx, poId, rows, args.actor);
  return { paymentTerms: paymentTermsText(rows), termsRevision: 0, rows, previous: current ?? [], changed };
}

/**
 * POST /purchase-orders/:id/issue: freezes the draft's copy (a draft saved before 078 gets its
 * planned terms first). Returns what the header is to carry.
 */
export async function freezePoTermsOnIssue(tx: Queryable, poId: number, actor: TermsActor): Promise<PoTermsOutcome> {
  const h = await loadHeader(tx, poId);
  const kept = h.terms_revision == null ? null : await loadPoTermRows(tx, poId, 0);
  const rows = kept ?? await plannedLegacyDraftRows(tx, h, h.supplier_id);
  if (kept === null) await insertRows(tx, poId, 0, rows, actor);
  await freeze(tx, poId, rows, actor);
  return { paymentTerms: paymentTermsText(rows), termsRevision: 0, rows, previous: kept ?? [], changed: kept === null };
}

/**
 * POST /purchase-orders/:id/terms/amend: an issued, open order's terms as revision n+1, with the
 * reason (owner: issued POs only via po_terms.adjust with a mandatory reason). An order issued
 * before 078 first gets revision 0 from its payment_terms text (LEGACY), so what it was issued
 * with stays on record.
 */
export async function amendPoTerms(
  tx: Queryable, poId: number, args: { terms: readonly PoTermInput[]; reason: string; actor: TermsActor },
): Promise<{ poNo: string; revision: number; before: PoTermRow[]; after: PoTermRow[] }> {
  const h = await loadHeader(tx, poId, true);
  if (h.status !== 'OPEN' && h.status !== 'PARTIALLY_RECEIVED') {
    throw BusinessRuleError(
      `Only an issued purchase order that is still open has its terms amended. Purchase order ${h.po_no} is ${statusLabel(h.status).toLowerCase()}.`,
      { status: h.status },
    );
  }
  let latest = await latestFrozenRevision(tx, poId);
  if (latest == null) {
    // Never frozen: issued before 078 (its payment_terms text is what it carries), or a kept copy
    // that was not marked frozen. Either way that baseline is recorded as revision 0 first.
    if (h.terms_revision == null) await insertRows(tx, poId, 0, await legacyRows(tx, h.payment_terms ?? ''), args.actor);
    await tx.query(
      `INSERT INTO purchase_order_terms_revisions (po_id, revision, kind, reason, created_by_id, created_by_name)
       VALUES ($1, 0, 'LEGACY', $2, $3, $4)`,
      [poId, h.terms_revision == null
        ? 'Terms as issued before the Terms & Conditions master (its payment terms text)'
        : 'Terms as kept on the order when it was issued', args.actor.userId, args.actor.name],
    );
    latest = 0;
  }
  const before = await loadPoTermRows(tx, poId, latest);
  const after = await normalizePoTerms(tx, args.terms, { resolved: [], current: before });
  if (sameTerms(after, before)) {
    throw ConflictError(`These are the terms purchase order ${h.po_no} already has; nothing was amended.`);
  }
  const revision = latest + 1;
  await insertRows(tx, poId, revision, after, args.actor);
  await tx.query(
    `INSERT INTO purchase_order_terms_revisions (po_id, revision, kind, reason, created_by_id, created_by_name)
     VALUES ($1, $2, 'AMENDMENT', $3, $4, $5)`,
    [poId, revision, args.reason, args.actor.userId, args.actor.name],
  );
  // The order's Document History records this edit (terms_revision, payment_terms) with the reason.
  await setHistoryReason(tx, args.reason);
  await tx.query(
    'UPDATE purchase_order_headers SET terms_revision = $2, payment_terms = $3, updated_at = now(), updated_by = $4 WHERE id = $1',
    [poId, revision, paymentTermsText(after), args.actor.userId],
  );
  return { poNo: h.po_no, revision, before, after };
}
