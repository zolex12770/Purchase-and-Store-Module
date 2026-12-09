/**
 * A purchase order's Terms & Conditions as the PO prints them: grouped by type in print order,
 * "type : text", with where each row came from. With `editable` (po_terms.edit on a new or draft
 * PO, po_terms.adjust in an amendment) every Terms Type of the master gets its own searchable
 * multi-select (owner 2026-12-03: any number of terms of each type), and a row can be moved within
 * its type, its text edited or restored to the master's, or removed; a text can be typed for the PO.
 */
import { useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, RotateCcw, Trash2, AlertTriangle } from 'lucide-react';
import { Badge, Button, Textarea } from '../ui';
import { TermsMultiSelect } from './TermsMultiSelect';
import {
  groupTermsByType, isEdited, masterChangedSince, sourceLabel, moveTerm, editTermText, removeTerm, addTypedTerm,
  toggleMasterTerm, termsBlocks, pickedSummary, notInMasterNow,
  type PoTermDraft, type TermsTypeOption, type TermOption,
} from '../../lib/poTerms';
import type { Tone } from '../../lib/status';

const TEXT_MAX = 2000;

const SOURCE_TONE: Record<string, Tone> = {
  Supplier: 'info', Default: 'neutral', Edited: 'warning', Added: 'progress', Typed: 'progress', 'Before T&C master': 'closed',
};

/** The amber badge of a text cut off in the owner's source list (a warning, never a block). */
export function IncompleteBadge() {
  return (
    <Badge tone="warning" icon={<AlertTriangle size={11} />} title="This text was cut off in the source list. Check it against the original before the PO goes out.">
      Incomplete text
    </Badge>
  );
}

export function PoTermsEditor({
  rows, onChange, editable, options, emptyText = 'No terms on this purchase order.',
}: {
  rows: PoTermDraft[];
  onChange?: (rows: PoTermDraft[]) => void;
  editable: boolean;
  /** The active master (GET /terms/options); needed to add terms. */
  options?: TermsTypeOption[];
  emptyText?: string;
}) {
  const groups = groupTermsByType(rows);
  if (editable) return <TermsByType rows={rows} onChange={(next) => onChange?.(next)} options={options} emptyText={emptyText} />;

  return (
    <div className="stack" style={{ gap: 'var(--sp-3)' }}>
      {groups.length === 0 ? (
        <div className="cell-muted" style={{ fontSize: 'var(--text-sm)', padding: 'var(--sp-2) 0' }}>{emptyText}</div>
      ) : (
        <div className="table-wrap" style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)' }}>
          <table className="table table-compact" aria-label="Terms and conditions">
            <tbody>
              {groups.map((g) => g.rows.map((r, i) => (
                <tr key={r.uid}>
                  <td style={{ width: 210, fontWeight: 600, verticalAlign: 'top', whiteSpace: 'normal' }}>
                    {i === 0 ? g.typeName : ''}
                  </td>
                  <td style={{ width: 96, verticalAlign: 'top' }} className="cell-code">{r.termCode || '—'}</td>
                  <td style={{ verticalAlign: 'top', whiteSpace: 'normal' }}>
                    <span style={{ overflowWrap: 'anywhere' }}>{r.text}</span>
                    <div className="row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                      <Badge tone={SOURCE_TONE[sourceLabel(r)] ?? 'neutral'} plain>{sourceLabel(r)}</Badge>
                      {r.isIncomplete && <IncompleteBadge />}
                      {masterChangedSince(r) && (
                        <span className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }} title={r.masterText ?? undefined}>
                          The master text has changed since; this order keeps its own.
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              )))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * The terms being chosen: one block per Terms Type in print order, each with its multi-select and
 * the rows of that type on the PO, numbered as they print.
 */
function TermsByType({
  rows, onChange, options, emptyText,
}: { rows: PoTermDraft[]; onChange: (rows: PoTermDraft[]) => void; options?: TermsTypeOption[]; emptyText: string }) {
  const [editingUid, setEditingUid] = useState<string | null>(null);
  const blocks = termsBlocks(rows, options);
  // A type that takes one term (its caption says so) has its row replaced by the term ticked.
  const toggle = (type: TermsTypeOption, term: TermOption) => onChange(toggleMasterTerm(rows, type, term).rows);

  if (blocks.length === 0) {
    return <div className="cell-muted" style={{ fontSize: 'var(--text-sm)', padding: 'var(--sp-2) 0' }}>{options ? emptyText : 'Loading the Terms & Conditions master…'}</div>;
  }
  return (
    <div className="table-wrap" style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)' }} aria-label="Terms and conditions by type">
      {blocks.map((b, bi) => (
        <section
          key={b.termsTypeId}
          aria-label={b.typeName}
          style={{ padding: 'var(--sp-3)', borderTop: bi === 0 ? 'none' : '1px solid var(--border-subtle)' }}
        >
          <div className="row" style={{ gap: 'var(--sp-3)', alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <div style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{b.typeName}</div>
              <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>
                {b.type
                  ? `${b.rows.length} on this PO · ${b.type.terms.length} in the master${b.type.allowMultiple ? '' : ' · one term per PO'}`
                  : `${b.rows.length} on this PO · ${options ? 'type no longer active in the master' : 'loading its list…'}`}
              </div>
            </div>
            {b.type && (
              <div style={{ flex: '2 1 360px', minWidth: 0, maxWidth: 620 }}>
                <TermsMultiSelect
                  type={b.type}
                  picked={b.rows.filter((r) => r.termId != null).map((r) => r.termId!)}
                  summary={pickedSummary(b.rows)}
                  onToggle={(term) => toggle(b.type!, term)}
                  onAddText={(text) => onChange(addTypedTerm(rows, b.type!, text))}
                />
              </div>
            )}
          </div>
          {b.rows.length > 0 && (
            <table className="table table-compact" style={{ marginTop: 'var(--sp-2)' }} aria-label={`${b.typeName} on this purchase order`}>
              <tbody>
                {b.rows.map((r, i) => (
                  <tr key={r.uid}>
                    <td style={{ width: 34, verticalAlign: 'top' }} className="cell-muted">{i + 1}.</td>
                    <td style={{ width: 96, verticalAlign: 'top' }} className="cell-code">{r.termCode || '—'}</td>
                    <td style={{ verticalAlign: 'top', whiteSpace: 'normal' }}>
                      {editingUid === r.uid ? (
                        <Textarea
                          value={r.text}
                          rows={3}
                          maxLength={TEXT_MAX}
                          autoFocus
                          aria-label={`Text of ${b.typeName} term ${r.termCode || ''}`}
                          onChange={(e) => onChange(editTermText(rows, r.uid, e.target.value))}
                          onBlur={() => setEditingUid(null)}
                        />
                      ) : (
                        <span style={{ overflowWrap: 'anywhere' }}>{r.text}</span>
                      )}
                      <div className="row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                        <Badge tone={SOURCE_TONE[sourceLabel(r)] ?? 'neutral'} plain>{sourceLabel(r)}</Badge>
                        {r.isIncomplete && <IncompleteBadge />}
                        {notInMasterNow(r, b.type) && (
                          <Badge tone="closed" plain title="Switched off in the Terms & Conditions master since. The PO keeps it; once removed it cannot be chosen again.">
                            Not in the master now
                          </Badge>
                        )}
                        {isEdited(r) && (
                          <Button variant="link" size="xs" icon={<RotateCcw size={11} />}
                                  onClick={() => onChange(editTermText(rows, r.uid, r.masterText ?? r.text))}>
                            Restore master text
                          </Button>
                        )}
                      </div>
                    </td>
                    <td style={{ width: 132, verticalAlign: 'top' }} className="right">
                      <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }}>
                        <Button variant="ghost" size="sm" icon={<ArrowUp size={13} />} title="Move up" aria-label="Move up"
                                disabled={i === 0} onClick={() => onChange(moveTerm(rows, r.uid, -1))} />
                        <Button variant="ghost" size="sm" icon={<ArrowDown size={13} />} title="Move down" aria-label="Move down"
                                disabled={i === b.rows.length - 1} onClick={() => onChange(moveTerm(rows, r.uid, 1))} />
                        <Button variant="ghost" size="sm" icon={<Pencil size={13} />} title="Edit the text for this PO" aria-label="Edit text"
                                onClick={() => setEditingUid(editingUid === r.uid ? null : r.uid)} />
                        <Button variant="ghost" size="sm" icon={<Trash2 size={13} />} title="Remove from this PO" aria-label="Remove"
                                onClick={() => onChange(removeTerm(rows, r.uid))} />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      ))}
    </div>
  );
}
