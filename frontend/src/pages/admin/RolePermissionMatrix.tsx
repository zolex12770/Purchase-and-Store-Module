/**
 * Role × permission matrix (package p2-rbac, directive 7.4).
 *
 * Rows are modules and their actions, columns are roles. Select all / deselect all per
 * module (per role), per row (across roles) and per column (one role), then Save — which
 * writes each changed role through the existing PUT /roles/:id — or Reset. The Super Admin
 * column always holds everything and is read-only. The server re-checks every save, including
 * the privilege guard (a non-Super-Admin cannot add a permission they do not hold).
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RotateCcw, Save } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Button, Card, CardBody, LoadingBlock, ErrorState, Badge, Modal } from '../../components/ui';

interface RoleRow { id: number; code: string; name: string; description: string; is_system: boolean; is_active: boolean }
interface PermissionDef { id: number; code: string; module: string; action: string; label: string; description: string }
interface PermissionModule { module: string; label: string; permissions: PermissionDef[] }
interface RoleDetail extends RoleRow { permissions: { id: number; code: string }[] }

type Grants = Record<number, Set<number>>;

const isSuper = (r: RoleRow) => r.code === 'SUPER_ADMIN';

export default function RolePermissionMatrix() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const editable = can('role.edit');

  const roles = useQuery({ queryKey: ['roles'], queryFn: () => api.get<RoleRow[]>('/roles') });
  const modules = useQuery({ queryKey: ['permissions'], queryFn: () => api.get<PermissionModule[]>('/roles/permissions') });
  const details = useQuery({
    queryKey: ['role', 'matrix', (roles.data ?? []).map((r) => r.id).join(',')],
    queryFn: () => Promise.all((roles.data ?? []).map((r) => api.get<RoleDetail>(`/roles/${r.id}`))),
    enabled: Boolean(roles.data?.length),
  });

  const saved: Grants = useMemo(() => {
    const out: Grants = {};
    for (const d of details.data ?? []) out[Number(d.id)] = new Set(d.permissions.map((p) => Number(p.id)));
    return out;
  }, [details.data]);

  const [draft, setDraft] = useState<Grants>({});
  const [confirming, setConfirming] = useState(false);
  const has = (roleId: number, permId: number) => (draft[roleId] ?? saved[roleId] ?? new Set()).has(permId);
  const editableRoles = (roles.data ?? []).filter((r) => !isSuper(r));

  const setMany = (roleIds: number[], permIds: number[], on: boolean) => {
    setDraft((prev) => {
      const next = { ...prev };
      for (const rid of roleIds) {
        const set = new Set(next[rid] ?? saved[rid] ?? []);
        for (const pid of permIds) { if (on) set.add(pid); else set.delete(pid); }
        next[rid] = set;
      }
      return next;
    });
  };

  const changed = editableRoles
    .map((r) => {
      const before = saved[r.id] ?? new Set<number>();
      const after = draft[r.id] ?? before;
      const added = [...after].filter((p) => !before.has(p));
      const removed = [...before].filter((p) => !after.has(p));
      return { role: r, after, added, removed };
    })
    .filter((c) => c.added.length + c.removed.length > 0);

  const save = useMutation({
    mutationFn: async () => {
      const failures: string[] = [];
      for (const c of changed) {
        try {
          await api.put(`/roles/${c.role.id}`, {
            code: c.role.code, name: c.role.name, description: c.role.description ?? '',
            isActive: c.role.is_active, permissionIds: [...c.after],
          });
        } catch (err) {
          failures.push(`${c.role.name}: ${err instanceof Error ? err.message : 'not saved'}`);
        }
      }
      return failures;
    },
    onSuccess: (failures) => {
      void qc.invalidateQueries({ queryKey: ['roles'] });
      void qc.invalidateQueries({ queryKey: ['role'] });
      setConfirming(false);
      if (failures.length) toast.error('Some roles were not saved', failures.join(' · '));
      else toast.success('Permissions saved', `${changed.length} role${changed.length === 1 ? '' : 's'} updated; holders get the new rights on their next request.`);
      setDraft({});
    },
  });

  if (roles.isLoading || modules.isLoading || details.isLoading) return <LoadingBlock label="Loading the permission matrix…" />;
  const error = roles.error ?? modules.error ?? details.error;
  if (error) return <ErrorState error={error} onRetry={() => { void roles.refetch(); void modules.refetch(); void details.refetch(); }} />;

  const allRoles = roles.data ?? [];
  const catalogue = modules.data ?? [];
  const permName = new Map(catalogue.flatMap((m) => m.permissions.map((p) => [p.id, p.code] as const)));

  return (
    <Card>
      <CardBody>
        <div className="row" style={{ gap: 'var(--sp-2)', marginBottom: 'var(--sp-3)', flexWrap: 'wrap' }}>
          <span className="cell-muted" style={{ fontSize: 'var(--text-xs)' }}>
            {editable
              ? 'Tick to grant a permission to a role. Header checkboxes select or clear a whole role, a module (per role) or a row (across roles).'
              : 'Read-only: editing roles needs the role.edit permission.'}
          </span>
          <div className="spacer" />
          {editable && (
            <>
              <Button variant="secondary" size="sm" icon={<RotateCcw size={13} />} disabled={changed.length === 0} onClick={() => setDraft({})}>Reset</Button>
              <Button variant="primary" size="sm" icon={<Save size={13} />} disabled={changed.length === 0} onClick={() => setConfirming(true)}>
                Save{changed.length ? ` (${changed.length} role${changed.length === 1 ? '' : 's'})` : ''}
              </Button>
            </>
          )}
        </div>
        <div style={{ overflow: 'auto', maxHeight: '70vh' }}>
          <table className="table" style={{ borderCollapse: 'collapse', width: '100%' }}>
            <thead style={{ position: 'sticky', top: 0, background: 'var(--surface, #fff)', zIndex: 1 }}>
              <tr>
                <th style={{ textAlign: 'left', minWidth: 220 }}>Module / action</th>
                <th style={{ textAlign: 'center', fontSize: 'var(--text-2xs)' }}>Row</th>
                {allRoles.map((r) => {
                  const all = catalogue.flatMap((m) => m.permissions.map((p) => p.id));
                  const on = isSuper(r) || all.every((p) => has(r.id, p));
                  return (
                    <th key={r.id} style={{ textAlign: 'center', fontSize: 'var(--text-2xs)', minWidth: 86 }} title={r.description}>
                      <div>{r.name}</div>
                      {isSuper(r) ? <Badge tone="danger" plain>All</Badge> : (
                        <input type="checkbox" aria-label={`All permissions for ${r.name}`} checked={on} disabled={!editable}
                               onChange={(e) => setMany([r.id], all, e.target.checked)} />
                      )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {catalogue.map((m) => {
                const ids = m.permissions.map((p) => p.id);
                return [
                  <tr key={`m-${m.module}`} style={{ background: 'var(--surface-2, #f5f6f8)' }}>
                    <td className="cell-strong">{m.label}</td>
                    <td />
                    {allRoles.map((r) => (
                      <td key={r.id} style={{ textAlign: 'center' }}>
                        {isSuper(r) ? null : (
                          <input type="checkbox" aria-label={`${m.label}: all for ${r.name}`} disabled={!editable}
                                 checked={ids.every((p) => has(r.id, p))} onChange={(e) => setMany([r.id], ids, e.target.checked)} />
                        )}
                      </td>
                    ))}
                  </tr>,
                  ...m.permissions.map((p) => (
                    <tr key={p.id}>
                      <td style={{ paddingLeft: 18 }} title={p.description}>
                        <span style={{ textTransform: 'capitalize' }}>{p.action}</span>{' '}
                        <span className="mono cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{p.code}</span>
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <input type="checkbox" aria-label={`${p.code} for every role`} disabled={!editable}
                               checked={editableRoles.every((r) => has(r.id, p.id))}
                               onChange={(e) => setMany(editableRoles.map((r) => r.id), [p.id], e.target.checked)} />
                      </td>
                      {allRoles.map((r) => {
                        const on = isSuper(r) || has(r.id, p.id);
                        const dirty = !isSuper(r) && on !== (saved[r.id]?.has(p.id) ?? false);
                        return (
                          <td key={r.id} style={{ textAlign: 'center', outline: dirty ? '2px solid var(--warning-600, #b45309)' : undefined }}>
                            <input type="checkbox" aria-label={`${p.code} for ${r.name}`} checked={on}
                                   disabled={!editable || isSuper(r)} onChange={(e) => setMany([r.id], [p.id], e.target.checked)} />
                          </td>
                        );
                      })}
                    </tr>
                  )),
                ];
              })}
            </tbody>
          </table>
        </div>
      </CardBody>

      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        busy={save.isPending}
        title="Save role permissions"
        subtitle="Every user holding these roles gets the new rights on their next request"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirming(false)} disabled={save.isPending}>Back</Button>
            <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>Save</Button>
          </>
        }
      >
        <div className="stack" style={{ gap: 8, fontSize: 'var(--text-sm)' }}>
          {changed.map((c) => (
            <div key={c.role.id}>
              <strong>{c.role.name}</strong>
              {c.added.length > 0 && <div style={{ color: 'var(--success-600, #0a7a3a)' }}>+ {c.added.map((p) => permName.get(p) ?? p).join(', ')}</div>}
              {c.removed.length > 0 && <div style={{ color: 'var(--danger-600)' }}>− {c.removed.map((p) => permName.get(p) ?? p).join(', ')}</div>}
            </div>
          ))}
        </div>
      </Modal>
    </Card>
  );
}
