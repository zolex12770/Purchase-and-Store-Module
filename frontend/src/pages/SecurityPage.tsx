/**
 * My security (p2-auth): the signed-in user's password and two-factor authentication.
 *
 * Enrol an authenticator app (QR code or typed key, confirmed with a code), see how many
 * recovery codes are left, replace them, or turn two-factor authentication off (password and a
 * current code). Every action is enforced by the server (/me/2fa); this screen only asks.
 */
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck, ShieldOff, KeyRound, RefreshCw, Lock } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useToast } from '../components/Toast';
import { PageHeader } from '../layout/AppShell';
import { Button, Card, CardBody, CardHeader, Field, Input, Modal, LoadingBlock, ErrorState, Banner, Badge } from '../components/ui';
import { TwoFactorSetup, RecoveryCodes } from '../components/TwoFactorSetup';
import { formatDateTime } from '../lib/format';

interface TwoFactorStatus {
  enabled: boolean;
  method: string | null;
  enrolledAt: string | null;
  lastVerifiedAt: string | null;
  pendingSetup: boolean;
  recoveryCodesRemaining: number;
  required: boolean;
  lockedUntil: string | null;
}

const codeOk = (c: string) => /^\d{6}$/.test(c.replace(/\s+/g, ''));

export default function SecurityPage() {
  const { user, refreshUser } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['me', '2fa'], queryFn: () => api.get<TwoFactorStatus>('/me/2fa/status') });

  const [disableOpen, setDisableOpen] = useState(false);
  const [regenOpen, setRegenOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  // Enrolment finished on the server but the recovery codes are still on screen.
  const [enrolling, setEnrolling] = useState(false);

  const reload = () => {
    void qc.invalidateQueries({ queryKey: ['me', '2fa'] });
    void refreshUser();
  };
  const closeAll = () => {
    setDisableOpen(false); setRegenOpen(false); setPassword(''); setCode(''); setError(null); setNewCodes(null);
  };

  async function disable(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!password || !codeOk(code)) { setError('Enter your password and the 6-digit code from your app.'); return; }
    setBusy(true);
    try {
      const res = await api.post<{ message: string }>('/me/2fa/disable', { password, code: code.replace(/\s+/g, '') });
      toast.success('Two-factor authentication is off', res.message);
      closeAll();
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not turn two-factor authentication off.');
    } finally {
      setBusy(false);
    }
  }

  async function regenerate(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!codeOk(code)) { setError('Enter the 6-digit code from your app.'); return; }
    setBusy(true);
    try {
      const res = await api.post<{ recoveryCodes: string[] }>('/me/2fa/recovery-codes', { code: code.replace(/\s+/g, '') });
      setNewCodes(res.recoveryCodes);
      setCode('');
      void qc.invalidateQueries({ queryKey: ['me', '2fa'] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create new recovery codes.');
    } finally {
      setBusy(false);
    }
  }

  const s = status.data;
  const codeInput = (
    <Field label="Code from your authenticator app" required>
      <Input
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/[^\d\s]/g, '').slice(0, 7))}
        inputMode="numeric" autoComplete="one-time-code" placeholder="123456" disabled={busy}
        style={{ letterSpacing: '0.3em', fontFamily: 'var(--font-mono)' }}
      />
    </Field>
  );

  return (
    <div className="stack" style={{ gap: 'var(--space-5)' }}>
      <PageHeader
        title="Security & two-factor authentication"
        subtitle="Protect your sign-in with an authenticator app, and manage your recovery codes."
      />

      <Card>
        <CardHeader
          icon={<ShieldCheck size={16} />}
          title="Two-factor authentication"
          actions={s ? (s.enabled ? <Badge tone="success">On</Badge> : <Badge tone="neutral">Off</Badge>) : undefined}
        />
        <CardBody>
          {status.isLoading && <LoadingBlock height={140} />}
          {status.error && <ErrorState error={status.error} onRetry={() => void status.refetch()} />}
          {s && (!s.enabled || enrolling) && (
            <div className="stack" style={{ gap: 'var(--space-4)' }}>
              {s.required && !s.enabled && (
                <Banner tone="attention">Your role requires two-factor authentication. Set it up to continue using the ERP.</Banner>
              )}
              {/* Stays on screen until the user has seen the one-time recovery codes, even if
                  the status is refetched meanwhile (window focus) and already says "on". */}
              <TwoFactorSetup
                accountName={user?.employeeId ?? ''}
                onEnabled={() => setEnrolling(true)}
                onDone={() => { setEnrolling(false); reload(); }}
              />
            </div>
          )}
          {s && s.enabled && !enrolling && (
            <div className="stack" style={{ gap: 'var(--space-4)' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: 'var(--space-3)', fontSize: 'var(--fs-14)' }}>
                <div><div style={{ color: 'var(--text-3)', fontSize: 'var(--fs-12)' }}>Method</div>Authenticator app (TOTP)</div>
                <div><div style={{ color: 'var(--text-3)', fontSize: 'var(--fs-12)' }}>Turned on</div>{s.enrolledAt ? formatDateTime(s.enrolledAt) : '—'}</div>
                <div><div style={{ color: 'var(--text-3)', fontSize: 'var(--fs-12)' }}>Last verified</div>{s.lastVerifiedAt ? formatDateTime(s.lastVerifiedAt) : '—'}</div>
                <div>
                  <div style={{ color: 'var(--text-3)', fontSize: 'var(--fs-12)' }}>Recovery codes left</div>
                  <span style={{ color: s.recoveryCodesRemaining <= 2 ? 'var(--danger-700, inherit)' : undefined, fontWeight: 600 }}>
                    {s.recoveryCodesRemaining} of 10
                  </span>
                </div>
              </div>
              {s.recoveryCodesRemaining <= 2 && (
                <Banner tone="warning">Only {s.recoveryCodesRemaining} recovery code(s) left. Create new ones so you are not locked out if you lose your phone.</Banner>
              )}
              {s.lockedUntil && <Banner tone="danger">Too many incorrect codes: two-factor sign-in is locked until {formatDateTime(s.lockedUntil)}.</Banner>}
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <Button variant="secondary" icon={<RefreshCw size={14} />} onClick={() => { closeAll(); setRegenOpen(true); }}>
                  New recovery codes
                </Button>
                <Button
                  variant="ghost-danger" icon={<ShieldOff size={14} />} disabled={s.required}
                  title={s.required ? 'Your role requires two-factor authentication.' : undefined}
                  onClick={() => { closeAll(); setDisableOpen(true); }}
                >
                  Turn off
                </Button>
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader icon={<Lock size={16} />} title="Password" />
        <CardBody>
          <div className="row" style={{ gap: 'var(--space-4)', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 'var(--fs-14)', color: 'var(--text-2)' }}>
              Changing your password signs you out everywhere. A password you used recently cannot be used again.
            </span>
            <Button variant="secondary" icon={<KeyRound size={14} />} onClick={() => navigate('/profile?tab=password')}>Change password</Button>
          </div>
        </CardBody>
      </Card>

      <Modal
        open={disableOpen} onClose={closeAll} busy={busy} size="sm" role="alertdialog"
        title="Turn off two-factor authentication?"
        subtitle="Your password alone will sign you in. Your recovery codes stop working."
        footer={(
          <>
            <Button variant="secondary" onClick={closeAll} disabled={busy}>Cancel</Button>
            <Button variant="danger" loading={busy} onClick={(e) => void disable(e as unknown as FormEvent)}>Turn off</Button>
          </>
        )}
      >
        <form onSubmit={disable} className="stack" style={{ gap: 'var(--space-3)' }} noValidate>
          {error && <Banner tone="danger">{error}</Banner>}
          <Field label="Your password" required>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" disabled={busy} autoFocus />
          </Field>
          {codeInput}
          <button type="submit" hidden aria-hidden />
        </form>
      </Modal>

      <Modal
        open={regenOpen} onClose={closeAll} busy={busy} size="md"
        title={newCodes ? 'Your new recovery codes' : 'Create new recovery codes'}
        subtitle={newCodes ? undefined : 'The ten codes you have now stop working.'}
        footer={newCodes
          ? <Button variant="primary" onClick={closeAll}>I have saved them</Button>
          : (
            <>
              <Button variant="secondary" onClick={closeAll} disabled={busy}>Cancel</Button>
              <Button variant="primary" loading={busy} onClick={(e) => void regenerate(e as unknown as FormEvent)}>Create new codes</Button>
            </>
          )}
      >
        {newCodes ? (
          <RecoveryCodes codes={newCodes} accountName={user?.employeeId ?? ''} />
        ) : (
          <form onSubmit={regenerate} className="stack" style={{ gap: 'var(--space-3)' }} noValidate>
            {error && <Banner tone="danger">{error}</Banner>}
            {codeInput}
            <button type="submit" hidden aria-hidden />
          </form>
        )}
      </Modal>
    </div>
  );
}
