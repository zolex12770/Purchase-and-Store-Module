/**
 * Pieces the Job Work screens share (package p2-jw, 2026-11-28): the item cell of a form
 * (pick from the item master, or type a description when the material is not in the master),
 * the unit list from the UOM lookups, today's local date, the status badge.
 *
 * Every create / receive form posts the backend's own snake_case fields with numeric
 * supplier_id / item_id from the pickers; numbers are always issued by the server.
 */
import { useState } from 'react';
import { Search, X } from 'lucide-react';
import { Badge, Button, Input, Select } from '../../components/ui';
import { ItemPickerDialog } from '../../components/ItemPickerDialog';
import { useLookupOptions, type ItemOption } from '../../lib/masters';

export function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface PickedItem {
  id: number;
  code: string;
  description: string;
  uom: string;
  stock: number | null;
}

export function pickedFrom(item: ItemOption): PickedItem {
  const stock = item.live_stock_qty === null || item.live_stock_qty === undefined ? null : Number(item.live_stock_qty);
  return {
    id: item.id,
    code: item.item_code,
    description: item.item_description,
    uom: item.uom_code || item.uom_name || '',
    stock: Number.isFinite(stock as number) ? (stock as number) : null,
  };
}

/** An item from the master, or (when the material is not in the master) a typed description. */
export function ItemCell({
  item, text, onPick, onText, invalid, showStock,
}: {
  item: PickedItem | null;
  text: string;
  onPick: (item: PickedItem | null) => void;
  onText: (text: string) => void;
  invalid?: boolean;
  showStock?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 }}>
      {item ? (
        <div style={{ flex: 1, minWidth: 0, border: '1px solid var(--border-1)', borderRadius: 'var(--radius-sm)', padding: '5px 8px', background: 'var(--surface-2)' }}>
          <div style={{ fontWeight: 600, fontSize: 'var(--fs-12)', fontFamily: 'var(--font-mono)' }}>{item.code}</div>
          <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {item.description}{showStock && item.stock !== null ? ` · stock ${item.stock} ${item.uom}` : ''}
          </div>
        </div>
      ) : (
        <Input value={text} onChange={(e) => onText(e.target.value)} placeholder="Pick from master, or type description" invalid={invalid} />
      )}
      {item ? (
        <Button type="button" variant="ghost" size="sm" icon={<X size={14} />} onClick={() => onPick(null)} title="Clear the item">Clear</Button>
      ) : (
        <Button type="button" variant="secondary" size="sm" icon={<Search size={14} />} onClick={() => setOpen(true)}>Item</Button>
      )}
      <ItemPickerDialog
        open={open}
        onClose={() => setOpen(false)}
        selectedId={item?.id ?? null}
        onSelect={(it) => { onPick(pickedFrom(it)); setOpen(false); }}
      />
    </div>
  );
}

/** Units from the UOM lookups (short names), plus the value already chosen. */
export function UomSelect({ value, onChange, invalid }: { value: string; onChange: (v: string) => void; invalid?: boolean }) {
  const { options } = useLookupOptions('UOM');
  const labels = Array.from(new Set([...options.map((o) => o.label), value].filter(Boolean)));
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} invalid={invalid}>
      <option value="">Unit…</option>
      {labels.map((l) => <option key={l} value={l}>{l}</option>)}
    </Select>
  );
}

export function JwStatusBadge({ status }: { status: string | null | undefined }) {
  const s = String(status || '').toLowerCase();
  if (s === 'completed' || s === 'closed' || s === 'close') return <Badge tone="success" dot>{status}</Badge>;
  if (s.includes('partial')) return <Badge tone="warning" dot>{status}</Badge>;
  return <Badge tone="neutral" dot>{status || 'Open'}</Badge>;
}

export function SourceBadge({ source }: { source: string | null | undefined }) {
  return source === 'ERP' ? <Badge tone="info">ERP</Badge> : <Badge tone="neutral">Sheet</Badge>;
}

/** The backend's 422 for a statutory print lists what is missing; this turns it into one line. */
export function missingFieldsText(details: Record<string, unknown> | undefined): string | null {
  const m = details?.missingFields;
  return Array.isArray(m) && m.length > 0 ? `Missing: ${m.join(', ')}.` : null;
}
