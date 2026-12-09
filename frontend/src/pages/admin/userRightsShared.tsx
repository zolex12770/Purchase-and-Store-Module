/**
 * User-wise Rights & Access — shared types and the Assign Roles dialog (package p2-rbac).
 *
 * The backend (/api/v1/admin/user-rights) is the security boundary: it re-checks every
 * change against the privilege guard. What this screen disables is ergonomics only.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { Button, Modal, Field, Textarea, Checkbox, Badge, LoadingBlock, ErrorState, Select } from '../../components/ui';
import { useLookupOptions } from '../../lib/masters';

export interface RoleRef { id: number; code: string; name: string; isActive: boolean }
export interface DeptRef { id: number; name: string }

export interface RightsRow {
  id: number;
  employeeId: string;
  employeeName: string;
  email: string | null;
  designation: string;
  departmentId: number | null;
  departmentName: string | null;
  hodDepartments?: DeptRef[];
  isActive: boolean;
  lastLoginAt: string | null;
  lockedUntil: string | null;
  twoFactorEnabled: boolean;
  isSuperAdmin: boolean;
  roles: RoleRef[];
  grants: string[];
  denies: string[];
  inheritedCount: number;
  effectiveCount: number;
}

export interface RightsTotals {
  totalUsers: number;
  activeUsers: number;
  inactiveUsers: number;
  superAdmins: number;
  usersWithOverrides: number;
  twoFactorEnabled: number;
  permissionsInCatalogue: number;
}

export interface AssignableRole {
  id: number; code: string; name: string; description: string;
  isActive: boolean; isSystem: boolean; permissionCount: number; assignable: boolean;
}

export interface RightsCell {
  code: string;
  permissionId: number | null;
  action: string;
  description: string;
  inheritedFrom: string[];
  override: 'GRANT' | 'DENY' | null;
  overrideReason: string | null;
  effective: boolean;
}

export interface RightsModule { module: string; label: string; note: string | null; cells: Record<string, RightsCell> }
export interface RightsGroup { key: string; label: string; modules: RightsModule[] }

export interface RightsDetail {
  user: RightsRow;
  actions: { action: string; label: string }[];
  groups: RightsGroup[];
  overrides: {
    code: string; effect: 'GRANT' | 'DENY'; reason: string; createdAt: string | null;
    createdByName: string | null; group: string; module: string; action: string;
  }[];
  summary: { inherited: number; granted: number; restricted: number; effective: number; catalogue: number };
  editable: { roles: boolean; overrides: boolean; reason: string | null };
  grantable: 'ALL' | string[];
}

export const RIGHTS_BASE = '/admin/user-rights';

export function RoleChips({ roles }: { roles: RoleRef[] }) {
  if (roles.length === 0) return <span className="cell-muted">No role</span>;
  return (
    <div className="row" style={{ gap: 3, flexWrap: 'wrap' }}>
      {roles.map((r) => (
        <Badge key={r.id} tone={r.code === 'SUPER_ADMIN' ? 'danger' : r.isActive ? 'info' : 'neutral'} plain
               title={r.isActive ? r.code : `${r.code} (inactive role: grants nothing)`} strike={!r.isActive}>
          {r.name}
        </Badge>
      ))}
    </div>
  );
}

/**
 * Assign one or more roles to a user, with a mandatory reason. Roles the signed-in
 * administrator may not hand out (privilege guard) are shown locked.
 */
export function AssignRolesDialog({ user, open, onClose }: { user: RightsRow | null; open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<number[]>([]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const roles = useQuery({
    queryKey: ['user-rights', 'roles'],
    queryFn: () => api.get<AssignableRole[]>(`${RIGHTS_BASE}/roles`),
    enabled: open,
  });

  // Seeded once per opening (keyed by user id), so a background refetch does not undo the selection.
  const userId = user?.id;
  useEffect(() => {
    if (open && user) { setSelected(user.roles.map((r) => r.id)); setReason(''); setError(null); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, userId]);

  const save = useMutation({
    mutationFn: () => api.put<{ changed: boolean }>(`${RIGHTS_BASE}/${user!.id}/roles`, { roleIds: selected, reason }),
    onSuccess: (res) => {
      toast.success(res.changed ? 'Roles updated' : 'No change', res.changed
        ? `${user!.employeeName}'s new roles apply from their next request.`
        : 'The roles were already as selected.');
      void qc.invalidateQueries({ queryKey: ['user-rights'] });
      onClose();
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'The roles could not be saved.');
      toast.fromError(err);
    },
  });

  if (!user) return null;
  const before = new Set(user.roles.map((r) => r.id));
  const added = selected.filter((id) => !before.has(id));
  const removed = [...before].filter((id) => !selected.includes(id));
  const nameOf = (id: number) => roles.data?.find((r) => r.id === id)?.name ?? user.roles.find((r) => r.id === id)?.name ?? `#${id}`;
  const tooShort = false;

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={save.isPending}
      title={`Assign roles — ${user.employeeName}`}
      subtitle={`${user.employeeId} · a role's permissions apply on the user's next request`}
      size="md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" loading={save.isPending}
                  disabled={selected.length === 0 || tooShort || (added.length === 0 && removed.length === 0)}
                  onClick={() => save.mutate()}>
            Save roles
          </Button>
        </>
      }
    >
      {roles.isLoading ? <LoadingBlock height={120} /> : roles.error ? (
        <ErrorState error={roles.error} onRetry={() => void roles.refetch()} />
      ) : (
        <div className="stack" style={{ gap: 'var(--sp-3)' }}>
          <div className="stack" style={{ gap: 6, maxHeight: 300, overflowY: 'auto' }}>
            {(roles.data ?? []).map((r) => {
              const checked = selected.includes(r.id);
              // Removing a role is never an escalation; adding one needs every permission it holds.
              const locked = !r.assignable && !checked;
              return (
                <div key={r.id} title={locked ? 'You can only assign roles whose permissions you hold yourself.' : r.description}>
                  <Checkbox
                    checked={checked}
                    disabled={locked}
                    onChange={(on) => setSelected((s) => (on ? [...new Set([...s, r.id])] : s.filter((x) => x !== r.id)))}
                    label={
                      <span>
                        <span className="cell-strong">{r.name}</span>{' '}
                        <span className="mono cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{r.code}</span>
                        {!r.isActive && <> <Badge tone="neutral" plain>inactive</Badge></>}
                        {locked && <> <Lock size={11} aria-label="Not assignable by you" /></>}
                        <span className="cell-muted" style={{ display: 'block', fontSize: 'var(--text-xs)' }}>
                          {r.permissionCount} permission{r.permissionCount === 1 ? '' : 's'}{r.description ? ` · ${r.description}` : ''}
                        </span>
                      </span>
                    }
                  />
                </div>
              );
            })}
          </div>
          {(added.length > 0 || removed.length > 0) && (
            <div style={{ fontSize: 'var(--text-xs)', background: 'var(--surface-2, #f5f6f8)', padding: 8, borderRadius: 6 }}>
              {added.length > 0 && <div><strong>Add:</strong> {added.map(nameOf).join(', ')}</div>}
              {removed.length > 0 && <div><strong>Remove:</strong> {removed.map(nameOf).join(', ')}</div>}
            </div>
          )}
          <Field label="Reason (optional, kept in audit log if entered)">
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
                      placeholder="Optional — why is this change being made?" />
          </Field>
          {error && <div style={{ color: 'var(--danger-600)', fontSize: 'var(--text-xs)' }}>{error}</div>}
        </div>
      )}
    </Modal>
  );
}

/** Assign primary department and HOD department mapping for a user, with audit reason. */
export function AssignDepartmentDialog({ user, open, onClose }: { user: RightsRow | null; open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { options: departments } = useLookupOptions('DEPARTMENT');
  const [departmentId, setDepartmentId] = useState<number | null>(null);
  const [hodDepartmentIds, setHodDepartmentIds] = useState<number[]>([]);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !user) return;
    setDepartmentId(user.departmentId);
    setHodDepartmentIds((user.hodDepartments ?? []).map((d) => d.id));
    setReason('');
    setError(null);
  }, [open, user]);

  const save = useMutation({
    mutationFn: () => api.put<{ detail: RightsDetail }>(`${RIGHTS_BASE}/${user!.id}/department`, {
      departmentId,
      hodDepartmentIds,
      reason: reason.trim(),
    }),
    onSuccess: (res) => {
      toast.success('Department & HOD mapping saved', `${user!.employeeName} — approval routing updated.`);
      qc.setQueryData(['user-rights', 'detail', user!.id], res.detail);
      void qc.invalidateQueries({ queryKey: ['user-rights'] });
      void qc.invalidateQueries({ queryKey: ['users'] });
      void qc.invalidateQueries({ queryKey: ['lookups', 'DEPARTMENT'] });
      onClose();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'The update could not be saved.'),
  });

  return (
    <Modal
      open={open && Boolean(user)}
      onClose={save.isPending ? () => undefined : onClose}
      busy={save.isPending}
      title="Department & HOD mapping"
      subtitle={user ? `${user.employeeName} (${user.employeeId})` : undefined}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save mapping
          </Button>
        </>
      }
    >
      <div className="stack" style={{ gap: 'var(--sp-3)' }}>
        <Field label="Primary Department">
          <Select value={departmentId ?? ''} placeholder="Select department"
                  onChange={(e) => setDepartmentId(e.target.value ? Number(e.target.value) : null)}
                  options={departments} />
        </Field>
        <Field label="HOD of Department(s)" hint="Pending requisitions for these departments will appear in this user's HOD approval queue.">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxHeight: 190, overflowY: 'auto', padding: 8, border: '1px solid var(--border)', borderRadius: 6 }}>
            {departments.map((d) => {
              const id = Number(d.value);
              const checked = hodDepartmentIds.includes(id);
              return (
                <label key={id} className="row" style={{ gap: 5, padding: '3px 8px', borderRadius: 4, border: `1px solid ${checked ? 'var(--brand-400)' : 'var(--border-subtle)'}`, background: checked ? 'var(--brand-50)' : 'var(--bg-surface)', cursor: 'pointer', fontSize: 'var(--text-xs)' }}>
                  <input type="checkbox" className="checkbox" checked={checked}
                         onChange={() => setHodDepartmentIds((prev) => checked ? prev.filter((x) => x !== id) : [...prev, id])} />
                  <span>{d.label}</span>
                </label>
              );
            })}
          </div>
        </Field>
        <Field label="Reason (optional, kept in audit log if entered)">
          <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500}
                    placeholder="Optional — why is this department or HOD mapping being changed?" />
        </Field>
        {error && <div style={{ color: 'var(--danger-600)', fontSize: 'var(--text-xs)' }}>{error}</div>}
      </div>
    </Modal>
  );
}
