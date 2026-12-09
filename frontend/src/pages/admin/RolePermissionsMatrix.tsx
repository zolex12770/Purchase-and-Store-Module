import { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ShieldCheck, Save, RotateCcw, Lock,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../lib/auth';
import {
  Button, Card, CardBody, Badge, Input, LoadingBlock,
} from '../../components/ui';

interface RoleCol {
  id: number;
  code: string;
  name: string;
  is_system?: boolean;
}

interface PermissionRow {
  id: number;
  code: string;
  module: string;
  action: string;
  label: string;
  description: string;
}

interface PermissionModuleGroup {
  module: string;
  label: string;
  permissions: PermissionRow[];
}

interface MatrixResponse {
  roles: RoleCol[];
  modules: PermissionModuleGroup[];
  matrix: Record<string, number[]>;
}

export function RolePermissionsMatrix() {
  const toast = useToast();
  const qc = useQueryClient();
  const { can } = useAuth();
  const canEdit = can('role.edit');

  const [search, setSearch] = useState('');
  const [draftMatrix, setDraftMatrix] = useState<Record<string, number[]>>({});
  const [dirty, setDirty] = useState(false);

  // 1. Fetch live matrix data
  const { data: res, isLoading } = useQuery({
    queryKey: ['roles-matrix'],
    queryFn: () => api.get<MatrixResponse>('/roles/matrix'),
    staleTime: 60_000,
  });

  const matrixData = (res as any)?.data || res;
  const roles: RoleCol[] = Array.isArray(matrixData?.roles) ? matrixData.roles : [];
  const modules: PermissionModuleGroup[] = Array.isArray(matrixData?.modules) ? matrixData.modules : [];
  const initialMatrix: Record<string, number[]> = matrixData?.grantsByRole || matrixData?.matrix || {};

  // Sync initial matrix to draft state
  useEffect(() => {
    if (initialMatrix && Object.keys(initialMatrix).length > 0) {
      setDraftMatrix(initialMatrix);
      setDirty(false);
    }
  }, [res]);

  // All permission IDs across all modules
  const allPermissionIds = useMemo(() => {
    return modules.flatMap((m) => (Array.isArray(m?.permissions) ? m.permissions.map((p) => p.id) : []));
  }, [modules]);

  // Filter modules/permissions based on search
  const filteredModules = useMemo(() => {
    if (!search.trim()) return modules;
    const q = search.trim().toLowerCase();
    return modules
      .map((m) => {
        const perms = Array.isArray(m?.permissions) ? m.permissions : [];
        const matchingPerms = perms.filter(
          (p) =>
            p.label.toLowerCase().includes(q) ||
            p.code.toLowerCase().includes(q) ||
            (p.description && p.description.toLowerCase().includes(q))
        );
        return { ...m, permissions: matchingPerms };
      })
      .filter((m) => m.permissions.length > 0);
  }, [modules, search]);

  // 2. Mutation to save matrix
  const saveMutation = useMutation({
    mutationFn: (matrix: Record<string, number[]>) => {
      const updates = Object.entries(matrix).map(([roleId, permissionIds]) => ({
        roleId: Number(roleId),
        permissionIds,
      }));
      return api.put('/roles/matrix', { updates, matrix });
    },
    onSuccess: () => {
      toast.success('Permissions matrix saved successfully');
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['roles-matrix'] });
      void qc.invalidateQueries({ queryKey: ['roles'] });
      void qc.invalidateQueries({ queryKey: ['role'] });
    },
    onError: (err) => {
      toast.fromError(err, 'Failed to save permissions matrix');
    },
  });

  const handleCellToggle = (roleId: number, roleCode: string, permId: number) => {
    if (!canEdit || roleCode === 'SUPER_ADMIN') return;
    setDraftMatrix((prev) => {
      const current = prev[roleId] || [];
      const updated = current.includes(permId)
        ? current.filter((id) => id !== permId)
        : [...current, permId];
      return { ...prev, [roleId]: updated };
    });
    setDirty(true);
  };

  const handleToggleModuleForRole = (roleId: number, roleCode: string, modulePermIds: number[]) => {
    if (!canEdit || roleCode === 'SUPER_ADMIN') return;
    setDraftMatrix((prev) => {
      const current = prev[roleId] || [];
      const allActive = modulePermIds.every((id) => current.includes(id));
      const updated = allActive
        ? current.filter((id) => !modulePermIds.includes(id))
        : [...new Set([...current, ...modulePermIds])];
      return { ...prev, [roleId]: updated };
    });
    setDirty(true);
  };

  const handleToggleAllForRole = (roleId: number, roleCode: string) => {
    if (!canEdit || roleCode === 'SUPER_ADMIN') return;
    setDraftMatrix((prev) => {
      const current = prev[roleId] || [];
      const allActive = allPermissionIds.every((id) => current.includes(id));
      const updated = allActive ? [] : [...allPermissionIds];
      return { ...prev, [roleId]: updated };
    });
    setDirty(true);
  };

  const handleReset = () => {
    setDraftMatrix(initialMatrix);
    setDirty(false);
    toast.info('Discarded unsaved changes');
  };

  const handleSave = () => {
    saveMutation.mutate(draftMatrix);
  };

  if (isLoading) {
    return <LoadingBlock />;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* ── Toolbar & Action Bar ─────────────────────────────────────────── */}
      <Card>
        <CardBody>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ width: 280 }}>
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter permissions by keyword..."
                />
              </div>
              {dirty && (
                <Badge tone="warning" dot>
                  Unsaved changes in matrix
                </Badge>
              )}
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {dirty && (
                <Button variant="secondary" size="sm" icon={<RotateCcw size={14} />} onClick={handleReset}>
                  Reset Changes
                </Button>
              )}
              {canEdit && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Save size={14} />}
                  loading={saveMutation.isPending}
                  disabled={!dirty}
                  onClick={handleSave}
                >
                  Save Permissions Matrix
                </Button>
              )}
            </div>
          </div>
        </CardBody>
      </Card>

      {/* ── Role Permissions Matrix Grid ─────────────────────────────────── */}
      <Card>
        <div style={{ overflowX: 'auto', maxHeight: '72vh' }}>
          <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)', borderCollapse: 'collapse' }}>
            {/* Sticky Column Headers (Roles) */}
            <thead>
              <tr style={{ background: 'var(--surface-sunken)', position: 'sticky', top: 0, zIndex: 10, borderBottom: '2px solid var(--border-subtle)' }}>
                <th style={{ padding: '12px 16px', minWidth: 260, textAlign: 'left', background: 'var(--surface-sunken)', position: 'sticky', left: 0, zIndex: 11 }}>
                  Permission Name &amp; Code
                </th>
                {roles.map((r) => {
                  const rolePerms = draftMatrix[r.id] || [];
                  const isAllActive = allPermissionIds.length > 0 && allPermissionIds.every((id) => rolePerms.includes(id));
                  const isSuper = r.code === 'SUPER_ADMIN';

                  return (
                    <th key={r.id} style={{ padding: '10px 14px', minWidth: 140, textAlign: 'center', verticalAlign: 'top', borderLeft: '1px solid var(--border-subtle)' }}>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
                        <span style={{ fontWeight: 600, color: 'var(--text-1)' }}>{r.name}</span>
                        <span style={{ fontSize: 'var(--fs-11)', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>{r.code}</span>
                        {isSuper ? (
                          <Badge tone="danger" plain>
                            <Lock size={9} /> Full Access
                          </Badge>
                        ) : canEdit ? (
                          <button
                            type="button"
                            onClick={() => handleToggleAllForRole(r.id, r.code)}
                            style={{
                              fontSize: 'var(--fs-11)',
                              color: 'var(--primary-600)',
                              background: 'transparent',
                              border: 'none',
                              cursor: 'pointer',
                              marginTop: 4,
                              textDecoration: 'underline',
                            }}
                          >
                            {isAllActive ? 'Deselect All' : 'Select All'}
                          </button>
                        ) : null}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody>
              {filteredModules.map((m) => {
                const modulePermIds = m.permissions.map((p) => p.id);

                return (
                  <tr key={`module-${m.module}`} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                    <td colSpan={roles.length + 1} style={{ padding: 0 }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        {/* Module Subheader */}
                        <thead>
                          <tr style={{ background: 'var(--surface-raised)', borderTop: '1px solid var(--border-subtle)', borderBottom: '1px solid var(--border-subtle)' }}>
                            <td style={{ padding: '8px 16px', fontWeight: 700, color: 'var(--text-1)', width: 260, position: 'sticky', left: 0, background: 'var(--surface-raised)' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <ShieldCheck size={14} style={{ color: 'var(--primary-600)' }} />
                                <span>{m.label} ({m.permissions.length})</span>
                              </div>
                            </td>
                            {roles.map((r) => {
                              const rolePerms = draftMatrix[r.id] || [];
                              const isModuleActive = modulePermIds.length > 0 && modulePermIds.every((id) => rolePerms.includes(id));
                              const isSuper = r.code === 'SUPER_ADMIN';

                              return (
                                <td key={`mod-toggle-${r.id}`} style={{ padding: '8px 14px', width: 140, textAlign: 'center', borderLeft: '1px solid var(--border-subtle)' }}>
                                  {!isSuper && canEdit && (
                                    <button
                                      type="button"
                                      onClick={() => handleToggleModuleForRole(r.id, r.code, modulePermIds)}
                                      style={{
                                        fontSize: 'var(--fs-11)',
                                        color: 'var(--text-3)',
                                        background: 'transparent',
                                        border: 'none',
                                        cursor: 'pointer',
                                      }}
                                      title={`Toggle all ${m.label} permissions for ${r.name}`}
                                    >
                                      {isModuleActive ? 'Toggle Off' : 'Toggle On'}
                                    </button>
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        </thead>

                        {/* Module Permissions Rows */}
                        <tbody>
                          {m.permissions.map((p) => (
                            <tr key={p.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                              <td style={{ padding: '8px 16px', width: 260, position: 'sticky', left: 0, background: 'var(--surface-base)' }}>
                                <div>
                                  <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>{p.label}</div>
                                  <div style={{ fontSize: 'var(--fs-11)', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
                                    {p.code}
                                  </div>
                                  {p.description && (
                                    <div style={{ fontSize: 'var(--fs-11)', color: 'var(--text-muted)', marginTop: 2 }}>
                                      {p.description}
                                    </div>
                                  )}
                                </div>
                              </td>

                              {/* Role Checkbox Cells */}
                              {roles.map((r) => {
                                const rolePerms = draftMatrix[r.id] || [];
                                const isChecked = r.code === 'SUPER_ADMIN' || rolePerms.includes(p.id);
                                const isSuper = r.code === 'SUPER_ADMIN';

                                return (
                                  <td
                                    key={`cell-${r.id}-${p.id}`}
                                    style={{
                                      padding: '8px 14px',
                                      width: 140,
                                      textAlign: 'center',
                                      borderLeft: '1px solid var(--border-subtle)',
                                      background: isChecked ? 'var(--brand-50, rgba(59, 130, 246, 0.05))' : undefined,
                                      cursor: isSuper || !canEdit ? 'default' : 'pointer',
                                    }}
                                    onClick={() => handleCellToggle(r.id, r.code, p.id)}
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      disabled={isSuper || !canEdit}
                                      onChange={() => {}} // handled by td onClick
                                      style={{ cursor: isSuper || !canEdit ? 'default' : 'pointer', width: 16, height: 16 }}
                                    />
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
