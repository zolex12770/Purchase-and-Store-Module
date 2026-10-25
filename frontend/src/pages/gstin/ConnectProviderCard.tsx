/**
 * "Connect automatic lookup": shown on the GSTIN Lookup page while no GSTIN data provider is
 * connected (or only test keys are). Everyone sees that Search cannot fetch details yet and whom to
 * ask; an administrator (system.admin) sees exactly what to set up, where the keys go on the server
 * (names and placeholders only — the keys never travel through the browser), and a "Check
 * connection" button that signs in to the provider without spending a lookup.
 */
import { PlugZap, ExternalLink, CheckCircle2, XCircle } from 'lucide-react';
import { Button, Card, Banner } from '../../components/ui';
import { PROVIDER_SETUP_LINES, type ProviderInfo, type ConnectionCheckResult } from '../../lib/gstin';

const code = {
  display: 'block', margin: '6px 0 0', padding: '8px 10px', background: 'var(--bg-inset)', borderRadius: 6,
  fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
} as const;
const step = { margin: '4px 0 0', paddingLeft: 20, fontSize: 'var(--text-sm)' } as const;

export function ConnectProviderCard({ info, onCheck, checking, result, onOpenPortal, onEnterManually }: {
  info: ProviderInfo;
  onCheck: () => void;
  checking: boolean;
  result: ConnectionCheckResult | null;
  onOpenPortal: () => void;
  onEnterManually?: () => void;
}) {
  const testKeys = info.connected && info.environment === 'TEST';
  return (
    <Card style={{ marginBottom: 'var(--sp-4)' }}>
      <div style={{ padding: 'var(--sp-4)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700 }}>
          <PlugZap size={16} /> Connect automatic lookup
        </div>

        {testKeys ? (
          <Banner tone="warning">
            {info.providerName} is connected with TEST keys: searches return the provider's sample data, which is not a real
            taxpayer record and cannot be saved. Replace them with live keys for real lookups.
          </Banner>
        ) : (
          <div style={{ fontSize: 'var(--text-sm)' }}>
            Search fetches a taxpayer's registration only through a <strong>GSTIN data provider account</strong> that the company
            holds — none is connected to this server yet, so Search can only check the number and show a record already saved.
            ClearTax's free search page and the GST portal ask for a CAPTCHA on every search, so this ERP does not use them
            automatically.
          </div>
        )}

        {!info.isAdmin ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 'var(--text-sm)' }}>
            <div>Ask your ERP administrator to connect a ClearTax GST API or Sandbox GST API account. Until then, verify a GSTIN on the GST portal and enter its details yourself.</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" variant="secondary" icon={<ExternalLink size={13} />} onClick={onOpenPortal}>Verify on the GST Portal</Button>
              {onEnterManually && <Button size="sm" variant="ghost" onClick={onEnterManually}>Enter manually</Button>}
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', fontSize: 'var(--text-sm)' }}>
            {info.missing.length > 0 && (
              <div>
                Missing on this server: <strong style={{ fontFamily: 'var(--font-mono)' }}>{info.missing.join(', ')}</strong>
                {/* The general note points at this panel; only a chosen-but-incomplete provider's note adds anything. */}
                {info.chosen && info.note ? ` — ${info.note}` : ''}
              </div>
            )}

            <div>
              <div style={{ fontWeight: 700 }}>Option A — ClearTax GST API (if the company has a Clear workspace with the GST product)</div>
              <ol style={step}>
                <li>Ask ClearTax (your account manager or integration support) to confirm <strong>in writing</strong> that the GST API <em>Get Taxpayer Profile</em> is enabled for your workspace, and how lookups are charged — ClearTax's documentation lists this API family as no longer supported, so confirm it first.</li>
                <li>In Clear (app.clear.in), a workspace administrator opens <em>Settings → Integrations → API Clients → Create API Client</em>, chooses the workspace that holds the company's GSTIN and the <strong>GST</strong> product, and copies the <strong>client secret</strong> (shown once). Create a client <strong>for this ERP only</strong>: every new token from a secret cancels the previous one, so a secret shared with another system breaks both. If the client restricts IP addresses, allow this ERP server's public IP.</li>
                <li>Find the <strong>taxable entity id</strong>: the id of the company's own GSTIN in that workspace — in ClearTax's GST screens it is the part of the page address after <code>/gstr/</code> (not the business id). ClearTax support can confirm it.</li>
                <li>Add these lines to the settings file below:<code style={code}>{PROVIDER_SETUP_LINES.CLEARTAX.join('\n')}</code></li>
              </ol>
            </div>

            <div>
              <div style={{ fontWeight: 700 }}>Option B — Sandbox.co.in GST API (self-serve account, monthly plan)</div>
              <ol style={step}>
                <li>Create an account at accounts.sandbox.co.in (its free 14-day trial includes live keys for up to 1,000 searches). In the console open <em>Settings → API Keys → Generate</em>, choose <strong>Live</strong>, and copy the key (<code>key_live_…</code>) and the secret (shown once). <code>key_test_</code> keys return sample data only.</li>
                <li>Ask Sandbox (help@sandbox.co.in) to confirm in writing that its public <em>Search GSTIN</em> API needs no separate GSP onboarding for your account, and that keeping the returned details in your own register is allowed.</li>
                <li>Add these lines to the settings file below:<code style={code}>{PROVIDER_SETUP_LINES.SANDBOX.join('\n')}</code></li>
              </ol>
            </div>

            <div>
              Settings file on the ERP server: <strong style={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}>{info.settingsFile ?? 'backend/.env'}</strong>.
              Save it, then press <em>Check connection</em> — {info.restartNeeded ? 'the backend must be restarted first.' : 'no restart is needed.'} Keep the keys only in that file:
              never in chat, e-mail or any ERP field.
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <Button size="sm" variant="primary" icon={<PlugZap size={13} />} onClick={onCheck} disabled={checking}>
                {checking ? 'Checking…' : 'Check connection'}
              </Button>
              <Button size="sm" variant="ghost" icon={<ExternalLink size={13} />} onClick={onOpenPortal}>Verify on the GST Portal</Button>
            </div>
            {result && (
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, color: result.ok ? 'var(--success-text, inherit)' : 'var(--danger-text, inherit)' }}>
                {result.ok ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                <span>{result.message}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
