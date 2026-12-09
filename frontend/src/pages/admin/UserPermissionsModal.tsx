import { useState, useEffect, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  RotateCcw, Save, Lock,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useToast } from '../../components/Toast';
import {
  Modal, Button, Badge, Input, LoadingBlock,
} from '../../components/ui';

interface UserPermissionsModalProps {
  open: boolean;
  onClose: () => void;
  userId: number | null;
  userName?: string;
}

interface PermissionItem {
  id: number;
  code: string;
  module: string;
  action: string;
  label: string;
  description: string;
}

interface ModuleGroup {
  module: string;
  label: string;
  permissions: PermissionItem[];
}

export function UserPermissionsModal({
  open,
  onClose,
  userId,
  userName = 'User',
}: UserPermissionsModalProps) {
  const toast = useToast();
  const qc = useQueryClient();

  const [search, setSearch] = useState('');
  const [grants, setGrants] = useState<number[]>([]);
  const [restricts, setRestricts] = useState<number[]>([]);
  const [dirty, setDirty] = useState(false);

  // 1. Fetch available permission definitions
  const { data: permModulesRes } = useQuery({
    queryKey: ['permissions-definitions'],
    queryFn: () => api.get<ModuleGroup[]>('/roles/permissions'),
    enabled: open,
  });

  const modules: ModuleGroup[] = Array.isArray(permModulesRes)
    ? permModulesRes
    : Array.isArray((permModulesRes as any)?.data)
      ? (permModulesRes as any).data
      : [];

  // 2. Fetch user's current permissions & overrides
  const { data: userPermsRes, isLoading } = useQuery({
    queryKey: ['user-permissions', userId],
    queryFn: () => api.get<any>(`/users/${userId}/permissions`),
    enabled: open && userId !== null,
  });

  const userPerms = (userPermsRes as any)?.data || userPermsRes || {};
  const inheritedCodes: string[] = userPerms.inheritedPermissions || [];
  const isSuperAdmin: boolean = userPerms.isSuperAdmin || false;

  // Initialize draft overrides from backend
  useEffect(() => {
    if (userPerms && userPerms.directGrantIds !== undefined) {
      setGrants(userPerms.directGrantIds || []);
      setRestricts(userPerms.restrictionIds || []);
      setDirty(false);
    }
  }, [userPermsRes]);

  // Mutation to save overrides
  const saveMutation = useMutation({
    mutationFn: () =>
      api.put(`/users/${userId}/permissions`, {
        grantIds: grants,
        restrictIds: restricts,
      }),
    onSuccess: () => {
      toast.success(`Custom permissions for ${userName} saved successfully`);
      setDirty(false);
      void qc.invalidateQueries({ queryKey: ['user-permissions', userId] });
      void qc.invalidateQueries({ queryKey: ['users'] });
      void qc.invalidateQueries({ queryKey: ['user', userId] });
      onClose();
    },
    onError: (err) => {
      toast.fromError(err, 'Failed to save user permission overrides');
    },
  });

  // Calculate effective state for a permission
  const getPermissionState = (p: PermissionItem) => {
    const isInherited = inheritedCodes.includes(p.code);
    const isGranted = grants.includes(p.id);
    const isRestricted = restricts.includes(p.id);

    let effective = false;
    let mode: 'DEFAULT' | 'GRANT' | 'RESTRICT' = 'DEFAULT';

    if (isGranted) {
      effective = true;
      mode = 'GRANT';
    } else if (isRestricted) {
      effective = false;
      mode = 'RESTRICT';
    } else {
      effective = isInherited;
      mode = 'DEFAULT';
    }

    return { isInherited, isGranted, isRestricted, effective, mode };
  };

  const handleSetMode = (p: PermissionItem, targetMode: 'DEFAULT' | 'GRANT' | 'RESTRICT') => {
    if (isSuperAdmin) return;
    setGrants((prev) => prev.filter((id) => id !== p.id));
    setRestricts((prev) => prev.filter((id) => id !== p.id));

    if (targetMode === 'GRANT') {
      setGrants((prev) => [...prev.filter((id) => id !== p.id), p.id]);
    } else if (targetMode === 'RESTRICT') {
      setRestricts((prev) => [...prev.filter((id) => id !== p.id), p.id]);
    }

    setDirty(true);
  };

  const handleResetToDefaults = () => {
    setGrants([]);
    setRestricts([]);
    setDirty(true);
  };

  // Filtered modules
  const filteredModules = useMemo(() => {
    if (!search.trim()) return modules;
    const q = search.trim().toLowerCase();
    return modules
      .map((m) => {
        const perms = Array.isArray(m?.permissions) ? m.permissions : [];
        return {
          ...m,
          permissions: perms.filter(
            (p) =>
              p.label.toLowerCase().includes(q) ||
              p.code.toLowerCase().includes(q) ||
              (p.description && p.description.toLowerCase().includes(q)),
          ),
        };
      })
      .filter((m) => m.permissions.length > 0);
  }, [modules, search]);

  if (!open) return null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title={`User Permissions & Overrides — ${userName}`}
      subtitle={`Configure individual role grants and restrictions for ${userPerms.user?.employee_id || ''}`}
    >
      {isLoading ? (
        <LoadingBlock />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* User Roles & Quick Summary */}
          <div style={{ padding: '10px 14px', background: 'var(--surface-sunken)', borderRadius: 'var(--radius-sm)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 'var(--fs-12)', fontWeight: 600, color: 'var(--text-2)' }}>Assigned Roles:</span>
              {(userPerms.roles || []).map((r: any) => (
                <Badge key={r.id || r.code} tone={r.code === 'SUPER_ADMIN' ? 'danger' : 'info'}>
                  {r.name}
                </Badge>
              ))}
              {isSuperAdmin && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 'var(--fs-12)', color: 'var(--danger-600)', fontWeight: 600 }}>
                  <Lock size={12} /> Super Admin has full irrevocable rights
                </span>
              )}
            </div>

            <div style={{ display: 'flex', gap: 12, fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
              <span>Inherited: <strong style={{ color: 'var(--text-1)' }}>{inheritedCodes.length}</strong></span>
              <span>Direct Grants: <strong style={{ color: 'var(--text-success)' }}>+{grants.length}</strong></span>
              <span>Restrictions: <strong style={{ color: 'var(--text-danger)' }}>-{restricts.length}</strong></span>
            </div>
          </div>

          {/* Search & Actions Bar */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ width: 260 }}>
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search permissions..."
              />
            </div>

            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {!isSuperAdmin && (
                <Button variant="secondary" size="sm" icon={<RotateCcw size={13} />} onClick={handleResetToDefaults}>
                  Reset to Role Defaults
                </Button>
              )}
              {dirty && (
                <Badge tone="warning" dot>
                  Unsaved overrides
                </Badge>
              )}
            </div>
          </div>

          {/* Permissions Table by Module */}
          <div style={{ maxHeight: '55vh', overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
            <table className="table" style={{ width: '100%', fontSize: 'var(--fs-13)', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: 'var(--surface-sunken)', position: 'sticky', top: 0, zIndex: 5, borderBottom: '1px solid var(--border-subtle)' }}>
                  <th style={{ padding: '8px 12px', textAlign: 'left' }}>Permission</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center', width: 130 }}>Role Status</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center', width: 220 }}>User Override</th>
                  <th style={{ padding: '8px 12px', textAlign: 'center', width: 110 }}>Effective</th>
                </tr>
              </thead>
              <tbody>
                {filteredModules.map((m) => (
                  <tr key={m.module} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                    <td colSpan={4} style={{ padding: 0 }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                        <thead>
                          <tr style={{ background: 'var(--surface-raised)' }}>
                            <td colSpan={4} style={{ padding: '6px 12px', fontWeight: 700, fontSize: 'var(--fs-12)', color: 'var(--text-1)' }}>
                              {m.label} ({m.permissions.length})
                            </td>
                          </tr>
                        </thead>
                        <tbody>
                          {m.permissions.map((p) => {
                            const { isInherited, effective, mode } = getPermissionState(p);

                            return (
                              <tr key={p.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                                <td style={{ padding: '8px 12px' }}>
                                  <div style={{ fontWeight: 600 }}>{p.label}</div>
                                  <div style={{ fontSize: 'var(--fs-11)', fontFamily: 'var(--font-mono)', color: 'var(--text-3)' }}>
                                    {p.code}
                                  </div>
                                </td>

                                <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                  {isInherited ? (
                                    <Badge tone="info" plain>Granted by Role</Badge>
                                  ) : (
                                    <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>Not in roles</span>
                                  )}
                                </td>

                                <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                  {isSuperAdmin ? (
                                    <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)' }}>Locked</span>
                                  ) : (
                                    <div style={{ display: 'inline-flex', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)', overflow: 'hidden' }}>
                                      <button
                                        type="button"
                                        onClick={() => handleSetMode(p, 'DEFAULT')}
                                        style={{
                                          padding: '3px 8px',
                                          fontSize: 'var(--fs-11)',
                                          border: 'none',
                                          background: mode === 'DEFAULT' ? 'var(--surface-sunken)' : 'transparent',
                                          fontWeight: mode === 'DEFAULT' ? 700 : 400,
                                          color: mode === 'DEFAULT' ? 'var(--text-1)' : 'var(--text-3)',
                                          cursor: 'pointer',
                                        }}
                                        title="Inherit directly from assigned roles"
                                      >
                                        Inherit
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleSetMode(p, 'GRANT')}
                                        style={{
                                          padding: '3px 8px',
                                          fontSize: 'var(--fs-11)',
                                          border: 'none',
                                          background: mode === 'GRANT' ? 'var(--success-50, #ecfdf5)' : 'transparent',
                                          fontWeight: mode === 'GRANT' ? 700 : 400,
                                          color: mode === 'GRANT' ? 'var(--success-700, #047857)' : 'var(--text-3)',
                                          cursor: 'pointer',
                                        }}
                                        title="Explicitly grant to this user"
                                      >
                                        + Grant
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleSetMode(p, 'RESTRICT')}
                                        style={{
                                          padding: '3px 8px',
                                          fontSize: 'var(--fs-11)',
                                          border: 'none',
                                          background: mode === 'RESTRICT' ? 'var(--danger-50, #fef2f2)' : 'transparent',
                                          fontWeight: mode === 'RESTRICT' ? 700 : 400,
                                          color: mode === 'RESTRICT' ? 'var(--danger-700, #b91c1c)' : 'var(--text-3)',
                                          cursor: 'pointer',
                                        }}
                                        title="Explicitly revoke/deny from this user"
                                      >
                                        - Deny
                                      </button>
                                    </div>
                                  )}
                                </td>

                                <td style={{ padding: '8px 12px', textAlign: 'center' }}>
                                  {effective ? (
                                    <Badge tone="success" dot>Allowed</Badge>
                                  ) : (
                                    <Badge tone="neutral">Denied</Badge>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Modal Footer */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, paddingTop: 8 }}>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<Save size={14} />}
              loading={saveMutation.isPending}
              disabled={!dirty || isSuperAdmin}
              onClick={() => saveMutation.mutate()}
            >
              Save Overrides
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
