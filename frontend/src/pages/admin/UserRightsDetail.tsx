/**
 * User-wise Rights & Access — one user's exact permissions (package p2-rbac).
 *
 * Modules are grouped PURCHASE / STORE / JOB WORK / ADMIN, and each shows only the actions that
 * have a real backend permission code. Every cell says where the right comes from (role,
 * direct grant, restriction) and whether the server authorises it now — the same computation
 * the request middleware uses: (roles ∪ grants) − restrictions; a Super Admin holds everything.
 *
 * An editor clicks a cell to cycle Inherit → Grant → Restrict, reviews the pending changes in
 * a diff dialog with a mandatory reason, and saves; the backend re-checks everything (privilege
 * guard) and the change applies to the user's very next request.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Check, Download, FileText, Minus, Plus, RotateCcw, ShieldCheck, UserCog, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, Badge, Modal, Field, Textarea, LoadingBlock, ErrorState, DetailGrid, DetailItem, SectionTitle, Banner,
} from '../../components/ui';
import { StatTile } from '../../components/KpiCard';
import { formatDateTime, count, text } from '../../lib/format';
import { AssignRolesDialog, AssignDepartmentDialog, RoleChips, RIGHTS_BASE, type RightsCell, type RightsDetail } from './userRightsShared';

type State = 'INHERIT' | 'GRANT' | 'DENY';
const stateOf = (c: RightsCell): State => c.override ?? 'INHERIT';
const STATE_LABEL: Record<State, string> = { INHERIT: 'Inherit', GRANT: 'Grant', DENY: 'Restrict' };
const LEGEND_ITEM = { display: 'inline-flex', alignItems: 'center', gap: 4 } as const;

const effectiveWith = (c: RightsCell, s: State, superAdmin: boolean) =>
  superAdmin || (s !== 'DENY' && (s === 'GRANT' || c.inheritedFrom.length > 0));

function CellButton({
  cell, state, pending, editable, superAdmin, onCycle,
}: {
  cell: RightsCell; state: State; pending: boolean; editable: boolean; superAdmin: boolean; onCycle: () => void;
}) {
  const effective = effectiveWith(cell, state, superAdmin);
  const tone = state === 'DENY' ? 'var(--danger-600)' : state === 'GRANT' ? 'var(--brand-600, #1d4ed8)' : effective ? 'var(--success-600, #0a7a3a)' : 'var(--text-muted)';
  const bg = state === 'DENY' ? 'var(--danger-50)' : state === 'GRANT' ? 'var(--brand-50)' : effective ? 'var(--success-50, #eefaf2)' : 'transparent';
  const source = superAdmin ? 'Super Admin: every permission'
    : state === 'DENY' ? `Restricted${cell.overrideReason && !pending ? ` — ${cell.overrideReason}` : ''}`
      : state === 'GRANT' ? `Granted directly${cell.overrideReason && !pending ? ` — ${cell.overrideReason}` : ''}`
        : cell.inheritedFrom.length ? `Inherited from ${cell.inheritedFrom.join(', ')}` : 'Not held';
  const title = `${cell.code}: ${cell.description}\n${source}\nEffective: ${effective ? 'yes' : 'no'}${pending ? ' (pending save)' : ''}${editable ? '\nClick to change: Inherit → Grant → Restrict' : ''}`;
  return (
    <button
      type="button"
      title={title}
      aria-label={`${cell.code}: ${STATE_LABEL[state]}, effective ${effective ? 'yes' : 'no'}`}
      onClick={editable ? onCycle : undefined}
      disabled={!editable}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 2, minWidth: 46, height: 26,
        borderRadius: 6, border: pending ? '2px solid var(--warning-600, #b45309)' : '1px solid var(--border-subtle, #dde1e7)',
        background: bg, color: tone, cursor: editable ? 'pointer' : 'default', fontSize: 11, fontWeight: 600,
      }}
    >
      {effective ? <Check size={12} /> : <X size={12} />}
      {state === 'GRANT' && <Plus size={10} />}
      {state === 'DENY' && <Minus size={10} />}
      {state === 'INHERIT' && cell.inheritedFrom.length > 0 && !superAdmin && <span style={{ fontSize: 9 }}>R</span>}
    </button>
  );
}

export default function UserRightsDetail() {
  const { userId } = useParams();
  const id = Number(userId);
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();
  const { can } = useAuth();

  const [draft, setDraft] = useState<Record<string, State>>({});
  const [reviewing, setReviewing] = useState(false);
  const [reason, setReason] = useState('');
  const [assigning, setAssigning] = useState(false);
  const [assigningDept, setAssigningDept] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const detail = useQuery({
    queryKey: ['user-rights', 'detail', id],
    queryFn: () => api.get<RightsDetail>(`${RIGHTS_BASE}/${id}`),
    enabled: Number.isInteger(id) && id > 0,
  });
  const d = detail.data;

  const cells = useMemo(() => {
    const out = new Map<string, { cell: RightsCell; group: string; module: string; actionLabel: string }>();
    if (!d) return out;
    const labels = new Map(d.actions.map((a) => [a.action, a.label]));
    for (const g of d.groups) for (const m of g.modules) for (const c of Object.values(m.cells)) {
      out.set(c.code, { cell: c, group: g.label, module: m.label, actionLabel: labels.get(c.action) ?? c.action });
    }
    return out;
  }, [d]);

  const grantable = (code: string) => !d || d.grantable === 'ALL' || d.grantable.includes(code);
  const current = (c: RightsCell): State => draft[c.code] ?? stateOf(c);
  const changes = useMemo(() => Object.entries(draft)
    .map(([code, to]) => ({ code, to, info: cells.get(code)! }))
    .filter((x) => x.info && stateOf(x.info.cell) !== x.to), [draft, cells]);

  /** The states an editor may move this cell to (the privilege guard's rule, mirrored). */
  const allowedStates = (c: RightsCell): State[] => {
    const from = stateOf(c);
    const mayAdd = grantable(c.code);
    return (['INHERIT', 'GRANT', 'DENY'] as State[]).filter((s) => {
      if (s === from) return true;
      if (s === 'GRANT') return mayAdd;                      // a new grant needs the right yourself
      if (s === 'INHERIT' && from === 'DENY') return mayAdd;  // lifting a restriction likewise
      return true;                                            // restricting / dropping a grant is never an escalation
    });
  };
  const cycle = (c: RightsCell) => {
    const order = allowedStates(c);
    const now = current(c);
    const next = order[(order.indexOf(now) + 1) % order.length] ?? now;
    setDraft((prev) => ({ ...prev, [c.code]: next }));
  };

  const save = useMutation({
    mutationFn: () => {
      const final = new Map<string, State>();
      for (const [code, info] of cells) final.set(code, draft[code] ?? stateOf(info.cell));
      const grants = [...final].filter(([, s]) => s === 'GRANT').map(([c]) => c);
      const denies = [...final].filter(([, s]) => s === 'DENY').map(([c]) => c);
      return api.put<{ changed: boolean; changes: unknown[] }>(`${RIGHTS_BASE}/${id}/overrides`, { grants, denies, reason });
    },
    onSuccess: (res) => {
      toast.success(res.changed ? 'Permissions saved' : 'No change',
        res.changed ? `${d?.user.employeeName}'s rights changed; enforced from their next request.` : 'Nothing differed from what is stored.');
      setDraft({}); setReviewing(false); setReason(''); setSaveError(null);
      void qc.invalidateQueries({ queryKey: ['user-rights'] });
    },
    onError: (err) => {
      setSaveError(err instanceof ApiError ? err.message : 'The changes could not be saved.');
      toast.fromError(err);
    },
  });

  if (detail.isLoading) return <LoadingBlock label="Loading this user's rights…" />;
  if (detail.error || !d) {
    return <ErrorState error={detail.error ?? 'User not found.'} onRetry={() => void detail.refetch()} title="Could not load this user's rights" />;
  }

  const u = d.user;
  const editable = d.editable.overrides && can('user.edit');
  const superAdmin = u.isSuperAdmin;

  return (
    <>
      <PageHeader
        title={`${u.employeeName}`}
        subtitle={`${u.employeeId} · User-wise Rights & Access`}
        breadcrumbs={[{ label: 'Admin' }, { label: 'User-wise Rights & Access', to: '/admin/user-rights' }, { label: u.employeeName }]}
        status={<>
          <Badge tone={u.isActive ? 'success' : 'neutral'}>{u.isActive ? 'Active' : 'Inactive'}</Badge>
          {superAdmin && <Badge tone="danger">Super Admin</Badge>}
        </>}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/admin/user-rights')}>All users</Button>
            {can('user.export') && (
              <>
                <Button variant="secondary" size="sm" icon={<Download size={13} />}
                        onClick={() => void download(`${RIGHTS_BASE}/${id}/export?format=xlsx`, `user-rights-${u.employeeId}.xlsx`)}>Excel</Button>
                <Button variant="secondary" size="sm" icon={<FileText size={13} />}
                        onClick={() => void download(`${RIGHTS_BASE}/${id}/export?format=pdf`, `user-rights-${u.employeeId}.pdf`)}>PDF</Button>
              </>
            )}
            {can('user.edit') && (superAdmin || !u.isSuperAdmin) && (
              <Button variant="secondary" size="sm" onClick={() => setAssigningDept(true)}>Department &amp; HOD</Button>
            )}
            {d.editable.roles && can('user.edit') && (
              <Button variant="primary" size="sm" icon={<UserCog size={13} />} onClick={() => setAssigning(true)}>Assign roles</Button>
            )}
          </>
        }
      />

      <Card>
        <CardBody>
          <DetailGrid cols={4}>
            <DetailItem label="User ID" mono>{u.id}</DetailItem>
            <DetailItem label="Username" mono>{u.employeeId}</DetailItem>
            <DetailItem label="Department">{text(u.departmentName)}</DetailItem>
            <DetailItem label="HOD of">
              {(u.hodDepartments ?? []).length === 0 ? <span className="cell-muted">None</span> : (
                <div className="row" style={{ gap: 3, flexWrap: 'wrap' }}>
                  {u.hodDepartments!.map((hd) => <Badge key={hd.id} tone="progress" plain>{hd.name}</Badge>)}
                </div>
              )}
            </DetailItem>
            <DetailItem label="Designation">{text(u.designation)}</DetailItem>
            <DetailItem label="Email">{text(u.email)}</DetailItem>
            <DetailItem label="Last login">{u.lastLoginAt ? formatDateTime(u.lastLoginAt) : 'Never signed in'}</DetailItem>
            <DetailItem label="2FA status">
              <Badge tone={u.twoFactorEnabled ? 'success' : 'neutral'} plain>{u.twoFactorEnabled ? 'Enabled' : 'Disabled'}</Badge>
            </DetailItem>
            <DetailItem label="Assigned roles"><RoleChips roles={u.roles} /></DetailItem>
          </DetailGrid>
        </CardBody>
      </Card>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--sp-3)', margin: 'var(--sp-4) 0' }}>
        <StatTile label="Role-inherited" value={count(d.summary.inherited)} />
        <StatTile label="Direct grants" value={count(d.summary.granted)} tone="info" />
        <StatTile label="Restricted" value={count(d.summary.restricted)} tone="danger" />
        <StatTile label="Effective" value={`${count(d.summary.effective)} / ${count(d.summary.catalogue)}`} tone="success" />
      </div>

      {d.editable.reason && (
        <div style={{ marginBottom: 'var(--sp-3)' }}>
          <Banner tone={superAdmin ? 'info' : 'warning'}>{d.editable.reason}</Banner>
        </div>
      )}

      <Card>
        <CardBody>
          <div className="row" style={{ gap: 'var(--sp-4)', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', marginBottom: 'var(--sp-3)' }}>
            <strong>Legend:</strong>
            <span style={LEGEND_ITEM}><Check size={11} style={{ color: 'var(--success-600, #0a7a3a)' }} /> effective (the server allows it)</span>
            <span style={LEGEND_ITEM}><X size={11} /> not effective</span>
            <span style={LEGEND_ITEM}><span style={{ fontSize: 9, fontWeight: 700 }}>R</span> inherited from a role (hover for which)</span>
            <span style={{ ...LEGEND_ITEM, color: 'var(--brand-600, #1d4ed8)' }}><Plus size={11} /> granted directly</span>
            <span style={{ ...LEGEND_ITEM, color: 'var(--danger-600)' }}><Minus size={11} /> restricted (always wins)</span>
            <span style={LEGEND_ITEM}><span style={{ display: 'inline-block', width: 12, height: 10, border: '2px solid var(--warning-600, #b45309)', borderRadius: 3 }} /> pending change</span>
            <span className="cell-muted">— no such permission for this module</span>
          </div>

          {d.groups.map((g) => {
            const used = d.actions.filter((a) => g.modules.some((m) => m.cells[a.action]));
            return (
              <div key={g.key} style={{ marginBottom: 'var(--sp-5)' }}>
                <SectionTitle>{g.label.toUpperCase()}</SectionTitle>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                    <thead>
                      <tr>
                        <th style={{ textAlign: 'left', minWidth: 180 }}>Module</th>
                        {used.map((a) => <th key={a.action} style={{ textAlign: 'center', fontSize: 'var(--text-2xs)' }}>{a.label}</th>)}
                      </tr>
                    </thead>
                    <tbody>
                      {g.modules.map((m) => (
                        <tr key={m.module}>
                          <td>
                            <div className="cell-strong">{m.label}</div>
                            {m.note && <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', maxWidth: 260 }}>{m.note}</div>}
                          </td>
                          {used.map((a) => {
                            const c = m.cells[a.action];
                            if (!c) return <td key={a.action} style={{ textAlign: 'center' }} className="cell-muted">—</td>;
                            const st = current(c);
                            return (
                              <td key={a.action} style={{ textAlign: 'center', padding: 3 }}>
                                <CellButton cell={c} state={st} pending={st !== stateOf(c)} superAdmin={superAdmin}
                                            editable={editable && c.permissionId !== null && allowedStates(c).length > 1}
                                            onCycle={() => cycle(c)} />
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}

          {editable && (
            <div className="row" style={{ gap: 'var(--sp-2)', justifyContent: 'flex-end', position: 'sticky', bottom: 0, background: 'var(--surface, #fff)', padding: '8px 0' }}>
              <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
                {changes.length === 0 ? 'Click a cell to grant or restrict a permission.' : `${changes.length} pending change${changes.length === 1 ? '' : 's'}`}
              </span>
              {d.overrides.length > 0 && (
                <Button variant="ghost" size="sm" title="Set every direct grant and restriction back to Inherit (then review and save)"
                        onClick={() => setDraft((prev) => {
                          const next = { ...prev };
                          for (const { cell } of cells.values()) {
                            if (cell.override && allowedStates(cell).includes('INHERIT')) next[cell.code] = 'INHERIT';
                          }
                          return next;
                        })}>
                  Remove all overrides
                </Button>
              )}
              <Button variant="secondary" size="sm" icon={<RotateCcw size={13} />} disabled={changes.length === 0} onClick={() => setDraft({})}>Discard</Button>
              <Button variant="primary" size="sm" icon={<ShieldCheck size={13} />} disabled={changes.length === 0}
                      onClick={() => { setReviewing(true); setSaveError(null); }}>
                Review changes{changes.length ? ` (${changes.length})` : ''}
              </Button>
            </div>
          )}
        </CardBody>
      </Card>

      <div style={{ marginTop: 'var(--sp-4)' }}>
        <Card>
          <CardBody>
            <SectionTitle>Direct grants and restrictions</SectionTitle>
            {d.overrides.length === 0 ? (
              <div className="cell-muted" style={{ fontSize: 'var(--text-sm)' }}>
                {superAdmin ? 'A Super Admin holds every permission; overrides do not apply.' : 'None: this user has exactly the rights of their roles.'}
              </div>
            ) : (
              <table className="table" style={{ width: '100%' }}>
                <thead><tr><th>Permission</th><th>Module</th><th>Override</th><th>Reason</th><th>By</th><th>When</th></tr></thead>
                <tbody>
                  {d.overrides.map((o) => (
                    <tr key={o.code}>
                      <td className="mono">{o.code}</td>
                      <td>{o.group} · {o.module} · {o.action}</td>
                      <td><Badge tone={o.effect === 'DENY' ? 'danger' : 'info'}>{o.effect === 'DENY' ? 'Restricted' : 'Granted'}</Badge></td>
                      <td>{o.reason}</td>
                      <td>{text(o.createdByName)}</td>
                      <td className="cell-muted">{o.createdAt ? formatDateTime(o.createdAt) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardBody>
        </Card>
      </div>

      <Modal
        open={reviewing}
        onClose={() => setReviewing(false)}
        busy={save.isPending}
        size="lg"
        title="Review permission changes"
        subtitle={`${u.employeeName} (${u.employeeId}) — applied on the user's next request`}
        footer={
          <>
            <Button variant="secondary" onClick={() => setReviewing(false)} disabled={save.isPending}>Back</Button>
            <Button variant="primary" loading={save.isPending} disabled={changes.length === 0}
                    onClick={() => save.mutate()}>
              Save {changes.length} change{changes.length === 1 ? '' : 's'}
            </Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 'var(--sp-3)' }}>
          <table className="table" style={{ width: '100%' }}>
            <thead><tr><th>Module</th><th>Action</th><th>Permission</th><th>Change</th><th>Effective</th></tr></thead>
            <tbody>
              {changes.map(({ code, to, info }) => {
                const from = stateOf(info.cell);
                const before = effectiveWith(info.cell, from, superAdmin);
                const after = effectiveWith(info.cell, to, superAdmin);
                return (
                  <tr key={code}>
                    <td>{info.group} · {info.module}</td>
                    <td>{info.actionLabel}</td>
                    <td className="mono">{code}</td>
                    <td>{STATE_LABEL[from]} → <strong>{STATE_LABEL[to]}</strong></td>
                    <td>
                      {before ? 'Yes' : 'No'} → <strong style={{ color: after === before ? undefined : after ? 'var(--success-600, #0a7a3a)' : 'var(--danger-600)' }}>{after ? 'Yes' : 'No'}</strong>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <Field label="Reason (optional, kept in audit log if entered)">
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
                      placeholder="Optional — why is this change being made?" />
          </Field>
          {saveError && <div role="alert" style={{ color: 'var(--danger-600)', fontSize: 'var(--text-xs)' }}>{saveError}</div>}
        </div>
      </Modal>

      <AssignRolesDialog user={assigning ? u : null} open={assigning} onClose={() => setAssigning(false)} />
      <AssignDepartmentDialog user={assigningDept ? u : null} open={assigningDept} onClose={() => setAssigningDept(false)} />
    </>
  );
}
