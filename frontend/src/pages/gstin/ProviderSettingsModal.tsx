import { useState } from 'react';
import {
  PlugZap, CheckCircle2, XCircle, AlertTriangle, ShieldCheck, ChevronDown, ChevronRight, Copy, Check, ExternalLink,
} from 'lucide-react';
import { Modal, Button, Badge, Banner } from '../../components/ui';
import { PROVIDER_SETUP_LINES, type ProviderInfo, type ConnectionCheckResult } from '../../lib/gstin';

interface ProviderSettingsModalProps {
  open: boolean;
  onClose: () => void;
  info: ProviderInfo | null;
  onCheck: () => void;
  checking: boolean;
  result: ConnectionCheckResult | null;
}

const codeBox = {
  display: 'block',
  margin: '8px 0',
  padding: '10px 12px',
  background: 'var(--bg-inset, #f3f4f6)',
  borderRadius: 6,
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: 'var(--text-xs)',
  whiteSpace: 'pre-wrap' as const,
  overflowWrap: 'anywhere' as const,
  border: '1px solid var(--border-subtle, #e5e7eb)',
};

const stepList = {
  margin: '6px 0 0',
  paddingLeft: 22,
  fontSize: 'var(--text-sm)',
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 8,
};

export function ProviderSettingsModal({
  open,
  onClose,
  info,
  onCheck,
  checking,
  result,
}: ProviderSettingsModalProps) {
  const [cleartaxOpen, setCleartaxOpen] = useState(false);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copyToClipboard = (text: string, key: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  if (!info) return null;

  const vs = info.verificationState ?? (info.connected ? 'CONNECTED' : 'NOT_CONNECTED');
  const isConnected = vs === 'CONNECTED';
  const isError = vs === 'CONNECTION_ERROR';
  const isNotVerified = vs === 'NOT_VERIFIED';

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="GSTIN Data Provider Settings (Admin Only)"
      subtitle="Configure and test API credentials for live GSTIN taxpayer verification"
      size="lg"
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center' }}>
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
            Settings file: <code>{info.settingsFile ?? 'backend/.env'}</code>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="secondary" onClick={onClose} disabled={checking}>
              Close
            </Button>
            <Button variant="primary" icon={<PlugZap size={14} />} onClick={onCheck} disabled={checking}>
              {checking ? 'Checking Connection…' : 'Check Connection'}
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
        {/* Status card */}
        <div
          style={{
            padding: 'var(--sp-3) var(--sp-4)',
            borderRadius: 8,
            border: `1px solid ${isConnected ? 'var(--success-border, #10b981)' : isError ? 'var(--danger-border, #ef4444)' : isNotVerified ? 'var(--warning-border, #f59e0b)' : 'var(--border)'}`,
            background: isConnected ? 'rgba(16, 185, 129, 0.05)' : isError ? 'rgba(239, 68, 68, 0.05)' : isNotVerified ? 'rgba(245, 158, 11, 0.05)' : 'var(--bg-inset)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {isConnected && <CheckCircle2 size={18} style={{ color: '#10b981' }} />}
              {isError && <XCircle size={18} style={{ color: '#ef4444' }} />}
              {isNotVerified && <AlertTriangle size={18} style={{ color: '#f59e0b' }} />}
              {!isConnected && !isError && !isNotVerified && <PlugZap size={18} style={{ color: '#6b7280' }} />}
              <span style={{ fontWeight: 700, fontSize: 'var(--text-md)' }}>
                Provider Status:
              </span>
              <Badge tone={isConnected ? 'success' : isError ? 'danger' : isNotVerified ? 'warning' : 'neutral'}>
                {isConnected ? 'Connected & Verified' : isError ? 'Connection Error' : isNotVerified ? 'Configured (Not Verified)' : 'Not Connected'}
              </Badge>
            </div>

            {info.environment && (
              <Badge tone={info.environment === 'LIVE' ? 'success' : 'warning'}>
                {info.environment === 'LIVE' ? 'Live Environment' : 'Test Environment'}
              </Badge>
            )}
          </div>

          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>
            Active Provider Connector: <strong>{info.providerName || 'None configured'}</strong>
            {info.chosen && ` (Configured as ${info.chosen})`}
          </div>

          {info.note && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              {info.note}
            </div>
          )}

          {info.lastTestedAt && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Last tested: {new Date(info.lastTestedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
            </div>
          )}

          {info.lastError && (
            <Banner tone="danger">
              Last Error: {info.lastError}
            </Banner>
          )}

          {result && (
            <div style={{ marginTop: 4 }}>
              <Banner tone={result.ok ? 'info' : 'danger'}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  {result.ok ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
                  <span>{result.message}</span>
                </div>
              </Banner>
            </div>
          )}
        </div>

        {/* Missing variables notice */}
        {info.missing.length > 0 && (
          <Banner tone="warning">
            <strong>Missing Environment Variables:</strong> The following variables are not defined in <code>{info.settingsFile ?? 'backend/.env'}</code>:
            <ul style={{ margin: '4px 0 0', paddingLeft: 20 }}>
              {info.missing.map((m) => (
                <li key={m}><code style={{ fontWeight: 700 }}>{m}</code></li>
              ))}
            </ul>
          </Banner>
        )}

        {/* Security and Credentials Note */}
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <ShieldCheck size={16} style={{ color: '#10b981', flexShrink: 0 }} />
          <span>
            API keys and client secrets are stored securely in the server environment and never transmitted to or exposed in the browser.
            Changes to <code>{info.settingsFile ?? 'backend/.env'}</code> are automatically detected without restarting the server.
          </span>
        </div>

        {/* Collapsible Provider Instructions */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', color: 'var(--text-primary)' }}>
            Provider Configuration Guides
          </div>

          {/* Option A: ClearTax */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 6, overflow: 'hidden' }}>
            <button
              type="button"
              onClick={() => setCleartaxOpen(!cleartaxOpen)}
              style={{
                width: '100%',
                padding: 'var(--sp-2) var(--sp-3)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                background: 'var(--bg-surface)',
                border: 'none',
                cursor: 'pointer',
                textAlign: 'left',
                fontWeight: 600,
                fontSize: 'var(--text-sm)',
              }}
            >
              <span>Option A: ClearTax GST API</span>
              {cleartaxOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            </button>

            {cleartaxOpen && (
              <div style={{ padding: 'var(--sp-3)', background: 'var(--bg-inset)', borderTop: '1px solid var(--border-subtle)' }}>
                <ol style={stepList}>
                  <li>Ensure your ClearTax workspace has the <strong>GST</strong> product and API access enabled for <em>Get Taxpayer Profile</em>.</li>
                  <li>In Clear (app.clear.in), create an API Client for this ERP and copy the <strong>Client Secret</strong>.</li>
                  <li>Find the <strong>Taxable Entity ID</strong> from the GSTIN dashboard URL in ClearTax.</li>
                  <li>Add these lines to your server <code>backend/.env</code>:</li>
                </ol>
                <div style={{ position: 'relative' }}>
                  <code style={codeBox}>{PROVIDER_SETUP_LINES.CLEARTAX.join('\n')}</code>
                  <Button
                    size="xs"
                    variant="ghost"
                    style={{ position: 'absolute', top: 12, right: 8 }}
                    icon={copiedKey === 'cleartax' ? <Check size={12} /> : <Copy size={12} />}
                    onClick={() => copyToClipboard(PROVIDER_SETUP_LINES.CLEARTAX.join('\n'), 'cleartax')}
                  >
                    {copiedKey === 'cleartax' ? 'Copied' : 'Copy'}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {/* Option B: Sandbox.co.in */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 6, overflow: 'hidden' }}>
            <button
              type="button"
              onClick={() => setSandboxOpen(!sandboxOpen)}
              style={{
                width: '100%',
                padding: 'var(--sp-2) var(--sp-3)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                background: 'var(--bg-surface)',
                border: 'none',
                cursor: 'pointer',
                textAlign: 'left',
                fontWeight: 600,
                fontSize: 'var(--text-sm)',
              }}
            >
              <span>Option B: Sandbox.co.in GST API (Recommended for quick setup)</span>
              {sandboxOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            </button>

            {sandboxOpen && (
              <div style={{ padding: 'var(--sp-3)', background: 'var(--bg-inset)', borderTop: '1px solid var(--border-subtle)' }}>
                <ol style={stepList}>
                  <li>
                    Register at <a href="https://accounts.sandbox.co.in" target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }}>accounts.sandbox.co.in <ExternalLink size={12} style={{ display: 'inline' }} /></a>.
                  </li>
                  <li>Under <em>Settings → API Keys</em>, generate a <strong>Live</strong> API Key (starts with <code>key_live_</code>) and Secret. Note that test keys (<code>key_test_</code>) return sample data only.</li>
                  <li>Add these lines to your server <code>backend/.env</code>:</li>
                </ol>
                <div style={{ position: 'relative' }}>
                  <code style={codeBox}>{PROVIDER_SETUP_LINES.SANDBOX.join('\n')}</code>
                  <Button
                    size="xs"
                    variant="ghost"
                    style={{ position: 'absolute', top: 12, right: 8 }}
                    icon={copiedKey === 'sandbox' ? <Check size={12} /> : <Copy size={12} />}
                    onClick={() => copyToClipboard(PROVIDER_SETUP_LINES.SANDBOX.join('\n'), 'sandbox')}
                  >
                    {copiedKey === 'sandbox' ? 'Copied' : 'Copy'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
