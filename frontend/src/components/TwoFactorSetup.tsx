/**
 * Two-factor enrolment and recovery codes (p2-auth).
 *
 *   QrCodeSvg        a QR code drawn as SVG by lib/qr.ts (no library, no network)
 *   RecoveryCodes    the one-time list of recovery codes, with copy and download
 *   TwoFactorSetup   start → scan the QR code (or type the key) → confirm a code → recovery codes
 *
 * Used by the signed-in user's Security page and by the sign-in screen's enrolment step
 * (an account whose role requires two-factor authentication). The secret is shown only to
 * its owner, only during set-up; it is never stored in the browser.
 */
import { useMemo, useState, type FormEvent } from 'react';
import { Copy, Download, ShieldCheck, Smartphone, KeyRound, Check } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { encodeQr, qrSvgPath } from '../lib/qr';
import { Button, Field, Input, Banner } from './ui';

export function QrCodeSvg({ text, size = 200, label }: { text: string; size?: number; label: string }) {
  const qr = useMemo(() => {
    try {
      return encodeQr(text);
    } catch {
      return null;
    }
  }, [text]);
  if (!qr) return <Banner tone="warning">This key is too long for a QR code. Type it into your app instead.</Banner>;
  const dim = qr.size + 8;
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${dim} ${dim}`}
      shapeRendering="crispEdges"
      style={{ background: '#fff', borderRadius: 8, border: '1px solid var(--border)', display: 'block' }}
    >
      <rect width={dim} height={dim} fill="#fff" />
      <path d={qrSvgPath(qr, 4)} fill="#000" />
    </svg>
  );
}

/** Groups a base32 key in fours so it can be typed without losing one's place. */
export function groupKey(secret: string): string {
  return secret.replace(/(.{4})/g, '$1 ').trim();
}

export function RecoveryCodes({ codes, accountName }: { codes: string[]; accountName: string }) {
  const [copied, setCopied] = useState(false);
  const textBlock = [
    `Zolex ERP recovery codes for ${accountName}`,
    `Created ${new Date().toLocaleString('en-IN')}`,
    'Each code signs you in once if you cannot use your authenticator app. Keep them private.',
    '',
    ...codes,
  ].join('\n');

  const copy = () => {
    void navigator.clipboard?.writeText(textBlock).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([textBlock + '\n'], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `zolex-recovery-codes-${accountName}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="stack" style={{ gap: 'var(--space-3)' }}>
      <Banner tone="warning">
        Save these recovery codes now. They are shown only once. Each one signs you in a single time
        if you lose your phone.
      </Banner>
      <ol
        aria-label="Recovery codes"
        style={{
          display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8,
          listStyle: 'none', padding: 0, margin: 0,
        }}
      >
        {codes.map((c) => (
          <li
            key={c}
            style={{
              fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-14)', padding: '6px 10px',
              border: '1px dashed var(--border-strong, var(--border))', borderRadius: 6, textAlign: 'center',
              background: 'var(--surface-2, transparent)', userSelect: 'all',
            }}
          >
            {c}
          </li>
        ))}
      </ol>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Button variant="secondary" size="sm" icon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={copy}>
          {copied ? 'Copied' : 'Copy codes'}
        </Button>
        <Button variant="secondary" size="sm" icon={<Download size={14} />} onClick={download}>Download .txt</Button>
      </div>
    </div>
  );
}

interface SetupData { otpauthUri: string; secret: string; accountName: string }

/**
 * The whole enrolment. `onDone` runs once the user has seen (and confirmed saving) the
 * recovery codes; `onEnabled` as soon as the server has turned 2FA on.
 */
export function TwoFactorSetup({ accountName, onEnabled, onDone }: {
  accountName: string;
  onEnabled?: () => void;
  onDone: () => void;
}) {
  const [setup, setSetup] = useState<SetupData | null>(null);
  const [starting, setStarting] = useState(false);
  const [code, setCode] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);

  async function start() {
    setError(null);
    setStarting(true);
    try {
      setSetup(await api.post<SetupData>('/me/2fa/setup'));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start the set-up. Try again.');
    } finally {
      setStarting(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const clean = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(clean)) { setError('Enter the 6-digit code your authenticator app shows.'); return; }
    setVerifying(true);
    try {
      const res = await api.post<{ recoveryCodes: string[] }>('/me/2fa/verify-setup', { code: clean });
      setCodes(res.recoveryCodes);
      setSetup(null); // the key leaves the screen as soon as it is confirmed
      onEnabled?.();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not confirm the code. Try again.');
    } finally {
      setVerifying(false);
    }
  }

  if (codes) {
    return (
      <div className="stack" style={{ gap: 'var(--space-4)' }}>
        <div className="row" style={{ gap: 8, color: 'var(--success-700, var(--text-1))', fontWeight: 600 }}>
          <ShieldCheck size={18} /> Two-factor authentication is on.
        </div>
        <RecoveryCodes codes={codes} accountName={accountName} />
        <label className="row" style={{ gap: 8, fontSize: 'var(--fs-14)' }}>
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          I have saved my recovery codes somewhere safe.
        </label>
        <div>
          <Button variant="primary" disabled={!saved} onClick={onDone}>Done</Button>
        </div>
      </div>
    );
  }

  if (!setup) {
    return (
      <div className="stack" style={{ gap: 'var(--space-3)' }}>
        <p style={{ margin: 0, color: 'var(--text-2)', fontSize: 'var(--fs-14)', lineHeight: 1.6 }}>
          You will need an authenticator app on your phone — Google Authenticator, Microsoft Authenticator,
          Authy or any app that supports time-based codes (TOTP). After setting up, every sign-in asks for
          the 6-digit code the app shows.
        </p>
        {error && <Banner tone="danger">{error}</Banner>}
        <div>
          <Button variant="primary" icon={<Smartphone size={15} />} loading={starting} onClick={() => void start()}>
            Set up authenticator app
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 'var(--space-4)' }}>
      <div className="row" style={{ gap: 'var(--space-5)', alignItems: 'flex-start', flexWrap: 'wrap' }}>
        <QrCodeSvg text={setup.otpauthUri} label="QR code to scan with your authenticator app" />
        <div className="stack" style={{ gap: 'var(--space-3)', minWidth: 220, flex: '1 1 240px' }}>
          <div style={{ fontSize: 'var(--fs-14)', color: 'var(--text-2)', lineHeight: 1.6 }}>
            <strong>1.</strong> In your authenticator app choose <em>Add account</em> and scan this QR code.
            <br />
            <strong>2.</strong> Or type this key (time-based, 6 digits):
          </div>
          <div
            style={{
              fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-14)', padding: '8px 10px', borderRadius: 6,
              border: '1px solid var(--border)', wordBreak: 'break-all', userSelect: 'all',
            }}
            aria-label="Authenticator key"
          >
            {groupKey(setup.secret)}
          </div>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>Account: {setup.accountName} · Issuer: Zolex ERP</div>
        </div>
      </div>
      <form onSubmit={verify} className="stack" style={{ gap: 'var(--space-3)', maxWidth: 320 }} noValidate>
        <Field label="3. Enter the 6-digit code from the app" required error={error ?? undefined}>
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^\d\s]/g, '').slice(0, 7))}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="123456"
            invalid={Boolean(error)}
            disabled={verifying}
            autoFocus
            style={{ letterSpacing: '0.3em', fontFamily: 'var(--font-mono)' }}
          />
        </Field>
        <div className="row" style={{ gap: 8 }}>
          <Button type="submit" variant="primary" icon={<KeyRound size={15} />} loading={verifying}>Turn on</Button>
          <Button type="button" variant="ghost" disabled={verifying} onClick={() => { setSetup(null); setCode(''); setError(null); }}>
            Cancel
          </Button>
        </div>
      </form>
    </div>
  );
}
