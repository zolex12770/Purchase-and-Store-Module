/**
 * Security & authentication administration (p2-auth): password management and two-factor
 * authentication for every account.
 *
 *   Passwords   last change, reset owed, last reset, failed sign-ins, lockout, live sessions;
 *               temporary password, one-time reset link, force a change, revoke sessions, unlock.
 *   Two-factor  enrolment state, last verification, recovery codes left; reset, unlock.
 *
 * The server enforces every rule (user.view / user.edit; only a Super Admin acts on a Super
 * Admin; nobody on their own account) — hiding an action here is only a convenience. A temporary
 * password or reset link is shown once, in a dialog, and is gone when the dialog closes: the
 * server never stores or logs it, and there is no e-mail service to send it.
 */
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Link2, LogOut, Unlock, ShieldOff, UserCog, ShieldCheck, Lock } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { Badge, Banner, Button, ConfirmDialog, CopyButton, Modal, OverflowMenu, Tabs, type MenuAction } from '../../components/ui';
import { formatDateTime, relativeTime } from '../../lib/format';

interface PasswordRow {
  id: number; employeeId: string; employeeName: string; isActive: boolean; roles: string[];
  passwordChangedAt: string | null; mustChangePassword: boolean; passwordExpired: boolean;
  lastResetAt: string | null; failedLoginCount: number; lockedUntil: string | null;
  lastLoginAt: string | null; activeSessions: number; openResetLinks: number;
}
interface TwoFactorRow {
  id: number; employeeId: string; employeeName: string; isActive: boolean; roles: string[];
  enabled: boolean; method: string | null; enrolledAt: string | null; lastVerifiedAt: string | null;
  recoveryCodesRemaining: number; lockedUntil: string | null; required: boolean;
  enrollmentStatus: 'ENABLED' | 'PENDING' | 'REQUIRED' | 'NOT_ENROLLED';
}

type ActionKey = 'temporary-password' | 'reset-link' | 'force-password-change' | 'revoke-sessions' | 'unlock' | 'reset-2fa';

const ACTIONS: Record<ActionKey, { label: string; confirm: string; message: (name: string) => string; tone: 'danger' | 'primary' }> = {
  'temporary-password': {
    label: 'Generate temporary password', confirm: 'Generate',
    message: (n) => `A new random password replaces ${n}'s current one, every session they have is signed out, and they must choose their own password at the next sign-in. You will see the temporary password once.`,
    tone: 'danger',
  },
  'reset-link': {
    label: 'Create reset link', confirm: 'Create link',
    message: (n) => `Creates a one-time link (valid 30 minutes) with which ${n} sets a new password. Any earlier link stops working. You will see the link once; there is no e-mail service, so pass it on securely.`,
    tone: 'primary',
  },
  'force-password-change': {
    label: 'Require password change', confirm: 'Require change',
    message: (n) => `${n} will be stopped at their next request until they change their password.`,
    tone: 'primary',
  },
  'revoke-sessions': {
    label: 'Sign out everywhere', confirm: 'Sign out',
    message: (n) => `Every session of ${n} ends now, on every device. They can sign in again with their password.`,
    tone: 'danger',
  },
  unlock: {
    label: 'Unlock account', confirm: 'Unlock',
    message: (n) => `Clears ${n}'s failed sign-in count and any sign-in or two-factor lockout.`,
    tone: 'primary',
  },
  'reset-2fa': {
    label: 'Reset two-factor', confirm: 'Reset two-factor',
    message: (n) => `Removes ${n}'s authenticator and recovery codes. Until they enrol again, their password alone signs them in (or, if their role requires it, they must enrol at their next sign-in).`,
    tone: 'danger',
  },
};

interface Pending { action: ActionKey; id: number; name: string }
interface Revealed { kind: 'password' | 'link'; value: string; name: string; message: string; expiresAt?: string }

function useList<T>(path: string, key: string) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [sortBy, setSortBy] = useState<string | undefined>(undefined);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const query = qs({ search: search || undefined, page, pageSize, sortBy, sortDir });
  const list = useQuery({
    queryKey: ['admin-security', key, query],
    queryFn: () => api.getWithMeta<T[], PageMeta>(`${path}${query}`),
  });
  return { list, search, setSearch: (v: string) => { setSearch(v); setPage(1); }, setPage, setPageSize, sortBy, sortDir, setSort: (b: string, d: 'asc' | 'desc') => { setSortBy(b); setSortDir(d); } };
}

export default function SecurityAdmin() {
  const { user, can, isSuperAdmin } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  // The tab follows ?tab= so the sidebar's "Password Management" and "Security & authentication"
  // entries open their own tab (and a reload or shared link keeps it).
  const [params, setParams] = useSearchParams();
  const tab: 'passwords' | 'two-factor' = params.get('tab') === 'two-factor' ? 'two-factor' : 'passwords';
  const setTab = (k: 'passwords' | 'two-factor') => { const p = new URLSearchParams(params); p.set('tab', k); setParams(p, { replace: true }); };
  const [pending, setPending] = useState<Pending | null>(null);
  const [revealed, setRevealed] = useState<Revealed | null>(null);

  const passwords = useList<PasswordRow>('/admin/security/passwords', 'passwords');
  const twoFactor = useList<TwoFactorRow>('/admin/security/two-factor', 'two-factor');
  const canEdit = can('user.edit');

  const run = useMutation({
    mutationFn: (p: Pending) => api.post<Record<string, unknown> & { message: string }>(`/admin/security/users/${p.id}/${p.action}`),
    onSuccess: (res, p) => {
      setPending(null);
      void qc.invalidateQueries({ queryKey: ['admin-security'] });
      if (p.action === 'temporary-password' && typeof res.temporaryPassword === 'string') {
        setRevealed({ kind: 'password', value: res.temporaryPassword, name: p.name, message: res.message });
      } else if (p.action === 'reset-link' && typeof res.resetUrl === 'string') {
        setRevealed({ kind: 'link', value: res.resetUrl, name: p.name, message: res.message, expiresAt: res.expiresAt as string });
      } else {
        toast.success(ACTIONS[p.action].label, res.message);
      }
    },
    onError: (err) => { setPending(null); toast.fromError(err); },
  });

  /** What the viewer may do to this account (the server checks again). */
  const mayAct = (row: { id: number; roles: string[] }) =>
    canEdit && row.id !== Number(user?.id) && (isSuperAdmin || !row.roles.includes('SUPER_ADMIN'));

  const menu = (row: { id: number; employeeName: string; roles: string[] }, keys: ActionKey[]): MenuAction[] =>
    keys.map((k) => ({
      key: k,
      label: ACTIONS[k].label,
      icon: { 'temporary-password': <KeyRound size={14} />, 'reset-link': <Link2 size={14} />, 'force-password-change': <UserCog size={14} />,
        'revoke-sessions': <LogOut size={14} />, unlock: <Unlock size={14} />, 'reset-2fa': <ShieldOff size={14} /> }[k],
      destructive: ACTIONS[k].tone === 'danger',
      onClick: () => setPending({ action: k, id: row.id, name: row.employeeName }),
    }));

  const actionCell = (row: PasswordRow | TwoFactorRow, keys: ActionKey[]) => {
    if (row.id === Number(user?.id)) return <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>You — use My security</span>;
    if (!mayAct(row)) return <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }} title="Only a Super Admin can change a Super Admin account.">—</span>;
    return <OverflowMenu items={menu(row, keys)} label={`Actions for ${row.employeeName}`} />;
  };

  const passwordColumns: Column<PasswordRow>[] = [
    { key: 'employeeId', header: 'User ID', sortKey: 'employeeId', render: (r) => <span style={{ fontFamily: 'var(--font-mono)' }}>{r.employeeId}</span> },
    { key: 'employeeName', header: 'Employee name', sortKey: 'employeeName', render: (r) => r.employeeName },
    {
      key: 'status', header: 'Account status',
      render: (r) => (
        <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          {r.isActive ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>}
          {r.lockedUntil && <Badge tone="danger" icon={<Lock size={11} />}>Locked</Badge>}
        </span>
      ),
    },
    { key: 'passwordChangedAt', header: 'Password last changed', sortKey: 'passwordChangedAt', render: (r) => (r.passwordChangedAt ? <span title={formatDateTime(r.passwordChangedAt)}>{relativeTime(r.passwordChangedAt)}</span> : <span style={{ color: 'var(--text-3)' }}>Never recorded</span>) },
    {
      key: 'reset', header: 'Reset required',
      render: (r) => (r.mustChangePassword ? <Badge tone="warning">Change owed</Badge> : r.passwordExpired ? <Badge tone="warning">Expired</Badge> : <span style={{ color: 'var(--text-3)' }}>No</span>),
    },
    { key: 'lastResetAt', header: 'Last reset', render: (r) => (r.lastResetAt ? formatDateTime(r.lastResetAt) : '—') },
    { key: 'failed', header: 'Failed sign-ins', align: 'right', render: (r) => r.failedLoginCount },
    { key: 'lockedUntil', header: 'Locked until', render: (r) => (r.lockedUntil ? formatDateTime(r.lockedUntil) : '—'), optional: true },
    { key: 'sessions', header: 'Active sessions', align: 'right', render: (r) => r.activeSessions },
    { key: 'lastLoginAt', header: 'Last sign-in', sortKey: 'lastLoginAt', render: (r) => (r.lastLoginAt ? relativeTime(r.lastLoginAt) : '—'), optional: true },
    {
      key: 'actions', header: '', locked: true, align: 'right',
      render: (r) => actionCell(r, ['temporary-password', 'reset-link', 'force-password-change', 'revoke-sessions', 'unlock']),
    },
  ];

  const enrollment = (r: TwoFactorRow) => {
    switch (r.enrollmentStatus) {
      case 'ENABLED': return <Badge tone="success" icon={<ShieldCheck size={11} />}>Enabled</Badge>;
      case 'PENDING': return <Badge tone="info">Set-up started</Badge>;
      case 'REQUIRED': return <Badge tone="danger">Required — not enrolled</Badge>;
      default: return <Badge tone="neutral">Not enrolled</Badge>;
    }
  };

  const twoFactorColumns: Column<TwoFactorRow>[] = [
    { key: 'employeeId', header: 'User ID', sortKey: 'employeeId', render: (r) => <span style={{ fontFamily: 'var(--font-mono)' }}>{r.employeeId}</span> },
    { key: 'employeeName', header: 'Employee name', sortKey: 'employeeName', render: (r) => r.employeeName },
    { key: 'roles', header: 'Roles', render: (r) => r.roles.map((x) => x.replace(/_/g, ' ').toLowerCase()).join(', ') || '—', optional: true },
    { key: 'status', header: 'Enrollment status', render: enrollment },
    { key: 'method', header: 'Method', render: (r) => (r.method === 'TOTP' ? 'Authenticator app' : '—') },
    { key: 'lastVerifiedAt', header: 'Last verified', render: (r) => (r.lastVerifiedAt ? formatDateTime(r.lastVerifiedAt) : '—') },
    {
      key: 'codes', header: 'Recovery codes left', align: 'right',
      render: (r) => (r.enabled ? <span style={{ color: r.recoveryCodesRemaining <= 2 ? 'var(--danger-700)' : undefined }}>{r.recoveryCodesRemaining}</span> : '—'),
    },
    { key: 'lockedUntil', header: 'Locked until', render: (r) => (r.lockedUntil ? formatDateTime(r.lockedUntil) : '—') },
    { key: 'actions', header: '', locked: true, align: 'right', render: (r) => actionCell(r, ['reset-2fa', 'unlock']) },
  ];

  const twoFactorSummary = (twoFactor.list.data?.meta as { summary?: { enabled: number; activeUsers: number }; policy?: { requiredRoles: string[] } } | undefined);

  return (
    <div className="stack" style={{ gap: 'var(--space-5)' }}>
      <PageHeader
        title="Security & authentication"
        subtitle="Password management, sessions and two-factor authentication for every account."
      />
      {!canEdit && <Banner>You can see this information; changing it needs the user.edit permission.</Banner>}
      <Tabs
        tabs={[
          { key: 'passwords', label: 'Password management', icon: <KeyRound size={14} /> },
          { key: 'two-factor', label: 'Two-factor authentication', icon: <ShieldCheck size={14} />, count: twoFactorSummary?.summary ? `${twoFactorSummary.summary.enabled}/${twoFactorSummary.summary.activeUsers}` : undefined },
        ]}
        active={tab}
        onChange={(k) => setTab(k as 'passwords' | 'two-factor')}
        ariaLabel="Security sections"
      />
      {tab === 'two-factor' && twoFactorSummary?.policy && (
        <Banner>
          {twoFactorSummary.policy.requiredRoles.length > 0
            ? <>Two-factor authentication is required for: <strong>{twoFactorSummary.policy.requiredRoles.join(', ')}</strong> (setting auth.2fa_required_roles).</>
            : <>Two-factor authentication is optional for every role (setting auth.2fa_required_roles is empty).</>}
        </Banner>
      )}
      {tab === 'passwords' ? (
        <DataTable<PasswordRow>
          columns={passwordColumns}
          rows={passwords.list.data?.data ?? []}
          rowKey={(r) => r.id}
          loading={passwords.list.isLoading}
          error={passwords.list.error}
          onRetry={() => void passwords.list.refetch()}
          storageKey="admin-security-passwords"
          search={passwords.search}
          onSearchChange={passwords.setSearch}
          searchPlaceholder="Search name or user ID…"
          sortBy={passwords.sortBy}
          sortDir={passwords.sortDir}
          onSortChange={passwords.setSort}
          meta={passwords.list.data?.meta}
          onPageChange={passwords.setPage}
          onPageSizeChange={(n) => { passwords.setPageSize(n); passwords.setPage(1); }}
          emptyTitle="No accounts match"
        />
      ) : (
        <DataTable<TwoFactorRow>
          columns={twoFactorColumns}
          rows={twoFactor.list.data?.data ?? []}
          rowKey={(r) => r.id}
          loading={twoFactor.list.isLoading}
          error={twoFactor.list.error}
          onRetry={() => void twoFactor.list.refetch()}
          storageKey="admin-security-2fa"
          search={twoFactor.search}
          onSearchChange={twoFactor.setSearch}
          searchPlaceholder="Search name or user ID…"
          sortBy={twoFactor.sortBy}
          sortDir={twoFactor.sortDir}
          onSortChange={twoFactor.setSort}
          meta={twoFactor.list.data?.meta}
          onPageChange={twoFactor.setPage}
          onPageSizeChange={(n) => { twoFactor.setPageSize(n); twoFactor.setPage(1); }}
          emptyTitle="No accounts match"
        />
      )}

      <ConfirmDialog
        open={Boolean(pending)}
        onClose={() => { if (!run.isPending) setPending(null); }}
        onConfirm={() => { if (pending) run.mutate(pending); }}
        title={pending ? `${ACTIONS[pending.action].label}?` : ''}
        message={pending ? ACTIONS[pending.action].message(pending.name) : ''}
        confirmLabel={pending ? ACTIONS[pending.action].confirm : 'Confirm'}
        variant={pending && ACTIONS[pending.action].tone === 'primary' ? 'primary' : 'danger'}
        loading={run.isPending}
      />

      <Modal
        open={Boolean(revealed)}
        onClose={() => setRevealed(null)}
        closeOnOverlay={false}
        size="md"
        role="alertdialog"
        title={revealed?.kind === 'password' ? `Temporary password for ${revealed.name}` : `Reset link for ${revealed?.name ?? ''}`}
        subtitle="Shown only now. Closing this dialog removes it from the screen; it cannot be shown again."
        footer={<Button variant="primary" onClick={() => setRevealed(null)}>I have passed it on — close</Button>}
      >
        {revealed && (
          <div className="stack" style={{ gap: 'var(--space-3)' }}>
            <div
              style={{
                fontFamily: 'var(--font-mono)', fontSize: revealed.kind === 'password' ? 'var(--fs-18, 18px)' : 'var(--fs-13, 13px)',
                padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 6, wordBreak: 'break-all', userSelect: 'all',
              }}
              aria-label={revealed.kind === 'password' ? 'Temporary password' : 'Reset link'}
            >
              {revealed.value}
            </div>
            <div><CopyButton value={revealed.value} label={revealed.kind === 'password' ? 'Copy password' : 'Copy link'} /></div>
            <Banner tone="warning">
              {revealed.message}
              {revealed.expiresAt ? ` It expires at ${formatDateTime(revealed.expiresAt)}.` : ''}
            </Banner>
          </div>
        )}
      </Modal>
    </div>
  );
}
