import { useState } from 'react';
import { Eye, Copy, Check, Maximize2 } from 'lucide-react';
import { Modal, Button, Textarea } from './ui';

/**
 * Compact specification preview trigger for dense ERP tables & sub-rows.
 * Keeps row heights clean while allowing full scrollable inspection + Copy.
 */
export function SpecCell({
  spec,
  itemCode,
  itemName,
  maxPreviewChars = 48,
}: {
  spec?: string | null;
  itemCode?: string | null;
  itemName?: string | null;
  maxPreviewChars?: number;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const value = (spec ?? '').trim();
  if (!value) return null;

  const isLong = value.length > maxPreviewChars || value.includes('\n');
  const preview = isLong ? `${value.replace(/\s+/g, ' ').slice(0, maxPreviewChars).trim()}…` : value;

  const copySpec = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard blocked in insecure context — ignore gracefully */
    }
  };

  return (
    <div
      style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', marginTop: 2, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
      onClick={(e) => e.stopPropagation()}
    >
      <span
        style={{
          maxWidth: 230,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
        title={value}
      >
        {preview}
      </span>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
          padding: '1px 6px',
          borderRadius: 4,
          border: '1px solid var(--border)',
          background: 'var(--surface-2, #f8fafc)',
          color: 'var(--brand-700, var(--ink-700))',
          fontSize: '11px',
          fontWeight: 600,
          cursor: 'pointer',
          lineHeight: '16px',
          flexShrink: 0,
        }}
        title="View full specification"
      >
        <Eye size={11} />
        {isLong ? 'Read More' : 'View Spec'}
      </button>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Item Specification"
        subtitle={[itemCode, itemName].filter(Boolean).join(' — ') || undefined}
        size="md"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={copied ? <Check size={14} /> : <Copy size={14} />}
              onClick={() => void copySpec()}
            >
              {copied ? 'Copied' : 'Copy Specification'}
            </Button>
            <Button variant="primary" size="sm" onClick={() => setOpen(false)}>Close</Button>
          </>
        }
      >
        <div
          style={{
            maxHeight: '60vh',
            overflowY: 'auto',
            padding: '14px 16px',
            background: 'var(--surface-sunken, #f8fafc)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius-sm, 6px)',
            fontSize: '14px',
            lineHeight: 1.65,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            color: 'var(--ink-900, #0f172a)',
            userSelect: 'text',
          }}
        >
          {value}
        </div>
      </Modal>
    </div>
  );
}

/**
 * Compact input + expandable readable popup editor for editable specification fields (PO Form, etc.).
 */
export function SpecEditField({
  value,
  onChange,
  placeholder = 'Specification for this document',
  itemLabel,
  disabled = false,
  title,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  itemLabel?: string;
  disabled?: boolean;
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const [copied, setCopied] = useState(false);

  const openModal = () => {
    setDraft(value);
    setOpen(true);
  };

  const copyDraft = async () => {
    try {
      await navigator.clipboard.writeText(draft);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch { /* ignore */ }
  };

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      <input
        type="text"
        className="input input-sm"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        title={title ?? value}
        style={{ minWidth: 130, flex: 1 }}
      />
      <Button
        type="button"
        variant="ghost"
        size="sm"
        title={disabled ? 'View full specification' : 'Open larger specification editor'}
        onClick={openModal}
      >
        <Maximize2 size={13} />
      </Button>

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={disabled ? 'Item Specification' : 'Edit Item Specification'}
        subtitle={itemLabel || undefined}
        size="md"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={copied ? <Check size={14} /> : <Copy size={14} />}
              onClick={() => void copyDraft()}
              disabled={!draft.trim()}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
            {!disabled && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  onChange(draft);
                  setOpen(false);
                }}
              >
                Apply Specification
              </Button>
            )}
          </>
        }
      >
        <Textarea
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          rows={9}
          placeholder={placeholder}
          style={{ fontSize: '14px', lineHeight: 1.6, minHeight: 200 }}
        />
      </Modal>
    </div>
  );
}
