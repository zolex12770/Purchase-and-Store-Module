/**
 * Sign-in (SRS §6, §28 of the brief).
 *
 * Employee ID + password, show/hide, validation, loading and error states.
 * No credential is ever hard-coded into this bundle — the hint shown in
 * development is a pointer to the seeded bootstrap account, and it is suppressed
 * in a production build.
 *
 * A signed-in user who owes a password change — a first-sign-in password, or one
 * an administrator has just set — sees the change-password step here instead of
 * the form, and nothing else: the API refuses every other request until the
 * password is changed (403 PASSWORD_CHANGE_REQUIRED), and App.tsx sends such a
 * user back to this screen from any other address.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { Eye, EyeOff, ArrowRight, ShieldCheck, AlertCircle, KeyRound, Check, X, LogOut, Smartphone, ArrowLeft } from 'lucide-react';
import { ZolexMark } from '../components/premium/ZolexMark'; // p9
import { useAuth, isTwoFactorChallenge, type CurrentUser, type TwoFactorChallenge } from '../lib/auth';
import { ApiError } from '../lib/api';
import { Button, Field, Input } from '../components/ui';
import { TwoFactorSetup } from '../components/TwoFactorSetup';

/** The error (or, once a password has been changed, the notice) above a form. */
function FormAlert({ tone = 'danger', children }: { tone?: 'danger' | 'success'; children: ReactNode }) {
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className="row"
      style={{
        gap: 9, padding: 'var(--sp-3) var(--sp-4)', marginBottom: 'var(--sp-5)',
        borderRadius: 'var(--radius-sm)', background: `var(--${tone}-50)`,
        border: `1px solid var(--${tone}-100)`, color: `var(--${tone}-700)`,
        fontSize: 'var(--text-sm)', alignItems: 'flex-start',
        animation: 'zx-rise var(--dur) var(--ease-out)',
      }}
    >
      {tone === 'danger'
        ? <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
        : <Check size={16} style={{ flexShrink: 0, marginTop: 1 }} />}
      <span>{children}</span>
    </div>
  );
}

/**
 * Sets the password a signed-in user owes, then continues into the application
 * on a new session (the change ends every session). The published-password
 * check is the server's; the rules shown here are the ones it states.
 */
function PasswordChangeStep({ user, knownPassword, onChanged, onTwoFactor }: {
  user: CurrentUser;
  /** The password just used to sign in on this screen, if any — not asked for again. */
  knownPassword: string;
  onChanged: (message: string) => void;
  /** p2-auth: the new session needs the authenticator code (two-factor accounts). */
  onTwoFactor?: (challenge: TwoFactorChallenge) => void;
}) {
  const { changePassword, signOut } = useAuth();
  const [typedCurrent, setTypedCurrent] = useState('');
  // Asked for only when this screen did not just verify it (a restored session).
  const askCurrent = !knownPassword;
  const currentPassword = knownPassword || typedCurrent;
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [show, setShow] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const employeeId = user.employeeId.trim().toLowerCase();
  const rules = [
    { label: 'At least 8 characters', ok: newPassword.length >= 8 },
    { label: 'Upper and lower case letters', ok: /[a-z]/.test(newPassword) && /[A-Z]/.test(newPassword) },
    { label: 'A digit and a symbol', ok: /[0-9]/.test(newPassword) && /[^A-Za-z0-9]/.test(newPassword) },
    {
      label: 'Does not contain your Employee ID',
      // The server ignores an Employee ID shorter than three characters.
      ok: newPassword.length > 0 && (employeeId.length < 3 || !newPassword.toLowerCase().includes(employeeId)),
    },
  ];
  const matches = newPassword.length > 0 && newPassword === confirmPassword;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors({});

    const issues: Record<string, string> = {};
    if (!currentPassword) issues.currentPassword = 'Enter the password you signed in with.';
    if (!rules.every((r) => r.ok)) issues.newPassword = 'Your new password does not meet every requirement.';
    if (!matches) issues.confirmPassword = 'The two passwords do not match.';
    if (Object.keys(issues).length > 0) { setFieldErrors(issues); return; }

    setSubmitting(true);
    try {
      onChanged(await changePassword(currentPassword, newPassword, { continueAs: user.employeeId, onTwoFactor }));
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setFieldErrors(err.fieldErrors);
      } else {
        setError('Cannot reach the Zolex server. Check that the backend is running.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <div style={{ marginBottom: 'var(--sp-6)' }}>
        <h2 style={{ fontSize: 'var(--text-2xl)', color: 'var(--ink-900)', letterSpacing: '-0.02em' }}>Set a new password</h2>
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 5, lineHeight: 1.6 }}>
          Signed in as <strong>{user.employeeName}</strong> ({user.employeeId}). Your password was set for
          you — a first-sign-in password or an administrator's reset — so choose one of your own before
          you continue. Nothing else opens until you do.
        </p>
      </div>

      {error && <FormAlert>{error}</FormAlert>}

      <form onSubmit={onSubmit} className="stack" style={{ gap: 'var(--sp-4)' }} noValidate>
        {askCurrent && (
          <Field label="Current password" required error={fieldErrors.currentPassword}>
            <Input
              type={show ? 'text' : 'password'}
              value={typedCurrent}
              onChange={(e) => setTypedCurrent(e.target.value)}
              autoComplete="current-password"
              invalid={Boolean(fieldErrors.currentPassword)}
              disabled={submitting}
              autoFocus
            />
          </Field>
        )}

        <Field label="New password" required error={fieldErrors.newPassword}>
          <div style={{ position: 'relative' }}>
            <Input
              type={show ? 'text' : 'password'}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              autoComplete="new-password"
              invalid={Boolean(fieldErrors.newPassword)}
              disabled={submitting}
              autoFocus={!askCurrent}
              style={{ paddingRight: 38 }}
            />
            <button
              type="button"
              onClick={() => setShow((v) => !v)}
              aria-label={show ? 'Hide passwords' : 'Show passwords'}
              style={{
                position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)',
                color: 'var(--ink-400)', display: 'grid', placeItems: 'center',
              }}
            >
              {show ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
        </Field>

        <div className="stack" style={{ gap: 3 }}>
          {rules.map((r) => (
            <div key={r.label} className="row" style={{ gap: 6, fontSize: 'var(--text-2xs)', color: r.ok ? 'var(--success-700)' : 'var(--text-muted)' }}>
              {r.ok ? <Check size={11} /> : <X size={11} style={{ opacity: 0.5 }} />}
              {r.label}
            </div>
          ))}
          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)' }}>
            A password that has been published or used as an example is refused.
          </div>
        </div>

        <Field
          label="Confirm new password" required
          error={fieldErrors.confirmPassword ?? (confirmPassword.length > 0 && !matches ? 'The two passwords do not match.' : undefined)}
        >
          <Input
            type={show ? 'text' : 'password'}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            autoComplete="new-password"
            invalid={confirmPassword.length > 0 && !matches}
            disabled={submitting}
          />
        </Field>

        <Button type="submit" variant="primary" size="lg" block loading={submitting} icon={<KeyRound size={16} />}>
          {submitting ? 'Changing password…' : 'Change password and continue'}
        </Button>
      </form>

      <div style={{ marginTop: 'var(--sp-6)', textAlign: 'center' }}>
        <button
          type="button"
          onClick={() => void signOut()}
          disabled={submitting}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}
        >
          <LogOut size={13} /> Sign out instead
        </button>
      </div>
    </>
  );
}

/**
 * p2-auth: the second sign-in step for an account with two-factor authentication — the
 * 6-digit code from the authenticator app, or one recovery code. The challenge lasts five
 * minutes and allows five tries; when it has expired (or the second factor is locked) the
 * user goes back to the password form with the reason.
 */
function TwoFactorStep({ challenge, onSignedIn, onBack }: {
  challenge: TwoFactorChallenge;
  onSignedIn: (user: CurrentUser, recoveryCodesLeft?: number) => void;
  onBack: (message?: string) => void;
}) {
  const { completeTwoFactor } = useAuth();
  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const clean = useRecovery ? value.trim() : value.replace(/\s+/g, '');
    if (!useRecovery && !/^\d{6}$/.test(clean)) { setError('Enter the 6-digit code your authenticator app shows.'); return; }
    if (useRecovery && clean.replace(/[^A-Za-z0-9]/g, '').length < 8) { setError('Enter one of your recovery codes, e.g. K7QM-2XPA-9RTD.'); return; }
    setSubmitting(true);
    try {
      const res = await completeTwoFactor(challenge.challengeToken, useRecovery ? { recoveryCode: clean } : { code: clean });
      onSignedIn(res.user, res.recoveryCodesLeft);
    } catch (err) {
      if (err instanceof ApiError) {
        const reason = (err.details as { reason?: string } | undefined)?.reason;
        if (reason === 'CHALLENGE_EXPIRED' || reason === 'TWO_FACTOR_LOCKED') { onBack(err.message); return; }
        const left = (err.details as { attemptsLeft?: number } | undefined)?.attemptsLeft;
        setError(left !== undefined ? `${err.message} ${left} attempt(s) left.` : err.message);
      } else {
        setError('Cannot reach the Zolex server. Check that the backend is running.');
      }
      setValue('');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <div style={{ marginBottom: 'var(--sp-6)' }}>
        <h2 style={{ fontSize: 'var(--text-2xl)', color: 'var(--ink-900)', letterSpacing: '-0.02em' }}>Two-step verification</h2>
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 5, lineHeight: 1.6 }}>
          {useRecovery
            ? 'Enter one of the recovery codes you saved when you set up two-factor authentication. Each code works once.'
            : 'Open your authenticator app and enter the 6-digit code shown for Zolex ERP.'}
        </p>
      </div>
      {error && <FormAlert>{error}</FormAlert>}
      <form onSubmit={onSubmit} className="stack" style={{ gap: 'var(--sp-4)' }} noValidate>
        <Field label={useRecovery ? 'Recovery code' : 'Verification code'} required>
          <Input
            key={useRecovery ? 'recovery' : 'totp'}
            value={value}
            onChange={(e) => setValue(useRecovery ? e.target.value.slice(0, 20) : e.target.value.replace(/[^\d\s]/g, '').slice(0, 7))}
            inputMode={useRecovery ? 'text' : 'numeric'}
            autoComplete="one-time-code"
            placeholder={useRecovery ? 'XXXX-XXXX-XXXX' : '123456'}
            autoFocus
            invalid={Boolean(error)}
            disabled={submitting}
            style={{ letterSpacing: useRecovery ? '0.08em' : '0.35em', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-lg)' }}
          />
        </Field>
        <Button type="submit" variant="primary" size="lg" block loading={submitting} icon={<ShieldCheck size={16} />}>
          {submitting ? 'Verifying…' : 'Verify and sign in'}
        </Button>
      </form>
      <div className="row" style={{ marginTop: 'var(--sp-5)', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button" disabled={submitting}
          onClick={() => { setUseRecovery((v) => !v); setValue(''); setError(null); }}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--primary-600, var(--text-muted))' }}
        >
          {useRecovery ? <><Smartphone size={13} /> Use the authenticator app</> : <><KeyRound size={13} /> Use a recovery code</>}
        </button>
        <button
          type="button" disabled={submitting} onClick={() => onBack()}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}
        >
          <ArrowLeft size={13} /> Back to sign-in
        </button>
      </div>
    </>
  );
}

/**
 * p2-auth: an account whose role requires two-factor authentication enrols here, right after
 * its password sign-in; the API answers nothing else until it has (TWO_FACTOR_ENROLLMENT_REQUIRED).
 */
function TwoFactorEnrollStep({ user, onEnrolled }: { user: CurrentUser; onEnrolled: () => void }) {
  const { signOut } = useAuth();
  return (
    <>
      <div style={{ marginBottom: 'var(--sp-5)' }}>
        <h2 style={{ fontSize: 'var(--text-2xl)', color: 'var(--ink-900)', letterSpacing: '-0.02em' }}>Set up two-factor authentication</h2>
        <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 5, lineHeight: 1.6 }}>
          Signed in as <strong>{user.employeeName}</strong> ({user.employeeId}). Your role requires a second
          sign-in step with an authenticator app. Nothing else opens until it is set up.
        </p>
      </div>
      <TwoFactorSetup accountName={user.employeeId} onDone={onEnrolled} />
      <div style={{ marginTop: 'var(--sp-6)', textAlign: 'center' }}>
        <button
          type="button" onClick={() => void signOut()}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}
        >
          <LogOut size={13} /> Sign out instead
        </button>
      </div>
    </>
  );
}

export default function Login() {
  const { user, signIn, refreshUser } = useAuth();
  // p2-auth: the second step, while a two-factor sign-in is in progress.
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
  const navigate = useNavigate();
  const location = useLocation();

  const [employeeId, setEmployeeId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // The password just used here, so the change-password step need not ask for it again.
  const [signedInWith, setSignedInWith] = useState('');

  const from = (location.state as { from?: string } | null)?.from ?? '/home';

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setFieldErrors({});

    const issues: Record<string, string> = {};
    if (!employeeId.trim()) issues.employeeId = 'Enter your Employee ID.';
    if (!password) issues.password = 'Enter your password.';
    if (Object.keys(issues).length > 0) { setFieldErrors(issues); return; }

    setSubmitting(true);
    try {
      const signedIn = await signIn(employeeId.trim(), password);
      if (isTwoFactorChallenge(signedIn)) {
        // p2-auth: the code step replaces this form; the password is kept for a change owed after it.
        setChallenge(signedIn);
        setSignedInWith(password);
        setPassword('');
        return;
      }
      if (signedIn.mustChangePassword || signedIn.twoFactorEnrollmentRequired) {
        // Stay here: the change-password (or enrolment) step replaces this form.
        setSignedInWith(password);
        setPassword('');
        return;
      }
      navigate(from, { replace: true });
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setFieldErrors(err.fieldErrors);
      } else {
        setError('Cannot reach the Zolex server. Check that the backend is running.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', background: 'var(--bg-app)' }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(460px, 100%), 1fr))', minHeight: '100vh' }}>
        {/* ── Brand panel ───────────────────────────────────────────────── */}
        <div
          className="lux-login-brand"
          style={{
            background: 'var(--grad-brand-deep)', color: '#fff',
            padding: 'var(--sp-12) var(--sp-10)', gap: 'var(--sp-8)',
            display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
            position: 'relative', overflow: 'hidden',
          }}
        >
          {/* Slow-drifting colour mesh. Purely decorative, and it stops entirely
              under prefers-reduced-motion via the global rule in base.css. */}
          <div
            aria-hidden
            style={{
              position: 'absolute', inset: '-25%',
              background:
                'radial-gradient(46% 40% at 22% 18%, rgba(225,29,100,0.40), transparent 62%),' +
                'radial-gradient(42% 36% at 82% 30%, rgba(220,189,173,0.30), transparent 62%),' +
                'radial-gradient(48% 42% at 62% 88%, rgba(201,144,47,0.28), transparent 62%)',
              backgroundSize: '200% 200%',
              animation: 'zx-gradient-drift 26s var(--ease) infinite',
            }}
          />
          {/* Fine grid, so the panel reads as engineered rather than merely coloured. */}
          <div
            aria-hidden
            style={{
              position: 'absolute', inset: 0, opacity: 0.5,
              backgroundImage:
                'linear-gradient(rgba(255,255,255,0.05) 1px, transparent 1px),' +
                'linear-gradient(90deg, rgba(255,255,255,0.05) 1px, transparent 1px)',
              backgroundSize: '52px 52px',
              maskImage: 'radial-gradient(120% 90% at 50% 40%, #000 30%, transparent 78%)',
              WebkitMaskImage: 'radial-gradient(120% 90% at 50% 40%, #000 30%, transparent 78%)',
            }}
          />

          <Link to="/" className="row" style={{ gap: 11, textDecoration: 'none', position: 'relative' }}>
            <span style={{ width: 36, height: 36, borderRadius: 10, background: 'var(--lux-metal)', display: 'grid', placeItems: 'center', boxShadow: '0 6px 18px -6px rgba(225,29,100,0.75), inset 0 1px 0 rgba(255,255,255,0.45)' }}>
              <ZolexMark size={22} />
            </span>
            <span>
              <div style={{ color: '#fff', fontWeight: 700, fontSize: 'var(--text-xl)', letterSpacing: '0.09em', lineHeight: 1 }}>ZOLEX</div>
              <div style={{ color: 'rgba(255,255,255,0.6)', fontSize: '11px', marginTop: 3 }}>Purchase-to-Store Enterprise ERP</div>
            </span>
          </Link>

          <div style={{ position: 'relative', maxWidth: 460 }}>
            <h1
              style={{
                fontSize: 'clamp(1.7rem, 3.6vw, 2.6rem)', lineHeight: 1.15,
                letterSpacing: '-0.028em', marginBottom: 'var(--sp-4)', color: '#fff',
              }}
            >
              Every quantity balances.<br />
              <span
                style={{
                  background: 'linear-gradient(100deg, #f3d9a4, #f9a8c9 55%, #fde2ec)',
                  WebkitBackgroundClip: 'text', backgroundClip: 'text',
                  WebkitTextFillColor: 'transparent', color: 'transparent',
                }}
              >
                Every number traces back.
              </span>
            </h1>
            <p style={{ fontSize: 'var(--text-md)', color: 'rgba(255,255,255,0.72)', lineHeight: 1.65 }}>
              Indent, approval, purchase order and goods receipt on one auditable ledger for
              Zeeta Electrical Engineering.
            </p>

            <div className="stack lux-login-points" style={{ gap: 'var(--sp-3)', marginTop: 'var(--sp-8)' }}>
              {[
                'Master-driven forms that fill themselves',
                'Consolidate several indents into one purchase order',
                'Partial and final receipt with correct balances',
                'Drill from any KPI to the source transaction',
              ].map((t) => (
                <div key={t} className="row" style={{ gap: 10, fontSize: 'var(--text-sm)', color: 'rgba(255,255,255,0.8)' }}>
                  <ShieldCheck size={15} style={{ color: 'var(--accent-300)', flexShrink: 0 }} />
                  {t}
                </div>
              ))}
            </div>
          </div>

          <div className="lux-login-foot" style={{ position: 'relative', fontSize: 'var(--text-xs)', color: 'rgba(255,255,255,0.45)' }}>
            Zeeta Electrical Engineering Pvt. Ltd. · Purchase-to-Store ERP v1.0
          </div>
        </div>

        {/* ── Form panel ────────────────────────────────────────────────── */}
        <div
          style={{
            display: 'grid', placeItems: 'center', padding: 'var(--sp-8) var(--sp-6)',
            background: 'var(--bg-app)', backgroundImage: 'var(--bg-app-accent)',
          }}
        >
          <div
            className="card lux-glass"
            style={{
              width: '100%', maxWidth: 424,
              padding: 'var(--sp-8) var(--sp-7)',
              borderRadius: 'var(--radius-lg)',
              animation: 'zx-fade-up var(--dur-slow) var(--ease-out)',
              overflow: 'visible',
            }}
          >
            {user?.mustChangePassword ? (
              <PasswordChangeStep
                user={user}
                knownPassword={signedInWith}
                onChanged={(message) => { setNotice(message); setSignedInWith(''); }}
                onTwoFactor={(c) => setChallenge(c)}
              />
            ) : user?.twoFactorEnrollmentRequired ? (
              <TwoFactorEnrollStep user={user} onEnrolled={() => { void refreshUser().then(() => navigate(from, { replace: true })); }} />
            ) : challenge && !user ? (
              <TwoFactorStep
                challenge={challenge}
                onSignedIn={(signedIn, recoveryCodesLeft) => {
                  setChallenge(null);
                  if (recoveryCodesLeft !== undefined) {
                    setNotice(`Signed in with a recovery code. ${recoveryCodesLeft} left — create new ones under My security if you are running low.`);
                  }
                  if (!signedIn.mustChangePassword && !signedIn.twoFactorEnrollmentRequired) navigate(from, { replace: true });
                }}
                onBack={(message) => { setChallenge(null); setSignedInWith(''); setError(message ?? null); setNotice(null); }}
              />
            ) : (
              <>
                <div style={{ marginBottom: 'var(--sp-7)' }}>
                  <h2 className="lux-title" style={{ fontSize: 'var(--text-2xl)' }}>Sign in</h2>
                  <p style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 5 }}>
                    Use the Employee ID issued by your administrator.
                  </p>
                </div>

                {notice && <FormAlert tone="success">{notice}</FormAlert>}
                {error && <FormAlert>{error}</FormAlert>}

                <form onSubmit={onSubmit} className="stack" style={{ gap: 'var(--sp-4)' }} noValidate>
                  <Field label="Employee ID" required error={fieldErrors.employeeId}>
                    <Input
                      value={employeeId}
                      onChange={(e) => setEmployeeId(e.target.value)}
                      placeholder="e.g. 10221"
                      autoComplete="username"
                      autoFocus
                      invalid={Boolean(fieldErrors.employeeId)}
                      disabled={submitting}
                    />
                  </Field>

                  <Field label="Password" required error={fieldErrors.password}>
                    <div style={{ position: 'relative' }}>
                      <Input
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Your password"
                        autoComplete="current-password"
                        invalid={Boolean(fieldErrors.password)}
                        disabled={submitting}
                        style={{ paddingRight: 38 }}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        style={{
                          position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)',
                          color: 'var(--ink-400)', display: 'grid', placeItems: 'center',
                        }}
                      >
                        {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                  </Field>

                  <Button type="submit" variant="primary" size="lg" block loading={submitting} iconRight={!submitting ? <ArrowRight size={17} /> : undefined}>
                    {submitting ? 'Signing in…' : 'Sign in'}
                  </Button>
                </form>

                {import.meta.env.DEV && (
                  <div
                    style={{
                      marginTop: 'var(--sp-6)', padding: 'var(--sp-3) var(--sp-4)',
                      borderRadius: 'var(--radius-sm)', background: 'var(--warning-50)',
                      border: '1px dashed var(--warning-100)',
                    }}
                  >
                    <div className="row" style={{ gap: 7, marginBottom: 4 }}>
                      <KeyRound size={13} style={{ color: 'var(--warning-600)' }} />
                      <span style={{ fontSize: 'var(--text-xs)', fontWeight: 600, color: 'var(--warning-700)' }}>
                        Development environment
                      </span>
                    </div>
                    <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--ink-600)', lineHeight: 1.6 }}>
                      Bootstrap administrator <strong>10221</strong> or <strong>10422</strong> with the seeded
                      password. You will be required to change it at first sign-in, and this hint does not
                      appear in a production build.
                    </div>
                  </div>
                )}

                <div style={{ marginTop: 'var(--sp-6)', textAlign: 'center' }}>
                  <Link to="/" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    ← Back to overview
                  </Link>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
