import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ShieldCheck, ShieldAlert, KeyRound, UserX, AlertTriangle,
  RefreshCw, LogOut, CheckCircle2, Lock, Monitor,
} from 'lucide-react';
import { api } from '../../lib/api';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import {
  Card, CardBody, CardHeader, Badge, Button, Input, LoadingBlock, EmptyState,
} from '../../components/ui';
import { formatDateTime, relativeTime } from '../../lib/format';

interface SessionItem {
  id: number;
  user_id: number;
  employee_id: string;
  employee_name: string;
  designation: string;
  issued_at: string;
  expires_at: string;
  ip_address: string | null;
  user_agent: string | null;
}

interface LockedUser {
  id: number;
  employee_id: string;
  employee_name: string;
  failed_login_count: number;
  locked_until: string;
}

interface FailedLoginLog {
  id: number;
  actor_employee_id: string | null;
  actor_name: string | null;
  ip_address: string | null;
  user_agent: string | null;
  message: string | null;
  created_at: string;
}

interface SecurityOverview {
  policy: {
    minLength: number;
    maxLength: number;
    requireUpper: boolean;
    requireLower: boolean;
    requireDigit: boolean;
    requireSpecial: boolean;
    maxFailedLogins: number;
    lockoutMinutes: number;
    accessTokenTtl: string;
    refreshTokenDays: number;
    bcryptRounds: number;
  };
  stats: {
    activeSessions: number;
    lockedAccounts: number;
    failedLogins24h: number;
  };
  lockedUsers: LockedUser[];
  recentFailedLogins: FailedLoginLog[];
}

export default function SecurityPage() {
  const toast = useToast();
  const qc = useQueryClient();
  const [activeTab, setActiveTab] = useState<'sessions' | 'policy' | 'locked' | 'failed'>('sessions');
  const [search, setSearch] = useState('');
  const [revokingId, setRevokingId] = useState<number | null>(null);

  // Load active sessions
  const sessions = useQuery({
    queryKey: ['admin', 'sessions'],
    queryFn: () => api.get<SessionItem[]>('/users/sessions/all'),
  });

  // Load security overview
  const security = useQuery({
    queryKey: ['admin', 'security-overview'],
    queryFn: () => api.get<SecurityOverview>('/users/security/overview'),
  });

  // Revoke session mutation
  const revokeMutation = useMutation({
    mutationFn: (sessionId: number) => api.post<{ success: boolean; message: string }>(`/users/sessions/${sessionId}/revoke`, {}),
    onSuccess: () => {
      toast.success('Session revoked', 'The user session has been terminated immediately.');
      qc.invalidateQueries({ queryKey: ['admin', 'sessions'] });
      qc.invalidateQueries({ queryKey: ['admin', 'security-overview'] });
      setRevokingId(null);
    },
    onError: (err: any) => {
      toast.error('Revocation failed', err.message || 'Unable to revoke session.');
      setRevokingId(null);
    },
  });

  const sessionList = useMemo(() => {
    const list = Array.isArray(sessions.data) ? sessions.data : [];
    if (!search.trim()) return list;
    const term = search.toLowerCase();
    return list.filter(
      (s) =>
        s.employee_id?.toLowerCase().includes(term) ||
        s.employee_name?.toLowerCase().includes(term) ||
        s.designation?.toLowerCase().includes(term) ||
        s.ip_address?.toLowerCase().includes(term) ||
        s.user_agent?.toLowerCase().includes(term),
    );
  }, [sessions.data, search]);

  const handleRevoke = (sessionId: number, employee: string) => {
    if (window.confirm(`Revoke active session for ${employee}? The user will be required to re-authenticate.`)) {
      setRevokingId(sessionId);
      revokeMutation.mutate(sessionId);
    }
  };

  const handleRefresh = () => {
    sessions.refetch();
    security.refetch();
  };

  return (
    <>
      <PageHeader
        title="Security & Authentication"
        subtitle="Enterprise access security, authentication policies, active user sessions and threat monitoring"
        breadcrumbs={[{ label: 'Admin', to: '/admin/users' }, { label: 'Security & Auth' }]}
        actions={
          <Button
            variant="secondary"
            icon={<RefreshCw size={14} className={sessions.isFetching || security.isFetching ? 'animate-spin' : ''} />}
            onClick={handleRefresh}
          >
            Refresh
          </Button>
        }
      />

      {/* KPI Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: 'var(--space-4)',
          marginBottom: 'var(--space-6)',
        }}
      >
        <Card>
          <CardBody style={{ padding: 'var(--space-4)' }}>
            <div className="row items-center justify-between" style={{ marginBottom: 'var(--space-2)' }}>
              <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 600, textTransform: 'uppercase' }}>
                Active Sessions
              </span>
              <Monitor size={18} style={{ color: 'var(--brand-teal)' }} />
            </div>
            <div style={{ fontSize: 'var(--fs-28)', fontWeight: 700, color: 'var(--text-1)' }}>
              {security.data?.stats?.activeSessions ?? (Array.isArray(sessions.data) ? sessions.data.length : 0)}
            </div>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', marginTop: 4 }}>
              Active bearer refresh tokens
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardBody style={{ padding: 'var(--space-4)' }}>
            <div className="row items-center justify-between" style={{ marginBottom: 'var(--space-2)' }}>
              <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 600, textTransform: 'uppercase' }}>
                Locked Accounts
              </span>
              <UserX size={18} style={{ color: (security.data?.stats?.lockedAccounts ?? 0) > 0 ? 'var(--status-danger)' : 'var(--text-3)' }} />
            </div>
            <div
              style={{
                fontSize: 'var(--fs-28)',
                fontWeight: 700,
                color: (security.data?.stats?.lockedAccounts ?? 0) > 0 ? 'var(--status-danger)' : 'var(--text-1)',
              }}
            >
              {security.data?.stats?.lockedAccounts ?? 0}
            </div>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', marginTop: 4 }}>
              Repeated failed logins ({security.data?.policy?.maxFailedLogins ?? 5} max)
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardBody style={{ padding: 'var(--space-4)' }}>
            <div className="row items-center justify-between" style={{ marginBottom: 'var(--space-2)' }}>
              <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 600, textTransform: 'uppercase' }}>
                Failed Logins (24h)
              </span>
              <AlertTriangle size={18} style={{ color: (security.data?.stats?.failedLogins24h ?? 0) > 0 ? 'var(--status-warning)' : 'var(--text-3)' }} />
            </div>
            <div style={{ fontSize: 'var(--fs-28)', fontWeight: 700, color: 'var(--text-1)' }}>
              {security.data?.stats?.failedLogins24h ?? 0}
            </div>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', marginTop: 4 }}>
              Recorded in audit log
            </div>
          </CardBody>
        </Card>

        <Card>
          <CardBody style={{ padding: 'var(--space-4)' }}>
            <div className="row items-center justify-between" style={{ marginBottom: 'var(--space-2)' }}>
              <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontWeight: 600, textTransform: 'uppercase' }}>
                Hashing & Session Security
              </span>
              <ShieldCheck size={18} style={{ color: 'var(--status-success)' }} />
            </div>
            <div style={{ fontSize: 'var(--fs-16)', fontWeight: 700, color: 'var(--text-1)', marginTop: 4 }}>
              Bcrypt ({security.data?.policy?.bcryptRounds ?? 12} Rounds)
            </div>
            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', marginTop: 4 }}>
              JWT Access: {security.data?.policy?.accessTokenTtl ?? '8h'} • Refresh: {security.data?.policy?.refreshTokenDays ?? 30}d
            </div>
          </CardBody>
        </Card>
      </div>

      {/* Tabs */}
      <div className="row" style={{ gap: 'var(--space-2)', flexWrap: 'wrap', marginBottom: 'var(--space-4)', borderBottom: '1px solid var(--border-subtle)', paddingBottom: 'var(--space-2)' }}>
        <Button
          variant={activeTab === 'sessions' ? 'primary' : 'ghost'}
          icon={<Monitor size={14} />}
          onClick={() => setActiveTab('sessions')}
        >
          Active Sessions ({sessionList.length})
        </Button>
        <Button
          variant={activeTab === 'policy' ? 'primary' : 'ghost'}
          icon={<KeyRound size={14} />}
          onClick={() => setActiveTab('policy')}
        >
          Password & Auth Policy
        </Button>
        <Button
          variant={activeTab === 'locked' ? 'primary' : 'ghost'}
          icon={<Lock size={14} />}
          onClick={() => setActiveTab('locked')}
        >
          Locked Accounts ({security.data?.lockedUsers?.length ?? 0})
        </Button>
        <Button
          variant={activeTab === 'failed' ? 'primary' : 'ghost'}
          icon={<ShieldAlert size={14} />}
          onClick={() => setActiveTab('failed')}
        >
          Recent Failed Logins ({security.data?.recentFailedLogins?.length ?? 0})
        </Button>
      </div>

      {/* Tab: Active Sessions */}
      {activeTab === 'sessions' && (
        <Card>
          <CardHeader
            title="Live User Sessions"
            subtitle="All active user authentication sessions across ZOLEX Smart ERP. Terminating a session revokes the refresh token immediately."
            actions={
              <div style={{ width: 280 }}>
                <Input
                  placeholder="Filter by employee, IP, agent…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            }
          />
          <CardBody style={{ padding: 0 }}>
            {sessions.isLoading ? (
              <LoadingBlock label="Loading active sessions…" />
            ) : sessionList.length === 0 ? (
              <div style={{ padding: 'var(--space-6)' }}>
                <EmptyState
                  icon={<Monitor />}
                  title="No active sessions found"
                  message={search ? 'No sessions match your search query.' : 'There are currently no active sessions.'}
                />
              </div>
            ) : (
              <div className="table-responsive">
                <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ background: 'var(--bg-subtle)', borderBottom: '1px solid var(--border-subtle)' }}>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>User</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Designation</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>IP Address</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Client / Browser</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Issued</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Expires</th>
                      <th style={{ padding: '10px 14px', textAlign: 'right', fontSize: 'var(--fs-12)' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessionList.map((s) => (
                      <tr key={s.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                        <td style={{ padding: '12px 14px' }}>
                          <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>{s.employee_name}</div>
                          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                            {s.employee_id}
                          </div>
                        </td>
                        <td style={{ padding: '12px 14px', color: 'var(--text-2)', fontSize: 'var(--fs-13)' }}>
                          {s.designation || '—'}
                        </td>
                        <td style={{ padding: '12px 14px', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-12)' }}>
                          {s.ip_address || '—'}
                        </td>
                        <td style={{ padding: '12px 14px', fontSize: 'var(--fs-12)', color: 'var(--text-3)', maxWidth: 280 }} title={s.user_agent || ''}>
                          <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {s.user_agent || 'Unknown Client'}
                          </div>
                        </td>
                        <td style={{ padding: '12px 14px', fontSize: 'var(--fs-12)', color: 'var(--text-2)' }}>
                          {formatDateTime(s.issued_at)}
                        </td>
                        <td style={{ padding: '12px 14px', fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                          {relativeTime(s.expires_at)}
                        </td>
                        <td style={{ padding: '12px 14px', textAlign: 'right' }}>
                          <Button
                            variant="danger"
                            size="sm"
                            icon={<LogOut size={13} />}
                            disabled={revokingId === s.id}
                            onClick={() => handleRevoke(s.id, `${s.employee_name} (${s.employee_id})`)}
                          >
                            {revokingId === s.id ? 'Revoking…' : 'Revoke'}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* Tab: Security & Password Policy */}
      {activeTab === 'policy' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(360px, 100%), 1fr))', gap: 'var(--space-4)' }}>
          <Card>
            <CardHeader
              title="Password Complexity Policy"
              subtitle="Enforced on all user creations, resets and password updates"
            />
            <CardBody>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Minimum Password Length</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Prevents weak short passwords</div>
                  </div>
                  <Badge tone="neutral">8 characters</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Maximum Password Length</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Bcrypt maximum buffer safety</div>
                  </div>
                  <Badge tone="neutral">128 characters</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Character Requirements</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Must include lowercase, uppercase, digit and special symbol</div>
                  </div>
                  <Badge tone="success">All 4 Required</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Employee ID Isolation</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Password cannot contain employee ID or sign-in username</div>
                  </div>
                  <Badge tone="success">Enforced</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Compromised Password Checking</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Verified against known published breach SHA-256 hashes</div>
                  </div>
                  <Badge tone="success">Active</Badge>
                </div>
              </div>
            </CardBody>
          </Card>

          <Card>
            <CardHeader
              title="Brute-Force & Lockout Controls"
              subtitle="Automatic account lockouts and rate limiting protections"
            />
            <CardBody>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3)' }}>
                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Max Failed Login Attempts</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Consecutive incorrect passwords before temporary lockout</div>
                  </div>
                  <Badge tone="warning">{security.data?.policy?.maxFailedLogins ?? 5} attempts</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Account Lockout Duration</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Time account remains locked after exceeding failure limit</div>
                  </div>
                  <Badge tone="neutral">{security.data?.policy?.lockoutMinutes ?? 15} minutes</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>IP Sign-In Rate Limiting</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Max authentication requests per IP address</div>
                  </div>
                  <Badge tone="neutral">20 req / 15 min</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Access Token Expiration</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>In-memory short-lived JWT validity</div>
                  </div>
                  <Badge tone="neutral">{security.data?.policy?.accessTokenTtl ?? '8h'}</Badge>
                </div>

                <div className="row items-center justify-between" style={{ padding: '8px 0', borderBottom: '1px solid var(--border-subtle)' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>Refresh Token Expiration</div>
                    <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>HttpOnly secure cookie persistence</div>
                  </div>
                  <Badge tone="neutral">{security.data?.policy?.refreshTokenDays ?? 30} days</Badge>
                </div>
              </div>
            </CardBody>
          </Card>
        </div>
      )}

      {/* Tab: Locked Accounts */}
      {activeTab === 'locked' && (
        <Card>
          <CardHeader
            title="Temporarily Locked User Accounts"
            subtitle="Accounts locked due to repeated incorrect password attempts. Lock automatically expires after the duration."
          />
          <CardBody style={{ padding: 0 }}>
            {security.isLoading ? (
              <LoadingBlock label="Checking locked accounts…" />
            ) : (security.data?.lockedUsers?.length ?? 0) === 0 ? (
              <div style={{ padding: 'var(--space-6)' }}>
                <EmptyState
                  icon={<CheckCircle2 style={{ color: 'var(--status-success)' }} />}
                  title="No locked accounts"
                  message="All active user accounts are currently unlocked and eligible to authenticate."
                />
              </div>
            ) : (
              <div className="table-responsive">
                <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ background: 'var(--bg-subtle)', borderBottom: '1px solid var(--border-subtle)' }}>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Employee</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Failed Attempts</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Locked Until</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Time Remaining</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(security.data?.lockedUsers ?? []).map((u) => (
                      <tr key={u.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                        <td style={{ padding: '12px 14px' }}>
                          <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>{u.employee_name}</div>
                          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                            {u.employee_id}
                          </div>
                        </td>
                        <td style={{ padding: '12px 14px' }}>
                          <Badge tone="danger">{u.failed_login_count} failures</Badge>
                        </td>
                        <td style={{ padding: '12px 14px', fontSize: 'var(--fs-12)' }}>
                          {formatDateTime(u.locked_until)}
                        </td>
                        <td style={{ padding: '12px 14px', fontSize: 'var(--fs-12)', color: 'var(--status-danger)' }}>
                          {relativeTime(u.locked_until)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* Tab: Recent Failed Logins */}
      {activeTab === 'failed' && (
        <Card>
          <CardHeader
            title="Recent Failed Authentication Attempts"
            subtitle="Security audit logs recording incorrect credentials, deactivated sign-in attempts, and locked account breaches"
          />
          <CardBody style={{ padding: 0 }}>
            {security.isLoading ? (
              <LoadingBlock label="Loading security audit records…" />
            ) : (security.data?.recentFailedLogins?.length ?? 0) === 0 ? (
              <div style={{ padding: 'var(--space-6)' }}>
                <EmptyState
                  icon={<ShieldCheck style={{ color: 'var(--status-success)' }} />}
                  title="No failed login attempts"
                  message="Zero failed login attempts recorded in recent audit history."
                />
              </div>
            ) : (
              <div className="table-responsive">
                <table className="table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ background: 'var(--bg-subtle)', borderBottom: '1px solid var(--border-subtle)' }}>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Employee / Target</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>IP Address</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Reason / Message</th>
                      <th style={{ padding: '10px 14px', textAlign: 'left', fontSize: 'var(--fs-12)' }}>Timestamp</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(security.data?.recentFailedLogins ?? []).map((l) => (
                      <tr key={l.id} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                        <td style={{ padding: '12px 14px' }}>
                          <div style={{ fontWeight: 600, color: 'var(--text-1)' }}>
                            {l.actor_name || l.actor_employee_id || 'Unknown Identity'}
                          </div>
                          {l.actor_employee_id && (
                            <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', fontFamily: 'var(--font-mono)' }}>
                              {l.actor_employee_id}
                            </div>
                          )}
                        </td>
                        <td style={{ padding: '12px 14px', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-12)' }}>
                          {l.ip_address || '—'}
                        </td>
                        <td style={{ padding: '12px 14px' }}>
                          <Badge tone="warning">{l.message || 'Authentication Failed'}</Badge>
                        </td>
                        <td style={{ padding: '12px 14px', fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
                          {formatDateTime(l.created_at)} ({relativeTime(l.created_at)})
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardBody>
        </Card>
      )}
    </>
  );
}
