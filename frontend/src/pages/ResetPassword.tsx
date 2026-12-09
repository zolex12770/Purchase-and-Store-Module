/**
 * Set a new password with a one-time reset link (p2-auth): /reset-password?token=…
 *
 * An administrator creates the link (Security & authentication); it works once and expires
 * after 30 minutes. The token is checked first (POST, so it stays out of server request logs),
 * then the new password goes through the same rules as everywhere else — strength, no
 * Employee ID, not one of the recent passwords — and every session of the account ends.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Check, X, KeyRound, AlertCircle, Zap, Eye, EyeOff } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { Button, Field, Input, Spinner } from '../components/ui';

interface Validation { valid: boolean; reason?: string; message?: string; employeeId?: string; employeeName?: string; expiresAt?: string }

export default function ResetPassword() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [check, setCheck] = useState<Validation | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!token) { setCheck({ valid: false, message: 'This page needs the full reset link your administrator gave you.' }); return; }
    api.post<Validation>('/auth/reset-password/validate', { token })
      .then((v) => { if (!cancelled) setCheck(v); })
      .catch((err) => { if (!cancelled) setCheckError(err instanceof ApiError ? err.message : 'Cannot reach the server.'); });
    return () => { cancelled = true; };
  }, [token]);

  const employeeId = (check?.employeeId ?? '').toLowerCase();
  const rules = [
    { label: 'At least 8 characters', ok: newPassword.length >= 8 },
    { label: 'Upper and lower case letters', ok: /[a-z]/.test(newPassword) && /[A-Z]/.test(newPassword) },
    { label: 'A digit and a symbol', ok: /[0-9]/.test(newPassword) && /[^A-Za-z0-9]/.test(newPassword) },
    { label: 'Does not contain your Employee ID', ok: newPassword.length > 0 && (employeeId.length < 3 || !newPassword.toLowerCase().includes(employeeId)) },
  ];
  const matches = newPassword.length > 0 && newPassword === confirm;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!rules.every((r) => r.ok)) { setError('Your new password does not meet every requirement.'); return; }
    if (!matches) { setError('The two passwords do not match.'); return; }
    setSubmitting(true);
    try {
      const res = await api.post<{ message: string }>('/auth/reset-password', { token, newPassword });
      setDone(res.message);
      setNewPassword('');
      setConfirm('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Cannot reach the server.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 'var(--sp-8, 32px) 16px', background: 'var(--bg-app)' }}>
      <div className="card" style={{ width: '100%', maxWidth: 440, padding: 'var(--sp-8, 32px) var(--sp-7, 28px)', boxShadow: 'var(--shadow-xl)' }}>
        <div className="row" style={{ gap: 10, marginBottom: 'var(--sp-6, 24px)' }}>
          <span style={{ width: 32, height: 32, borderRadius: 9, background: 'var(--grad-accent)', display: 'grid', placeItems: 'center' }}>
            <Zap size={18} color="#fff" />
          </span>
          <strong style={{ letterSpacing: '0.08em' }}>ZOLEX</strong>
        </div>
        <h2 style={{ fontSize: 'var(--text-2xl)', marginBottom: 6 }}>Set a new password</h2>

        {!check && !checkError && <div className="row" style={{ gap: 8, color: 'var(--text-muted)' }}><Spinner /> Checking your link…</div>}

        {(checkError || (check && !check.valid)) && (
          <div className="stack" style={{ gap: 'var(--sp-4, 16px)' }}>
            <div role="alert" className="row" style={{ gap: 8, color: 'var(--danger-700)', alignItems: 'flex-start' }}>
              <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{checkError ?? check?.message}</span>
            </div>
            <Link to="/login">Go to sign-in</Link>
          </div>
        )}

        {done && (
          <div className="stack" style={{ gap: 'var(--sp-4, 16px)' }}>
            <div role="status" className="row" style={{ gap: 8, color: 'var(--success-700)' }}><Check size={16} /> {done}</div>
            <Link to="/login"><Button variant="primary">Sign in</Button></Link>
          </div>
        )}

        {check?.valid && !done && (
          <>
            <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginBottom: 'var(--sp-5, 20px)', lineHeight: 1.6 }}>
              For <strong>{check.employeeName}</strong> ({check.employeeId}). This link works once
              {check.expiresAt ? ` and expires at ${new Date(check.expiresAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}` : ''}.
              Every device signed in to this account will be signed out.
            </p>
            {error && <div role="alert" style={{ color: 'var(--danger-700)', marginBottom: 12, fontSize: 'var(--text-sm)' }}>{error}</div>}
            <form onSubmit={onSubmit} className="stack" style={{ gap: 'var(--sp-4, 16px)' }} noValidate>
              <Field label="New password" required>
                <div style={{ position: 'relative' }}>
                  <Input
                    type={show ? 'text' : 'password'} value={newPassword} onChange={(e) => setNewPassword(e.target.value)}
                    autoComplete="new-password" disabled={submitting} autoFocus style={{ paddingRight: 38 }}
                    aria-label="New password"
                  />
                  <button
                    type="button" onClick={() => setShow((v) => !v)} aria-label={show ? 'Hide passwords' : 'Show passwords'}
                    style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-400)', display: 'grid', placeItems: 'center' }}
                  >
                    {show ? <EyeOff size={15} /> : <Eye size={15} />}
                  </button>
                </div>
              </Field>
              <div className="stack" style={{ gap: 3 }}>
                {rules.map((r) => (
                  <div key={r.label} className="row" style={{ gap: 6, fontSize: 'var(--text-2xs)', color: r.ok ? 'var(--success-700)' : 'var(--text-muted)' }}>
                    {r.ok ? <Check size={11} /> : <X size={11} style={{ opacity: 0.5 }} />}{r.label}
                  </div>
                ))}
                <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>A published password or one you used recently is refused.</div>
              </div>
              <Field label="Confirm new password" required error={confirm.length > 0 && !matches ? 'The two passwords do not match.' : undefined}>
                <Input type={show ? 'text' : 'password'} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" disabled={submitting} invalid={confirm.length > 0 && !matches} />
              </Field>
              <Button type="submit" variant="primary" size="lg" block loading={submitting} icon={<KeyRound size={16} />}>
                {submitting ? 'Saving…' : 'Set new password'}
              </Button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
