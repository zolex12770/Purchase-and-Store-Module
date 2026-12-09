/**
 * The advanced filter panel of the Inventory registers (p3-invsync): a collapsible row of
 * filter fields that are sent to the server, combinable, with Apply and Clear. The panel
 * holds a draft; nothing is fetched until Apply (or Enter), so typing a document number
 * does not send a query per keystroke against a large register.
 *
 * Each register lists only the fields its rows hold data for (AdvancedField[]).
 */
import { useEffect, useState } from 'react';
import { SlidersHorizontal, RotateCcw, Check, Calendar } from 'lucide-react';
import { Button, Input, Select } from './ui';
import { DATE_PRESETS, datePresetKeyFor, type DatePresetKey } from '../lib/format';

export interface AdvancedField {
  key: string;
  label: string;
  type?: 'text' | 'select' | 'date';
  placeholder?: string;
  options?: { value: string; label: string }[];
}

export type AdvancedValues = Record<string, string>;

/** The active (non-empty) values, trimmed: what is sent to the server. */
export function activeValues(values: AdvancedValues): AdvancedValues {
  const out: AdvancedValues = {};
  for (const [k, v] of Object.entries(values)) if (v != null && String(v).trim() !== '') out[k] = String(v).trim();
  return out;
}

export function AdvancedFilters({
  fields, values, onApply, defaultOpen = false, summary,
}: {
  fields: AdvancedField[];
  values: AdvancedValues;
  onApply: (next: AdvancedValues) => void;
  defaultOpen?: boolean;
  /** The filtered totals line, shown under the fields. */
  summary?: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState<AdvancedValues>(values);

  const hasDateFields = fields.some((f) => f.key === 'dateFrom' || f.key === 'fromDate');
  const fromKey = fields.some((f) => f.key === 'dateFrom') ? 'dateFrom' : 'fromDate';
  const toKey = fields.some((f) => f.key === 'dateTo') ? 'dateTo' : 'toDate';
  // The preset the applied dates already are, so a register opened with dates names its preset.
  const [selectedPreset, setSelectedPreset] = useState<DatePresetKey>(() => datePresetKeyFor(values[fromKey], values[toKey]));

  // Follow resets made elsewhere (a tab change clears the filters).
  useEffect(() => {
    setDraft(values);
    if (!values[fromKey] && !values[toKey]) {
      setSelectedPreset('ALL');
    }
  }, [values, fromKey, toKey]);

  const active = Object.keys(activeValues(values)).filter((k) => fields.some((f) => f.key === k)).length;
  const apply = () => onApply(activeValues(draft));
  const clear = () => {
    setDraft({});
    setSelectedPreset('ALL');
    onApply({});
  };

  const handlePresetChange = (presetKey: DatePresetKey) => {
    setSelectedPreset(presetKey);
    const preset = DATE_PRESETS.find((p) => p.key === presetKey);
    if (!preset) return;

    if (presetKey === 'CUSTOM') {
      setOpen(true);
      return;
    }

    const range = preset.getRange();
    const nextDraft = { ...draft };
    if (range.dateFrom) nextDraft[fromKey] = range.dateFrom;
    else delete nextDraft[fromKey];

    if (range.dateTo) nextDraft[toKey] = range.dateTo;
    else delete nextDraft[toKey];

    setDraft(nextDraft);
    onApply(activeValues(nextDraft));
  };

  return (
    <div style={{ borderBottom: '1px solid var(--border-subtle)' }}>
      <div className="row" style={{ gap: 'var(--sp-2)', padding: 'var(--sp-2) var(--sp-3)', flexWrap: 'wrap', alignItems: 'center' }}>
        <Button variant={active ? 'secondary' : 'ghost'} size="sm" icon={<SlidersHorizontal size={14} />} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          Advanced filters{active ? ` (${active})` : ''}
        </Button>

        {hasDateFields && (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Calendar size={14} style={{ color: 'var(--text-muted)' }} />
            <div style={{ width: 160 }}>
              <Select
                value={selectedPreset}
                onChange={(e) => handlePresetChange(e.target.value as DatePresetKey)}
                aria-label="Date range preset"
              >
                {DATE_PRESETS.map((p) => (
                  <option key={p.key} value={p.key}>{p.label}</option>
                ))}
              </Select>
            </div>
          </div>
        )}

        {active > 0 && (
          <Button variant="ghost" size="sm" icon={<RotateCcw size={14} />} onClick={clear}>Clear all</Button>
        )}
        {summary && <span style={{ marginLeft: 'auto', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{summary}</span>}
      </div>
      {open && (
        <form
          onSubmit={(e) => { e.preventDefault(); apply(); }}
          style={{
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 'var(--sp-2)',
            padding: '0 var(--sp-3) var(--sp-3)', alignItems: 'end',
          }}
        >
          {fields.map((f) => (
            <label key={f.key} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 'var(--text-xs)', fontWeight: 600 }}>
              {f.label}
              {f.type === 'select' ? (
                <Select value={draft[f.key] ?? ''} onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))} aria-label={f.label}>
                  <option value="">{f.placeholder ?? 'All'}</option>
                  {(f.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              ) : (
                <Input
                  type={f.type === 'date' ? 'date' : 'text'}
                  value={draft[f.key] ?? ''}
                  placeholder={f.placeholder}
                  aria-label={f.label}
                  onChange={(e) => {
                    if (f.type === 'date') setSelectedPreset('CUSTOM');
                    setDraft((d) => ({ ...d, [f.key]: e.target.value }));
                  }}
                />
              )}
            </label>
          ))}
          <div className="row" style={{ gap: 'var(--sp-2)' }}>
            <Button type="submit" variant="primary" size="sm" icon={<Check size={14} />}>Apply</Button>
            <Button type="button" variant="ghost" size="sm" onClick={clear}>Clear</Button>
          </div>
        </form>
      )}
    </div>
  );
}
