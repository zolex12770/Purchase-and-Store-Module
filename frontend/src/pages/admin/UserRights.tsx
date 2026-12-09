/**
 * User-wise Rights & Access — dashboard of every Purchase & Store user (package p2-rbac).
 *
 * One row per user: roles, direct grants, restrictions, the effective permission count the
 * backend enforces, last sign-in and 2FA. Opens the per-user matrix; "Assign roles" per row.
 * Excel and PDF exports carry no password, hash or secret (the API selects named columns).
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Download, FileText, UserCog, ShieldCheck, Lock } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useFilters } from '../../lib/useFilters';
import { useLookupOptions } from '../../lib/masters';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { Button, Select, Badge } from '../../components/ui';
import { StatTile } from '../../components/KpiCard';
import { relativeTime, text, count } from '../../lib/format';
import {
  AssignRolesDialog, RoleChips, RIGHTS_BASE,
  type RightsRow, type RightsTotals, type AssignableRole,
} from './userRightsShared';

const codeList = (codes: string[], tone: 'info' | 'danger') => (codes.length === 0
  ? <span className="cell-muted">—</span>
  : (
    <span title={codes.join(', ')}>
      <Badge tone={tone} plain>{codes.length}</Badge>{' '}
      <span className="mono cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
        {codes.slice(0, 2).join(', ')}{codes.length > 2 ? ` +${codes.length - 2}` : ''}
      </span>
    </span>
  ));

export default function UserRights() {
  const { can, user: me, isSuperAdmin } = useAuth();
  const navigate = useNavigate();
  const download = useDownload();
  const { filters, setFilters } = useFilters();
  const { options: departments } = useLookupOptions('DEPARTMENT');
  const [assigning, setAssigning] = useState<RightsRow | null>(null);

  const query = qs({
    page: filters.page, pageSize: filters.pageSize, search: filters.search,
    sortBy: filters.sortBy, sortDir: filters.sortDir,
    departmentId: filters.departmentId, roleId: filters.roleId,
    status: filters.accountStatus, twoFactor: filters.twoFactor, overrides: filters.overrides,
  });
  const exportQuery = query.replace(/(^\?|&)(page|pageSize)=[^&]*/g, '').replace(/^&/, '?');

  const list = useQuery({
    queryKey: ['user-rights', 'list', query],
    queryFn: () => api.getWithMeta<RightsRow[], PageMeta & { totals?: RightsTotals }>(`${RIGHTS_BASE}${query}`),
  });
  const roles = useQuery({
    queryKey: ['user-rights', 'roles'],
    queryFn: () => api.get<AssignableRole[]>(`${RIGHTS_BASE}/roles`),
  });

  const totals = list.data?.meta.totals;
  const mayEdit = can('user.edit');
  const exportFile = (format: 'xlsx' | 'pdf') => {
    const sep = exportQuery ? '&' : '?';
    void download(`${RIGHTS_BASE}/export${exportQuery}${sep}format=${format}`, `user-rights.${format}`);
  };

  const columns: Column<RightsRow>[] = [
    { key: 'id', header: 'User ID', sortKey: 'id', align: 'right', render: (u) => <span className="num mono">{u.id}</span> },
    {
      key: 'name', header: 'Employee Name', sortKey: 'employeeName', locked: true,
      render: (u) => (
        <div style={{ minWidth: 0 }}>
          <div className="cell-strong truncate">{u.employeeName}{u.isSuperAdmin && <> <ShieldCheck size={12} style={{ color: 'var(--danger-600)' }} aria-label="Super Admin" /></>}</div>
          {u.email && <div className="cell-muted truncate" style={{ fontSize: 'var(--text-2xs)' }}>{u.email}</div>}
        </div>
      ),
    },
    { key: 'username', header: 'Username', sortKey: 'employeeId', render: (u) => <span className="mono">{u.employeeId}</span> },
    { key: 'department', header: 'Department', sortKey: 'department', render: (u) => text(u.departmentName) },
    { key: 'designation', header: 'Designation', sortKey: 'designation', optional: true, render: (u) => text(u.designation) },
    {
      key: 'status', header: 'Account Status', align: 'center',
      render: (u) => {
        const locked = u.lockedUntil && new Date(u.lockedUntil) > new Date();
        return (
          <div className="row" style={{ gap: 3, justifyContent: 'center', flexWrap: 'wrap' }}>
            <Badge tone={u.isActive ? 'success' : 'neutral'}>{u.isActive ? 'Active' : 'Inactive'}</Badge>
            {locked && <Badge tone="danger">Locked</Badge>}
          </div>
        );
      },
    },
    { key: 'roles', header: 'Assigned Role(s)', render: (u) => <RoleChips roles={u.roles} /> },
    { key: 'grants', header: 'Direct Permissions', render: (u) => codeList(u.grants, 'info') },
    { key: 'denies', header: 'Restricted Permissions', render: (u) => codeList(u.denies, 'danger') },
    {
      key: 'effective', header: 'Effective Permissions', align: 'right',
      render: (u) => (u.isSuperAdmin
        ? <Badge tone="danger" plain title="A Super Admin holds every permission">All ({u.effectiveCount})</Badge>
        : <span className="num">{count(u.effectiveCount)}</span>),
    },
    {
      key: 'lastLogin', header: 'Last Login', sortKey: 'lastLoginAt', align: 'right',
      render: (u) => <span className="cell-muted">{u.lastLoginAt ? relativeTime(u.lastLoginAt) : 'Never'}</span>,
    },
    {
      key: 'twoFactor', header: '2FA Status', align: 'center',
      render: (u) => <Badge tone={u.twoFactorEnabled ? 'success' : 'neutral'} plain>{u.twoFactorEnabled ? 'Enabled' : 'Disabled'}</Badge>,
    },
    {
      key: 'actions', header: 'Actions', align: 'right', locked: true, width: '150px',
      render: (u) => {
        const self = me?.id === u.id;
        const protectedSa = u.isSuperAdmin && !isSuperAdmin;
        return (
          <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
            <Button variant="ghost" size="sm" title="Open this user's rights" aria-label={`Open rights of ${u.employeeName}`}
                    onClick={() => navigate(`/admin/user-rights/${u.id}`)}>
              <ShieldCheck size={13} />
            </Button>
            {mayEdit && (self || protectedSa ? (
              <span className="row" style={{ color: 'var(--text-muted)', padding: '0 6px' }}
                    title={self ? 'You cannot change your own roles.' : 'Only a Super Admin can change a Super Admin account.'}>
                <Lock size={13} />
              </span>
            ) : (
              <Button variant="secondary" size="sm" icon={<UserCog size={13} />} onClick={() => setAssigning(u)}>
                Assign role
              </Button>
            ))}
          </div>
        );
      },
    },
  ];

  return (
    <>
      <PageHeader
        title="User-wise Rights & Access"
        subtitle="Every user's roles, direct grants, restrictions and the effective rights the server enforces"
        breadcrumbs={[{ label: 'Admin' }, { label: 'User-wise Rights & Access' }]}
        actions={can('user.export') ? (
          <>
            <Button variant="secondary" size="sm" icon={<Download size={13} />} onClick={() => exportFile('xlsx')}>Excel</Button>
            <Button variant="secondary" size="sm" icon={<FileText size={13} />} onClick={() => exportFile('pdf')}>PDF</Button>
          </>
        ) : undefined}
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
        <StatTile label="Users" value={totals ? count(totals.totalUsers) : null} loading={list.isLoading} />
        <StatTile label="Active" value={totals ? count(totals.activeUsers) : null} tone="success" loading={list.isLoading}
                  onClick={() => setFilters({ accountStatus: 'active' })} selected={filters.accountStatus === 'active'} />
        <StatTile label="Inactive" value={totals ? count(totals.inactiveUsers) : null} loading={list.isLoading}
                  onClick={() => setFilters({ accountStatus: 'inactive' })} selected={filters.accountStatus === 'inactive'} />
        <StatTile label="Super Admins" value={totals ? count(totals.superAdmins) : null} tone="danger" loading={list.isLoading} />
        <StatTile label="With overrides" value={totals ? count(totals.usersWithOverrides) : null} tone="info" loading={list.isLoading}
                  onClick={() => setFilters({ overrides: 'any' })} selected={filters.overrides === 'any'} />
        <StatTile label="2FA enabled" value={totals ? count(totals.twoFactorEnabled) : null} tone="warning" loading={list.isLoading} />
      </div>

      <DataTable
        columns={columns}
        rows={list.data?.data ?? []}
        rowKey={(u) => u.id}
        loading={list.isLoading}
        error={list.error}
        onRetry={() => void list.refetch()}
        storageKey="user-rights"
        search={filters.search as string}
        onSearchChange={(v) => setFilters({ search: v || undefined })}
        searchPlaceholder="Search name, username or email…"
        sortBy={filters.sortBy as string}
        sortDir={filters.sortDir as 'asc' | 'desc'}
        onSortChange={(sortBy, sortDir) => setFilters({ sortBy, sortDir })}
        meta={list.data?.meta}
        onPageChange={(p) => setFilters({ page: p }, { resetPage: false })}
        onPageSizeChange={(pageSize) => setFilters({ pageSize })}
        onRowClick={(u) => navigate(`/admin/user-rights/${u.id}`)}
        emptyTitle="No users match these filters"
        toolbar={
          <>
            <Select className="input-sm" style={{ width: 160, height: 30 }} aria-label="Department filter"
                    value={(filters.departmentId as string[] | undefined)?.[0] ?? ''}
                    onChange={(e) => setFilters({ departmentId: e.target.value ? [e.target.value] : undefined })}>
              <option value="">All departments</option>
              {departments.map((d) => <option key={d.value} value={d.value}>{d.label}</option>)}
            </Select>
            <Select className="input-sm" style={{ width: 150, height: 30 }} aria-label="Role filter"
                    value={(filters.roleId as string | string[] | undefined)?.toString().split(',')[0] ?? ''}
                    onChange={(e) => setFilters({ roleId: e.target.value || undefined })}>
              <option value="">All roles</option>
              {(roles.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </Select>
            <Select className="input-sm" style={{ width: 120, height: 30 }} aria-label="Status filter"
                    value={(filters.accountStatus as string) ?? ''}
                    onChange={(e) => setFilters({ accountStatus: e.target.value || undefined })}>
              <option value="">All status</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </Select>
            <Select className="input-sm" style={{ width: 130, height: 30 }} aria-label="2FA filter"
                    value={(filters.twoFactor as string) ?? ''}
                    onChange={(e) => setFilters({ twoFactor: e.target.value || undefined })}>
              <option value="">2FA: any</option>
              <option value="enabled">2FA enabled</option>
              <option value="disabled">2FA disabled</option>
            </Select>
            <Select className="input-sm" style={{ width: 150, height: 30 }} aria-label="Override filter"
                    value={(filters.overrides as string) ?? ''}
                    onChange={(e) => setFilters({ overrides: e.target.value || undefined })}>
              <option value="">Overrides: any</option>
              <option value="any">With overrides</option>
              <option value="grants">With direct grants</option>
              <option value="denies">With restrictions</option>
            </Select>
          </>
        }
      />

      <AssignRolesDialog user={assigning} open={assigning !== null} onClose={() => setAssigning(null)} />
    </>
  );
}
