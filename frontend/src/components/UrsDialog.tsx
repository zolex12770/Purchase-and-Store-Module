/**
 * The URS form (owner directive 5-Dec-2026 "URS SYSTEM IMPLEMENTATION"):
 *   A. two supplier quotations, and the final supplier with the negotiated rate (the quotations stay as quoted);
 *   B. the technical specification (required) and the other specification texts;
 *   C. the purpose ticks (several may apply);
 *   D. the purchase type, the machine and remarks.
 *
 * Opened from an indent line or a Direct-PO line (the form keeps the URS with its line and saves it with the
 * document), from an indent / PO page (saved at once), and from the URS page (edit). HOD, G.M and M.D sign the
 * printed URS by hand: nothing here approves a URS.
 */
import { useId, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { ApiError } from '../lib/api';
import { useLookupOptions } from '../lib/masters';
import {
  URS_LIMITS, URS_PRIORITIES, URS_PURCHASE_TYPES, emptyUrs, emptyUrsLabels, useUrsSupplierSearch, validateUrs,
  type UrsInput, type UrsLabels,
} from '../lib/urs';
import { MachineSelect } from './MachineSelect';
import { HelpStrip, useDebounced } from './simple';
import {
  Banner, Button, Checkbox, Field, IconButton, Modal, QtyInput, SearchSelect, SectionTitle, Select, Textarea, type Option,
} from './ui';

export interface UrsDialogProps {
  open: boolean;
  onClose: () => void;
  /** The URS to show or change; null: a new, empty one. */
  value: UrsInput | null;
  /** The names of the suppliers and the machine in `value`, so they show. */
  labels?: UrsLabels | null;
  /** The form as filled (checked: the technical specification is there, the rates are numbers with their suppliers). */
  onSave: (input: UrsInput, labels: UrsLabels) => void;
  readOnly?: boolean;
  title?: ReactNode;
  /** The item the URS is for, e.g. "ITM-00412 · Hydraulic seal kit". */
  itemLabel?: ReactNode;
  saving?: boolean;
  /** The server's answer to the last save. */
  error?: string | null;
  /** The server's issues of the last save by URS field (technicalSpecification, supplier1Id, machineId ...). */
  fieldErrors?: Readonly<Record<string, string>> | null;
  /** The save button's words: 'Save URS' by default; a form that saves the URS with its document says 'Done'. */
  saveLabel?: string;
  /**
   * Why the machine cannot be changed here, shown in its place (a saved line's machine: the line's machine is
   * the URS's on every save, so a different one chosen here would not last). Null: the machine is chosen here.
   */
  machineLocked?: string | null;
}

/**
 * Mounted only while open, so every opening starts from `value`. A parent that moves the open dialog to
 * another line's URS gives it another `key`.
 */
export function UrsDialog(props: UrsDialogProps) {
  if (!props.open) return null;
  return <UrsDialogBody {...props} />;
}

const SUPPLIERS = [
  { n: 1, id: 'supplier1Id', rate: 'supplier1Rate', uom: 'supplier1UomId', quotation: 'supplier1Quotation', name: 'supplier1Name' },
  { n: 2, id: 'supplier2Id', rate: 'supplier2Rate', uom: 'supplier2UomId', quotation: 'supplier2Quotation', name: 'supplier2Name' },
] as const;

const CARD: CSSProperties = {
  border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: 'var(--space-3) var(--space-4)',
  display: 'flex', flexDirection: 'column', gap: 'var(--space-3)', minWidth: 0,
};
const CARD_TITLE: CSSProperties = { fontSize: 'var(--fs-13)', fontWeight: 600, color: 'var(--text-1)' };
const SECTION: CSSProperties = { marginBottom: 'var(--space-5)' };

function UrsDialogBody({
  onClose, value, labels, onSave, readOnly = false, title, itemLabel, saving = false, error, fieldErrors, saveLabel = 'Save URS',
  machineLocked = null,
}: UrsDialogProps) {
  const [form, setForm] = useState<UrsInput>(() => (value ? { ...value, priorities: { ...value.priorities } } : emptyUrs()));
  const [names, setNames] = useState<UrsLabels>(() => ({ ...emptyUrsLabels(), ...(labels ?? {}) }));
  // The form's own check shows once a save was tried; the server's issue on a field until that field changes.
  const [tried, setTried] = useState(false);
  const [changed, setChanged] = useState<ReadonlySet<string>>(() => new Set());
  const { options: uoms } = useLookupOptions('UOM');
  const radioName = useId();

  const problems = validateUrs(form);
  const problemKeys = Object.keys(problems);
  const issue = (key: string): string | undefined =>
    (tried ? problems[key] : undefined) ?? (changed.has(key) ? undefined : fieldErrors?.[key]);

  const set = <K extends keyof UrsInput>(key: K, v: UrsInput[K]) => {
    setForm((f) => ({ ...f, [key]: v }));
    setChanged((c) => (c.has(key) ? c : new Set(c).add(key)));
  };
  const name = (key: keyof UrsLabels, v: string | null) => setNames((x) => ({ ...x, [key]: v }));

  const save = () => {
    setTried(true);
    if (problemKeys.length > 0) return;
    onSave(form, names);
  };

  const footer = readOnly ? (
    <Button variant="secondary" onClick={onClose}>Close</Button>
  ) : (
    <>
      {tried && problemKeys.length > 0 && (
        <span className="field-error" role="alert" style={{ marginRight: 'auto' }}>
          {problems[problemKeys[0]!]}
          {problemKeys.length > 1 ? ` (and ${problemKeys.length - 1} more)` : ''}
        </span>
      )}
      <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
      <Button variant="primary" onClick={save} loading={saving}>{saveLabel}</Button>
    </>
  );

  return (
    <Modal
      open
      onClose={onClose}
      title={title ?? 'User Requirement Specification (URS)'}
      subtitle={itemLabel}
      size="xl"
      busy={saving}
      // Typing a long specification and losing it to a stray click outside would hurt: only a read-only view closes so.
      closeOnOverlay={readOnly}
      footer={footer}
    >
      {error && <div style={{ marginBottom: 'var(--space-4)' }}><Banner tone="danger">{error}</Banner></div>}
      {!readOnly && (
        <p className="field-hint" style={{ marginTop: 0, marginBottom: 'var(--space-4)' }}>
          Only the technical specification is required: fill the rest as far as you know it.
        </p>
      )}

      {/* A. Suppliers ------------------------------------------------------------------------------ */}
      <div style={SECTION}>
        <SectionTitle>A. Supplier details</SectionTitle>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(280px, 100%), 1fr))', gap: 'var(--space-4)' }}>
          {SUPPLIERS.map((s) => (
            <div key={s.n} style={CARD}>
              <div style={CARD_TITLE}>Supplier {s.n}</div>
              <Field label="Supplier" error={issue(s.id)}>
                <UrsSupplierSelect
                  value={form[s.id]}
                  selectedName={names[s.name]}
                  disabled={readOnly}
                  invalid={Boolean(issue(s.id))}
                  onChange={(id, supplierName) => { set(s.id, id); name(s.name, supplierName); }}
                />
              </Field>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 120px)', gap: 'var(--space-3)' }}>
                <Field label="Quoted rate" error={issue(s.rate)}>
                  <QtyInput
                    value={form[s.rate] ?? ''}
                    placeholder="0.00"
                    readOnly={readOnly}
                    invalid={Boolean(issue(s.rate))}
                    onChange={(e) => set(s.rate, e.target.value)}
                  />
                </Field>
                <Field label="Per unit">
                  <Select
                    value={form[s.uom] ?? ''}
                    placeholder="Unit"
                    options={uoms}
                    disabled={readOnly}
                    onChange={(e) => set(s.uom, e.target.value ? Number(e.target.value) : null)}
                  />
                </Field>
              </div>
              <Field label="Quotation details" error={issue(s.quotation)}>
                <Textarea
                  rows={3}
                  maxLength={URS_LIMITS.quotation}
                  value={form[s.quotation]}
                  readOnly={readOnly}
                  invalid={Boolean(issue(s.quotation))}
                  placeholder="Quotation no. and date, make, delivery, terms"
                  onChange={(e) => set(s.quotation, e.target.value)}
                />
              </Field>
            </div>
          ))}

          <div style={CARD}>
            <div style={CARD_TITLE}>Final choice</div>
            <Field label="Final supplier" error={issue('finalSupplierId')}>
              <UrsSupplierSelect
                value={form.finalSupplierId}
                selectedName={names.finalSupplierName}
                disabled={readOnly}
                invalid={Boolean(issue('finalSupplierId'))}
                onChange={(id, supplierName) => { set('finalSupplierId', id); name('finalSupplierName', supplierName); }}
              />
            </Field>
            {!readOnly && SUPPLIERS.some((s) => form[s.id] != null && form[s.id] !== form.finalSupplierId) && (
              <div className="row" style={{ gap: 'var(--space-3)', flexWrap: 'wrap', marginTop: -6 }}>
                {SUPPLIERS.filter((s) => form[s.id] != null && form[s.id] !== form.finalSupplierId).map((s) => (
                  <Button
                    key={s.n}
                    variant="link"
                    size="xs"
                    onClick={() => { set('finalSupplierId', form[s.id]); name('finalSupplierName', names[s.name]); }}
                  >
                    Same as Supplier {s.n}
                  </Button>
                ))}
              </div>
            )}
            <Field label="Final negotiated rate" error={issue('finalRate')} hint="Supplier 1 and Supplier 2 keep their quoted rates.">
              <QtyInput
                value={form.finalRate ?? ''}
                placeholder="0.00"
                readOnly={readOnly}
                invalid={Boolean(issue('finalRate'))}
                onChange={(e) => set('finalRate', e.target.value)}
              />
            </Field>
          </div>
        </div>
      </div>

      {/* B. Technical ------------------------------------------------------------------------------ */}
      <div style={SECTION}>
        <SectionTitle>B. Technical specifications</SectionTitle>
        <div className="stack" style={{ gap: 'var(--space-4)' }}>
          <Field
            label="Technical specification / description"
            required
            error={issue('technicalSpecification')}
            hint={`What the item is and what it must do: size, material, capacity, make. Up to ${URS_LIMITS.text.toLocaleString('en-IN')} characters.`}
          >
            <Textarea
              rows={5}
              maxLength={URS_LIMITS.text}
              value={form.technicalSpecification}
              readOnly={readOnly}
              invalid={Boolean(issue('technicalSpecification'))}
              onChange={(e) => set('technicalSpecification', e.target.value)}
            />
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(280px, 100%), 1fr))', gap: 'var(--space-4)' }}>
            <Field label="Required specifications" error={issue('requiredSpecification')}>
              <Textarea
                rows={4}
                maxLength={URS_LIMITS.text}
                value={form.requiredSpecification}
                readOnly={readOnly}
                onChange={(e) => set('requiredSpecification', e.target.value)}
              />
            </Field>
            <Field label="Technical remarks" error={issue('technicalRemarks')}>
              <Textarea
                rows={4}
                maxLength={URS_LIMITS.text}
                value={form.technicalRemarks}
                readOnly={readOnly}
                onChange={(e) => set('technicalRemarks', e.target.value)}
              />
            </Field>
            <Field label="Additional details" error={issue('additionalDetails')}>
              <Textarea
                rows={4}
                maxLength={URS_LIMITS.text}
                value={form.additionalDetails}
                readOnly={readOnly}
                onChange={(e) => set('additionalDetails', e.target.value)}
              />
            </Field>
          </div>
        </div>
      </div>

      {/* C. Purpose -------------------------------------------------------------------------------- */}
      <div style={SECTION}>
        <SectionTitle>C. Purpose / priority</SectionTitle>
        <div role="group" aria-label="Purpose / priority" style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1) var(--space-6)' }}>
          {URS_PRIORITIES.map((p) => (
            <Checkbox
              key={p.key}
              label={p.label}
              checked={form.priorities[p.key]}
              disabled={readOnly}
              onChange={(on) => set('priorities', { ...form.priorities, [p.key]: on })}
            />
          ))}
        </div>
        <div className="field-hint" style={{ marginTop: 'var(--space-1)' }}>Tick every purpose that applies.</div>
      </div>

      {/* D. Purchase type, machine ----------------------------------------------------------------- */}
      <div style={SECTION}>
        <SectionTitle>D. Purchase type and machine</SectionTitle>
        <div className="form-grid">
          <Field label="Purchase type" error={issue('purchaseType')}>
            <div role="radiogroup" aria-label="Purchase type" className="row" style={{ gap: 'var(--space-5)', minHeight: 34 }}>
              {URS_PURCHASE_TYPES.map((t) => (
                <label key={t.value} className="check-row" style={readOnly ? { opacity: 0.75, cursor: 'default' } : undefined}>
                  <input
                    type="radio"
                    className="checkbox"
                    name={radioName}
                    value={t.value}
                    checked={form.purchaseType === t.value}
                    disabled={readOnly}
                    onChange={() => set('purchaseType', t.value)}
                  />
                  <span>{t.label}</span>
                </label>
              ))}
            </div>
          </Field>
          <Field label="Machine No." error={issue('machineId')} hint={machineLocked ?? 'The machine this item is for (optional).'}>
            <MachineSelect
              value={form.machineId}
              machineNo={names.machineNo}
              disabled={readOnly || machineLocked != null}
              invalid={Boolean(issue('machineId'))}
              onChange={(id, m) => { set('machineId', id); name('machineNo', m?.name ?? null); }}
            />
          </Field>
          <Field label="Remarks" span="full" error={issue('remarks')}>
            <Textarea
              rows={2}
              maxLength={URS_LIMITS.remarks}
              value={form.remarks}
              readOnly={readOnly}
              onChange={(e) => set('remarks', e.target.value)}
            />
          </Field>
        </div>
      </div>

      <HelpStrip>HOD, G.M and M.D sign the printed URS by hand.</HelpStrip>
    </Modal>
  );
}

/**
 * A supplier of the URS (GET /urs/suppliers: active suppliers, verified first). Not the Supplier Master
 * picker: the people who raise indents hold no supplier.view right, and a URS only needs the name.
 */
function UrsSupplierSelect({
  value, selectedName, onChange, disabled, invalid,
}: {
  value: number | null;
  selectedName: string | null;
  onChange: (id: number | null, name: string | null) => void;
  disabled?: boolean;
  invalid?: boolean;
}) {
  const [term, setTerm] = useState('');
  const settled = useDebounced(term.trim(), 250);
  const { data, isFetching, error } = useUrsSupplierSearch(settled, !disabled);

  const options = useMemo<Option[]>(
    () => (data ?? []).map((s) => ({
      value: s.id,
      label: s.supplierName,
      sublabel: [
        s.supplierCode,
        s.city,
        s.verificationStatus && s.verificationStatus !== 'VERIFIED' ? `(${s.verificationStatus.toLowerCase()})` : null,
      ].filter(Boolean).join(' · ') || undefined,
    })),
    [data],
  );

  const emptyText = error instanceof ApiError && error.status === 403
    ? 'Your role cannot choose suppliers here. Ask your administrator.'
    : error
      ? `Could not search the suppliers. ${error.message}`.trim()
      : settled
        ? 'No supplier found. Check the name or code.'
        : 'No active supplier in the Supplier Master.';

  return (
    <div className="row" style={{ gap: 4 }}>
      <div className="grow">
        <SearchSelect
          value={value}
          options={options}
          onSearch={setTerm}
          searching={isFetching || term.trim() !== settled}
          selectedOption={value != null ? { value, label: selectedName || `Supplier ${value}` } : null}
          placeholder="Type the supplier name or code"
          disabled={disabled}
          invalid={invalid}
          emptyText={emptyText}
          onChange={(v, o) => {
            if (v == null) { onChange(null, null); return; }
            onChange(Number(v), o?.label ?? null);
          }}
        />
      </div>
      {value != null && !disabled && (
        <IconButton label="Clear the supplier" icon={<X size={14} />} onClick={() => onChange(null, null)} />
      )}
    </div>
  );
}
