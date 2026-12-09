/**
 * Supporting Masters > Terms & Conditions (migration 078, owner directive 2026-12-01).
 *
 * The company's terms, grouped by the type they print under, in the PO's print order. The 97 terms
 * of the owner's list were seeded as given: texts cut off in the source carry an "Incomplete text"
 * badge and stay usable (an admin completes them here); "DT!" and PT55 are flagged for review.
 * Viewing needs terms.view; maintaining needs terms.manage or system.admin. A term is deactivated,
 * never deleted, and every change is kept in its history. Purchase orders keep their own copy of
 * their terms, so nothing here changes an existing order.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { History, Pencil, Plus, Ban } from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { DataTable, type Column } from '../../components/DataTable';
import {
  Badge, Button, Checkbox, ConfirmDialog, Drawer, Field, Input, LoadingBlock, ErrorState, Modal, Select, Tabs, Textarea,
} from '../../components/ui';
import { HelpStrip } from '../../components/simple';
import { IncompleteBadge } from '../../components/terms/PoTermsEditor';
import { formatDateTime, text } from '../../lib/format';

interface TermRow {
  id: number; code: string; terms_type_id: number; type_name: string; type_sort_order: number;
  description: string; is_default: boolean; sort_order: number; is_active: boolean;
  is_incomplete: boolean; needs_review: boolean; review_note: string; version: number;
  updated_at: string; updated_by_name: string | null; supplier_count: number; po_count: number;
}
interface TypeRow {
  id: number; code: string; name: string; sort_order: number; allow_multiple: boolean; is_required: boolean;
  is_active: boolean; is_system: boolean; term_count: number; active_count: number;
}
interface Summary { total: number; active: number; defaults: number; incomplete: number; needs_review: number }
interface HistoryRow {
  id: number; action: string; message: string | null; created_at: string; actor_name: string; source: string;
  before_data: Record<string, unknown> | null; after_data: Record<string, unknown> | null;
}
interface TermDraft {
  id?: number; code: string; termsTypeId: number | null; description: string; isDefault: boolean; sortOrder: string;
  isActive: boolean; isIncomplete: boolean; needsReview: boolean; reviewNote: string; usedOnPos?: number;
}

const TEXT_MAX = 2000;
const FLAGS = [
  { value: 'attention', label: 'Needs attention (incomplete or review)' },
  { value: 'incomplete', label: 'Incomplete text' },
  { value: 'review', label: 'Flagged for review' },
];

const draftOf = (r: TermRow): TermDraft => ({
  id: r.id, code: r.code, termsTypeId: Number(r.terms_type_id), description: r.description, isDefault: r.is_default,
  sortOrder: String(r.sort_order), isActive: r.is_active, isIncomplete: r.is_incomplete, needsReview: r.needs_review,
  reviewNote: r.review_note, usedOnPos: Number(r.po_count),
});
const EMPTY: TermDraft = {
  code: '', termsTypeId: null, description: '', isDefault: false, sortOrder: '', isActive: true,
  isIncomplete: false, needsReview: false, reviewNote: '',
};

export default function TermsMaster() {
  const { canAny } = useAuth();
  const mayManage = canAny('terms.manage', 'system.admin');
  const [tab, setTab] = useState<'terms' | 'types'>('terms');
  return (
    <>
      <Tabs
        ariaLabel="Terms and Conditions"
        active={tab}
        onChange={(k) => setTab(k as 'terms' | 'types')}
        tabs={[{ key: 'terms', label: 'Terms' }, { key: 'types', label: 'Types and print order' }]}
      />
      <div style={{ marginTop: 'var(--sp-3)' }}>
        {tab === 'terms' ? <TermsList mayManage={mayManage} /> : <TypesList mayManage={mayManage} />}
      </div>
    </>
  );
}

function TermsList({ mayManage }: { mayManage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [typeId, setTypeId] = useState('');
  const [flag, setFlag] = useState('');
  const [active, setActive] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [editing, setEditing] = useState<TermDraft | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [historyOf, setHistoryOf] = useState<TermRow | null>(null);
  const [deactivating, setDeactivating] = useState<TermRow | null>(null);

  const types = useQuery({ queryKey: ['terms', 'types'], queryFn: () => api.get<TypeRow[]>('/terms/types') });
  const query = qs({ typeId: typeId || undefined, flag: flag || undefined, isActive: active || undefined, search: search || undefined, page, pageSize });
  const list = useQuery({
    queryKey: ['terms', 'list', query],
    queryFn: () => api.getWithMeta<TermRow[], PageMeta & { summary?: Summary }>(`/terms${query}`),
  });
  const summary = list.data?.meta.summary;

  const save = useMutation({
    mutationFn: (d: TermDraft) => {
      const body = {
        code: d.code.trim(), termsTypeId: d.termsTypeId, description: d.description.trim(), isDefault: d.isDefault,
        sortOrder: d.sortOrder.trim() === '' ? undefined : Number(d.sortOrder), isActive: d.isActive,
        isIncomplete: d.isIncomplete, needsReview: d.needsReview, reviewNote: d.reviewNote.trim(),
      };
      return d.id ? api.put<TermRow>(`/terms/${d.id}`, body) : api.post<TermRow>('/terms', body);
    },
    onSuccess: (_, d) => {
      toast.success(d.id ? 'Term saved' : 'Term created', d.code);
      setEditing(null); setErrors({});
      void qc.invalidateQueries({ queryKey: ['terms'] });
    },
    onError: (err) => { if (err instanceof ApiError) setErrors(err.fieldErrors); toast.fromError(err); },
  });

  const deactivate = useMutation({
    mutationFn: (r: TermRow) => api.del<{ deactivated: boolean; message: string }>(`/terms/${r.id}`),
    onSuccess: (res) => {
      toast.success('Term deactivated', res.message);
      setDeactivating(null);
      void qc.invalidateQueries({ queryKey: ['terms'] });
    },
    onError: (err) => { toast.fromError(err); setDeactivating(null); },
  });

  const columns: Column<TermRow>[] = [
    { key: 'code', header: 'Code', sortKey: 'code', width: '110px', render: (r) => <span className="cell-code">{r.code}</span> },
    { key: 'type', header: 'Type', sortKey: 'type', width: '190px', render: (r) => r.type_name },
    {
      key: 'text', header: 'Text', render: (r) => (
        <div className="cell-wrap" style={{ minWidth: 260, whiteSpace: 'normal' }}>
          {r.description}
          {(r.is_incomplete || r.needs_review) && r.review_note && (
            <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{r.review_note}</div>
          )}
        </div>
      ),
    },
    {
      key: 'flags', header: 'Status', width: '210px', render: (r) => (
        <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          <Badge tone={r.is_active ? 'success' : 'neutral'}>{r.is_active ? 'Active' : 'Inactive'}</Badge>
          {r.is_default && <Badge tone="info">Default</Badge>}
          {r.is_incomplete && <IncompleteBadge />}
          {r.needs_review && <Badge tone="attention" title={r.review_note || undefined}>Needs review</Badge>}
        </div>
      ),
    },
    { key: 'version', header: 'Version', align: 'right', width: '80px', optional: true, render: (r) => <span className="num">{r.version}</span> },
    {
      key: 'used', header: 'Used on', width: '150px', render: (r) => (
        <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
          {Number(r.supplier_count)} supplier(s) · {Number(r.po_count)} PO(s)
        </span>
      ),
    },
    { key: 'updated', header: 'Updated', sortKey: 'updatedAt', optional: true, render: (r) => `${formatDateTime(r.updated_at)}${r.updated_by_name ? ` · ${r.updated_by_name}` : ''}` },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '110px', render: (r) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
          <Button variant="ghost" size="sm" icon={<History size={13} />} title="Change history" aria-label="Change history" onClick={() => setHistoryOf(r)} />
          {mayManage && <Button variant="ghost" size="sm" icon={<Pencil size={13} />} title="Edit" aria-label="Edit" onClick={() => { setEditing(draftOf(r)); setErrors({}); }} />}
          {mayManage && r.is_active && (
            <Button variant="ghost" size="sm" icon={<Ban size={13} />} title="Deactivate" aria-label="Deactivate" onClick={() => setDeactivating(r)} />
          )}
        </div>
      ),
    },
  ];

  const typeOptions = (types.data ?? []).map((t) => ({ value: t.id, label: `${t.name}${t.is_active ? '' : ' (inactive)'}` }));

  return (
    <>
      {summary && (
        <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
          <Badge tone="success">{summary.active} active of {summary.total}</Badge>
          <Badge tone="info">{summary.defaults} default</Badge>
          {summary.incomplete > 0 && (
            <button type="button" className="chip" onClick={() => { setFlag('incomplete'); setPage(1); }} title="Show the terms whose text is incomplete">
              {summary.incomplete} with incomplete text
            </button>
          )}
          {summary.needs_review > 0 && (
            <button type="button" className="chip" onClick={() => { setFlag('review'); setPage(1); }} title="Show the terms flagged for review">
              {summary.needs_review} flagged for review
            </button>
          )}
        </div>
      )}
      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="terms-master"
        search={search}
        onSearchChange={(v) => { setSearch(v); setPage(1); }}
        searchPlaceholder="Search code, text or type…"
        meta={list.data?.meta}
        onPageChange={setPage}
        onPageSizeChange={(n) => { setPageSize(n); setPage(1); }}
        onRowClick={mayManage ? (r) => { setEditing(draftOf(r)); setErrors({}); } : (r) => setHistoryOf(r)}
        toolbar={(
          <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
            <Select aria-label="Type" value={typeId} placeholder="All types" options={typeOptions}
                    onChange={(e) => { setTypeId(e.target.value); setPage(1); }} />
            <Select aria-label="Flag" value={flag} placeholder="Any flag" options={FLAGS}
                    onChange={(e) => { setFlag(e.target.value); setPage(1); }} />
            <Select aria-label="Active" value={active} placeholder="Active and inactive"
                    options={[{ value: 'true', label: 'Active only' }, { value: 'false', label: 'Inactive only' }]}
                    onChange={(e) => { setActive(e.target.value); setPage(1); }} />
            {mayManage && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => { setEditing({ ...EMPTY, termsTypeId: typeId ? Number(typeId) : null }); setErrors({}); }}>
                New term
              </Button>
            )}
          </div>
        )}
        emptyTitle="No terms match"
        emptyMessage="Change the filters, or add a term."
        compact
      />

      <Modal
        open={editing !== null}
        onClose={() => { setEditing(null); setErrors({}); }}
        busy={save.isPending}
        size="lg"
        title={editing?.id ? `Edit term ${editing.code}` : 'New term'}
        subtitle="Purchase orders keep their own copy of their terms: a change here applies to new orders only."
        footer={(
          <>
            <Button variant="ghost" disabled={save.isPending} onClick={() => { setEditing(null); setErrors({}); }}>Cancel</Button>
            <Button variant="primary" loading={save.isPending} onClick={() => editing && save.mutate(editing)}>{editing?.id ? 'Save changes' : 'Create'}</Button>
          </>
        )}
      >
        {editing && (
          <div className="form-grid">
            <Field label="Code" required error={errors.code}
                   hint={editing.usedOnPos ? `On ${editing.usedOnPos} purchase order(s): the code no longer changes` : 'As printed on the PO, e.g. PT57'}>
              <Input value={editing.code} disabled={Boolean(editing.usedOnPos)} style={{ fontFamily: 'var(--font-mono)' }}
                     onChange={(e) => setEditing({ ...editing, code: e.target.value.replace(/\s/g, '') })} maxLength={30} autoFocus />
            </Field>
            <Field label="Type" required error={errors.termsTypeId} hint="The heading it prints under">
              <Select value={editing.termsTypeId ?? ''} placeholder="Choose the type" options={typeOptions}
                      onChange={(e) => setEditing({ ...editing, termsTypeId: e.target.value ? Number(e.target.value) : null })} />
            </Field>
            <Field label="Text" required span="full" error={errors.description}
                   hint={`${editing.description.trim().length} / ${TEXT_MAX} characters · printed exactly as written`}>
              <Textarea value={editing.description} rows={4} maxLength={TEXT_MAX}
                        onChange={(e) => setEditing({ ...editing, description: e.target.value })} />
            </Field>
            <Field label="Order within its type" error={errors.sortOrder} hint="Lower first; empty puts a new term last">
              <Input numeric type="number" min="0" value={editing.sortOrder} onChange={(e) => setEditing({ ...editing, sortOrder: e.target.value })} />
            </Field>
            <div className="stack" style={{ gap: 6, justifyContent: 'flex-end' }}>
              <Checkbox label="Active (offered and filled in on new POs)" checked={editing.isActive}
                        onChange={(v) => setEditing({ ...editing, isActive: v, isDefault: v ? editing.isDefault : false })} />
              <Checkbox label="Default: on every new PO whose supplier has no term of this type" checked={editing.isDefault} disabled={!editing.isActive}
                        onChange={(v) => setEditing({ ...editing, isDefault: v })} />
            </div>
            <div className="field-span-full stack" style={{ gap: 6 }}>
              <Checkbox label="Text incomplete (cut off in the source list) — untick once the full text is entered" checked={editing.isIncomplete}
                        onChange={(v) => setEditing({ ...editing, isIncomplete: v })} />
              <Checkbox label="Flagged for review" checked={editing.needsReview} onChange={(v) => setEditing({ ...editing, needsReview: v })} />
            </div>
            {(editing.isIncomplete || editing.needsReview || editing.reviewNote) && (
              <Field label="Review note" span="full" error={errors.reviewNote}>
                <Input value={editing.reviewNote} maxLength={500} onChange={(e) => setEditing({ ...editing, reviewNote: e.target.value })} />
              </Field>
            )}
            {editing.isIncomplete && (
              <div className="field-span-full">
                <HelpStrip tone="warning">
                  Until it is completed, a PO that carries this term prints the text as it is. It can still be used.
                </HelpStrip>
              </div>
            )}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deactivating !== null}
        onClose={() => setDeactivating(null)}
        onConfirm={() => deactivating && deactivate.mutate(deactivating)}
        title={`Deactivate ${deactivating?.code ?? 'term'}?`}
        confirmLabel="Deactivate"
        loading={deactivate.isPending}
        message={(
          <>
            <strong>{deactivating?.code}</strong> will no longer be offered or filled in on new purchase orders
            {deactivating?.is_default ? ', and stops being a default' : ''}. It is never deleted: purchase orders that carry it
            keep their copy, and it can be made active again.
          </>
        )}
      />

      <TermHistory term={historyOf} onClose={() => setHistoryOf(null)} />
    </>
  );
}

/** Who changed what and when, from the audit trail (the seed's own row included). */
function TermHistory({ term, onClose }: { term: TermRow | null; onClose: () => void }) {
  const history = useQuery({
    queryKey: ['terms', 'history', term?.id],
    queryFn: () => api.get<HistoryRow[]>(`/terms/${term!.id}/history`),
    enabled: term !== null,
  });
  const LABELS: Record<string, string> = {
    code: 'Code', type: 'Type', description: 'Text', isDefault: 'Default', sortOrder: 'Order', isActive: 'Active',
    isIncomplete: 'Incomplete text', needsReview: 'Needs review', reviewNote: 'Review note', version: 'Version',
  };
  const show = (v: unknown) => (typeof v === 'boolean' ? (v ? 'Yes' : 'No') : text(v));
  return (
    <Drawer open={term !== null} onClose={onClose} title={`History of ${term?.code ?? ''}`} subtitle={term?.type_name}>
      {history.isLoading ? <LoadingBlock height={120} />
        : history.error ? <ErrorState error={history.error} onRetry={() => void history.refetch()} />
          : (
            <div className="stack" style={{ gap: 'var(--sp-4)' }}>
              {(history.data ?? []).map((h) => {
                const before = h.before_data ?? {};
                const after = h.after_data ?? {};
                const changed = Object.keys(LABELS).filter((k) => h.action !== 'CREATE' && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
                return (
                  <div key={h.id} style={{ borderBottom: '1px solid var(--border-subtle)', paddingBottom: 'var(--sp-3)' }}>
                    <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
                      <Badge tone={h.action === 'CREATE' ? 'success' : 'info'}>{h.action === 'CREATE' ? 'Created' : h.message || 'Changed'}</Badge>
                      <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>{formatDateTime(h.created_at)} · {h.actor_name}</span>
                    </div>
                    {h.action === 'CREATE' ? (
                      <div style={{ fontSize: 'var(--text-sm)', marginTop: 'var(--sp-2)' }}>{text(after.description)}</div>
                    ) : changed.length === 0 ? (
                      <div className="cell-muted" style={{ fontSize: 'var(--text-sm)', marginTop: 'var(--sp-2)' }}>Saved without changes.</div>
                    ) : (
                      <table className="table table-compact" style={{ marginTop: 'var(--sp-2)' }}>
                        <thead><tr><th style={{ width: 120 }}>Field</th><th>Before</th><th>After</th></tr></thead>
                        <tbody>
                          {changed.map((k) => (
                            <tr key={k}>
                              <td>{LABELS[k]}</td>
                              <td className="cell-wrap" style={{ whiteSpace: 'normal' }}>{show(before[k])}</td>
                              <td className="cell-wrap" style={{ whiteSpace: 'normal' }}>{show(after[k])}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                );
              })}
            </div>
          )}
    </Drawer>
  );
}

/** The terms types: the headings a PO prints, their order, and whether a PO must carry one. */
function TypesList({ mayManage }: { mayManage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const types = useQuery({ queryKey: ['terms', 'types'], queryFn: () => api.get<TypeRow[]>('/terms/types') });
  const [editing, setEditing] = useState<(Partial<TypeRow> & { sortText: string }) | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: (t: Partial<TypeRow> & { sortText: string }) => {
      const body = {
        code: (t.code ?? '').trim().toUpperCase(), name: (t.name ?? '').trim(), sortOrder: Number(t.sortText || 0),
        allowMultiple: t.allow_multiple ?? true, isRequired: t.is_required ?? false, isActive: t.is_active ?? true,
      };
      return t.id ? api.put(`/terms/types/${t.id}`, body) : api.post('/terms/types', body);
    },
    onSuccess: () => {
      toast.success('Terms type saved');
      setEditing(null); setErrors({});
      void qc.invalidateQueries({ queryKey: ['terms'] });
    },
    onError: (err) => { if (err instanceof ApiError) setErrors(err.fieldErrors); toast.fromError(err); },
  });

  const columns: Column<TypeRow>[] = [
    { key: 'order', header: 'Print order', align: 'right', width: '100px', render: (t) => <span className="num">{t.sort_order}</span> },
    { key: 'name', header: 'Heading printed', render: (t) => <span className="cell-strong">{t.name}</span> },
    { key: 'code', header: 'Code', width: '170px', render: (t) => <span className="cell-code">{t.code}</span> },
    { key: 'terms', header: 'Terms', width: '120px', render: (t) => `${t.active_count} active of ${t.term_count}` },
    {
      key: 'rules', header: 'On a PO', width: '240px', render: (t) => (
        <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          <Badge tone={t.is_active ? 'success' : 'neutral'}>{t.is_active ? 'Active' : 'Inactive'}</Badge>
          <Badge tone="neutral" plain>{t.allow_multiple ? 'Several terms' : 'One term'}</Badge>
          {t.is_required && <Badge tone="attention">Required to issue</Badge>}
        </div>
      ),
    },
    {
      key: 'actions', header: '', align: 'right', locked: true, width: '60px', render: (t) => (mayManage ? (
        <Button variant="ghost" size="sm" icon={<Pencil size={13} />} aria-label="Edit" title="Edit"
                onClick={(e) => { e.stopPropagation(); setEditing({ ...t, sortText: String(t.sort_order) }); setErrors({}); }} />
      ) : null),
    },
  ];

  return (
    <>
      <HelpStrip>
        A purchase order prints its terms under these headings, in this order. A type marked “Required to issue” must be on a PO
        before it can be issued.
      </HelpStrip>
      <DataTable
        columns={columns}
        rows={types.data ?? []}
        rowKey={(t) => t.id}
        loading={types.isLoading}
        error={types.error}
        onRetry={() => void types.refetch()}
        storageKey="terms-types"
        toolbar={mayManage ? (
          <Button variant="secondary" size="sm" icon={<Plus size={14} />}
                  onClick={() => { setEditing({ code: '', name: '', sortText: '', allow_multiple: true, is_required: false, is_active: true }); setErrors({}); }}>
            New type
          </Button>
        ) : undefined}
        emptyTitle="No terms types"
        compact
      />
      <Modal
        open={editing !== null}
        onClose={() => { setEditing(null); setErrors({}); }}
        busy={save.isPending}
        size="md"
        title={editing?.id ? `Edit ${editing.name}` : 'New terms type'}
        footer={(
          <>
            <Button variant="ghost" disabled={save.isPending} onClick={() => { setEditing(null); setErrors({}); }}>Cancel</Button>
            <Button variant="primary" loading={save.isPending} onClick={() => editing && save.mutate(editing)}>{editing?.id ? 'Save changes' : 'Create'}</Button>
          </>
        )}
      >
        {editing && (
          <div className="form-grid">
            <Field label="Heading printed" required span="full" error={errors.name}>
              <Input value={editing.name ?? ''} maxLength={120} onChange={(e) => setEditing({ ...editing, name: e.target.value })} autoFocus />
            </Field>
            <Field label="Code" required error={errors.code} hint={editing.is_system ? 'A seeded type keeps its code' : 'Capital letters, digits or _'}>
              <Input value={editing.code ?? ''} disabled={editing.is_system} style={{ fontFamily: 'var(--font-mono)' }}
                     onChange={(e) => setEditing({ ...editing, code: e.target.value.toUpperCase() })} />
            </Field>
            <Field label="Print order" required error={errors.sortOrder} hint="Lower prints first">
              <Input numeric type="number" min="0" value={editing.sortText} onChange={(e) => setEditing({ ...editing, sortText: e.target.value })} />
            </Field>
            <div className="field-span-full stack" style={{ gap: 6 }}>
              <Checkbox label="Active" checked={editing.is_active ?? true} onChange={(v) => setEditing({ ...editing, is_active: v })} />
              <Checkbox label="Several terms of this type may be on one PO" checked={editing.allow_multiple ?? true}
                        onChange={(v) => setEditing({ ...editing, allow_multiple: v })} />
              <Checkbox label="Required: a PO is not issued without a term of this type" checked={editing.is_required ?? false}
                        onChange={(v) => setEditing({ ...editing, is_required: v })} />
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
