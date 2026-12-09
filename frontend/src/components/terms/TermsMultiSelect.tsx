/**
 * A searchable multi-select of one Terms Type's master terms (owner 2026-12-03: for each Terms
 * Type a dropdown in which any number of its terms can be chosen). Ticking a term puts it on the
 * PO after the ones of its type already there, so the order chosen is the order printed (until a
 * row is moved); unticking takes it off. The list stays open for more picks, filters on every word
 * typed (code or text), shows each term's whole text, and can take a text typed for this PO only.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Plus, Search } from 'lucide-react';
import { Button, Popover, Textarea } from '../ui';
import { filterTermOptions, type TermOption, type TermsTypeOption } from '../../lib/poTerms';

const TEXT_MAX = 2000;

/** The ticked box of an option (a picture: the option itself is the control). */
function Tick({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      style={{
        width: 16, height: 16, flexShrink: 0, marginTop: 1, display: 'grid', placeItems: 'center',
        borderRadius: 3, border: `1.5px solid ${on ? 'var(--accent)' : 'var(--border-strong, var(--border))'}`,
        background: on ? 'var(--accent)' : 'var(--surface-1, transparent)', color: '#fff',
      }}
    >
      {on && <Check size={11} strokeWidth={3} />}
    </span>
  );
}

/** The options of the open list: every term shown in full, the ones on the PO ticked. */
export function TermsOptionList({
  listId, terms, picked, highlight, onToggle, onHighlight, emptyText,
}: {
  listId: string;
  terms: readonly TermOption[];
  picked: ReadonlySet<number>;
  highlight: number;
  onToggle: (term: TermOption) => void;
  onHighlight?: (index: number) => void;
  emptyText: string;
}) {
  return (
    <div id={listId} role="listbox" aria-multiselectable="true" style={{ overflowY: 'auto', flex: 1, padding: 4 }}>
      {terms.length === 0 && (
        <div style={{ padding: '14px 12px', fontSize: 'var(--fs-13)', color: 'var(--text-3)', textAlign: 'center' }}>{emptyText}</div>
      )}
      {terms.map((t, i) => {
        const on = picked.has(t.id);
        return (
          <button
            key={t.id}
            id={`${listId}-${i}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={on}
            className={`option ${i === highlight ? 'is-active' : ''}`}
            style={{ alignItems: 'flex-start' }}
            onMouseEnter={() => onHighlight?.(i)}
            onClick={() => onToggle(t)}
          >
            <Tick on={on} />
            <span className="grow" style={{ minWidth: 0 }}>
              <span style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <span className="cell-code" style={{ color: 'var(--text-1)' }}>{t.code}</span>
                {t.isDefault && <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-4)' }}>default</span>}
                {t.isIncomplete && <span style={{ fontSize: 'var(--fs-11)', color: 'var(--warning-text, #92400e)' }}>incomplete text</span>}
              </span>
              <span style={{ display: 'block', fontSize: 'var(--fs-13)', color: 'var(--text-1)', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
                {t.text}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function TermsMultiSelect({
  type, picked, summary, onToggle, onAddText, disabled,
}: {
  type: TermsTypeOption;
  /** The master terms of this type on the PO. */
  picked: readonly number[];
  /** What the closed control says (e.g. "2 selected: PT, PT3"); blank shows the placeholder. */
  summary: string;
  onToggle: (term: TermOption) => void;
  /** A text typed for this PO only, under this type. */
  onAddText?: (text: string) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const shown = filterTermOptions(type.terms, query);
  const pickedSet = new Set(picked);

  useEffect(() => { setHighlight(0); }, [query]);
  const close = useCallback(() => { setOpen(false); setQuery(''); setTyping(false); setText(''); }, []);
  const addText = () => {
    if (!onAddText || !text.trim()) return;
    onAddText(text.trim());
    setText('');
    setTyping(false);
  };

  return (
    <div style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className="input"
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, textAlign: 'left', width: '100%' }}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`${type.name}: choose terms${summary ? ` (${summary})` : ''}`}
      >
        <span className="truncate" style={{ color: summary ? 'var(--text-1)' : 'var(--text-4)', minWidth: 0 }}>
          {summary || (type.terms.length > 0 ? `Choose ${type.name}…` : 'No terms of this type in the master')}
        </span>
        <ChevronDown size={14} style={{ flexShrink: 0, color: 'var(--text-3)' }} aria-hidden />
      </button>

      <Popover anchorRef={triggerRef} open={open} onClose={close} matchAnchorWidth minWidth={380} label={`${type.name} terms`}>
        <div style={{ display: 'flex', flexDirection: 'column', maxHeight: 420 }}>
          <div style={{ padding: 8, borderBottom: '1px solid var(--border-subtle)', display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <Search size={14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-4)' }} aria-hidden />
              <input
                autoFocus
                className="input input-sm"
                style={{ paddingLeft: 30 }}
                value={query}
                placeholder={`Search ${type.name} by code or text…`}
                onChange={(e) => setQuery(e.target.value)}
                role="combobox"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={shown[highlight] ? `${listId}-${highlight}` : undefined}
                aria-label={`Search ${type.name}`}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((h) => Math.min(h + 1, shown.length - 1)); }
                  else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
                  else if (e.key === 'Enter') { e.preventDefault(); const t = shown[highlight]; if (t) onToggle(t); }
                }}
              />
            </div>
            <span style={{ fontSize: 'var(--fs-11)', color: 'var(--text-3)', whiteSpace: 'nowrap' }} aria-live="polite">
              {pickedSet.size} of {type.terms.length} ticked
            </span>
          </div>

          <TermsOptionList
            listId={listId}
            terms={shown}
            picked={pickedSet}
            highlight={highlight}
            onToggle={onToggle}
            onHighlight={setHighlight}
            emptyText={query.trim() ? `No ${type.name} term matches "${query.trim()}".` : 'No terms of this type in the master.'}
          />

          <div style={{ padding: 8, borderTop: '1px solid var(--border-subtle)' }}>
            {typing ? (
              <div className="stack" style={{ gap: 6 }}>
                <Textarea value={text} rows={2} maxLength={TEXT_MAX} autoFocus aria-label={`Text for this PO only, under ${type.name}`}
                          placeholder={`A ${type.name} text for this purchase order only`} onChange={(e) => setText(e.target.value)} />
                <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                  <Button variant="ghost" size="sm" onClick={() => { setTyping(false); setText(''); }}>Cancel</Button>
                  <Button variant="secondary" size="sm" icon={<Plus size={13} />} disabled={!text.trim()} onClick={addText}>Add this text</Button>
                </div>
              </div>
            ) : (
              <div className="row" style={{ gap: 6, justifyContent: 'space-between' }}>
                {onAddText ? (
                  <Button variant="link" size="xs" icon={<Plus size={12} />} onClick={() => setTyping(true)}>Type a text for this PO only…</Button>
                ) : <span />}
                <Button variant="secondary" size="sm" onClick={() => { close(); triggerRef.current?.focus(); }}>Done</Button>
              </div>
            )}
          </div>
        </div>
      </Popover>
    </div>
  );
}
