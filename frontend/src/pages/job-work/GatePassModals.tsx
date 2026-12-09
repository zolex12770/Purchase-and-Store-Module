/**
 * Returnable gate pass: new multi-line gate pass and return entry against one line
 * (package p2-jw). Posts lines[] with numeric supplier_id / item_id; the gate pass number
 * and line codes are issued by the server. A line of a linked item cannot go out beyond its
 * live stock (checked by the server; the form shows the stock it knows). Idempotent.
 */
import { useState } from 'react';
import { Truck, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useSubmitOnce } from '../../lib/submission';
import { useToast } from '../../components/Toast';
import { Button, Modal, Field, Input, Textarea, IconButton } from '../../components/ui';
import { SupplierSelect, RequesterSelect } from '../../components/MasterSelect';
import { DcTypeSelect } from './JobWorkUnits';
import { RefCodeInwardModal } from './RefCodeInward';
import type { SupplierOption } from '../../lib/masters';
import { qty } from '../../lib/format';
import { ItemCell, UomSelect, todayLocal, type PickedItem } from './jobWorkShared';

interface GpLineDraft { key: number; item: PickedItem | null; text: string; details: string; qty: string; uom: string; remarks: string }
interface GpPayload {
  item_entry_date: string;
  department_name: string;
  supplier_id: number;
  purpose_remarks: string | null;
  transport_details: string | null;
  expected_return_date: string | null;
  requested_by_user_id: number | null;
  dc_type: string | null;
  lines: Array<{ item_id: number | null; item_description: string | null; item_details: string | null; issue_qty: number; uom: string; remarks: string | null }>;
}

let gpSeq = 1;
const blankLine = (): GpLineDraft => ({ key: gpSeq++, item: null, text: '', details: '', qty: '', uom: 'Nos', remarks: '' });

export function NewGatePassOutwardModal({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const toast = useToast();
  const [date, setDate] = useState(todayLocal);
  const [department, setDepartment] = useState('');
  const [requesterId, setRequesterId] = useState<number | null>(null);
  const [requesterName, setRequesterName] = useState<string | null>(null);
  const [dcType, setDcType] = useState('');
  const [supplierId, setSupplierId] = useState<number | null>(null);
  const [supplier, setSupplier] = useState<SupplierOption | null>(null);
  const [purpose, setPurpose] = useState('');
  const [transport, setTransport] = useState('');
  const [expected, setExpected] = useState('');
  const [lines, setLines] = useState<GpLineDraft[]>(() => [blankLine()]);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const reset = () => {
    setDate(todayLocal()); setDepartment(''); setRequesterId(null); setRequesterName(null); setDcType(''); setSupplierId(null); setSupplier(null); setPurpose(''); setTransport('');
    setExpected(''); setLines([blankLine()]); setErrors({});
  };
  const save = useSubmitOnce<GpPayload, { gate_pass_no: string; lines: unknown[] }>({
    formId: 'jw-gate-pass-outward',
    send: (p, key) => api.post('/job-work/gate-pass/outward', p, { idempotencyKey: key }),
    onSuccess: (r) => { toast.success(`Gate pass ${r.gate_pass_no} created with ${r.lines.length} line(s)`); reset(); onSuccess(); onClose(); },
    onError: (err) => toast.fromError(err, 'The gate pass was not saved'),
  });
  const patch = (key: number, p: Partial<GpLineDraft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));

  const submit = () => {
    const e: Record<string, string> = {};
    if (!supplierId) e.supplier = 'Pick the party from the supplier master.';
    if (!department.trim()) e.department = 'Required.';
    if (expected && expected < date) e.expected = 'On or after the gate pass date.';
    const perItem = new Map<number, number>();
    lines.forEach((l, i) => {
      const q = Number(l.qty);
      if (!l.item && !l.text.trim()) e[`line${i}`] = 'Pick an item or type its description.';
      else if (!(q > 0)) e[`line${i}`] = 'Enter a quantity above 0.';
      else if (!l.uom) e[`line${i}`] = 'Pick the unit.';
      if (l.item) perItem.set(l.item.id, (perItem.get(l.item.id) ?? 0) + (q || 0));
    });
    lines.forEach((l, i) => {
      if (l.item && l.item.stock !== null && (perItem.get(l.item.id) ?? 0) > l.item.stock + 1e-9 && !e[`line${i}`]) {
        e[`line${i}`] = `Only ${qty(l.item.stock)} ${l.item.uom} in stock.`;
      }
    });
    setErrors(e);
    if (Object.keys(e).length > 0) return;
    save.submit({
      item_entry_date: date, department_name: department.trim(), supplier_id: supplierId!, purpose_remarks: purpose.trim() || null, requested_by_user_id: requesterId, dc_type: dcType || null,
      transport_details: transport.trim() || null, expected_return_date: expected || null,
      lines: lines.map((l) => ({
        item_id: l.item?.id ?? null, item_description: l.item ? null : l.text.trim(), item_details: l.details.trim() || null,
        issue_qty: Number(l.qty), uom: l.uom, remarks: l.remarks.trim() || null,
      })),
    });
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!save.isPending) onClose(); }}
      size="xl"
      busy={save.isPending}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><Truck size={18} /> New returnable gate pass</span>}
      subtitle="The gate pass number and line codes are issued by the system when you save."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" onClick={submit} loading={save.isPending}>Create gate pass</Button>
        </>
      )}
    >
      <div className="form-grid">
        <Field label="Gate pass date" required><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Party (supplier)" required error={errors.supplier} span={2}>
          <SupplierSelect value={supplierId} selectedName={supplier?.supplier_name} invalid={Boolean(errors.supplier)}
            onChange={(id, s) => { setSupplierId(id); setSupplier(s); }} />
        </Field>
        <Field label="Department" required error={errors.department}><Input value={department} onChange={(e) => setDepartment(e.target.value)} /></Field>
        <Field label="Requested by"><RequesterSelect value={requesterId} selectedName={requesterName} onChange={(id, u) => { setRequesterId(id); setRequesterName(u?.employeeName ?? null); }} /></Field>
        <Field label="DC Type"><DcTypeSelect module="rgp" value={dcType} onChange={setDcType} /></Field>
        <Field label="Expected return" error={errors.expected}><Input type="date" value={expected} onChange={(e) => setExpected(e.target.value)} /></Field>
        <Field label="Vehicle / transport"><Input value={transport} onChange={(e) => setTransport(e.target.value)} /></Field>
        <Field label="Purpose" span="full"><Textarea rows={2} value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. Calibration, repair, trial" /></Field>
      </div>
      <div style={{ marginTop: 14, fontWeight: 600, fontSize: 'var(--fs-13)' }}>Lines</div>
      <div style={{ overflowX: 'auto', marginTop: 6 }}>
        <table className="table" style={{ width: '100%', minWidth: 820 }}>
          <thead><tr><th style={{ width: 36 }}>#</th><th>Item</th><th style={{ width: 160 }}>Details</th><th style={{ width: 100 }}>Qty</th><th style={{ width: 110 }}>Unit</th><th style={{ width: 150 }}>Remarks</th><th style={{ width: 44 }} /></tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={l.key}>
                <td>{i + 1}</td>
                <td>
                  <ItemCell item={l.item} text={l.text} showStock onPick={(it) => patch(l.key, { item: it, uom: it?.uom || l.uom })} onText={(t) => patch(l.key, { text: t })} invalid={Boolean(errors[`line${i}`])} />
                  {errors[`line${i}`] && <div style={{ color: 'var(--text-danger)', fontSize: 'var(--fs-12)' }}>{errors[`line${i}`]}</div>}
                </td>
                <td><Input value={l.details} onChange={(e) => patch(l.key, { details: e.target.value })} /></td>
                <td><Input numeric value={l.qty} onChange={(e) => patch(l.key, { qty: e.target.value })} /></td>
                <td><UomSelect value={l.uom} onChange={(v) => patch(l.key, { uom: v })} /></td>
                <td><Input value={l.remarks} onChange={(e) => patch(l.key, { remarks: e.target.value })} /></td>
                <td>
                  <IconButton label={`Remove line ${i + 1}`} variant="ghost" size="sm" icon={<Trash2 size={14} />}
                    disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Button variant="secondary" size="sm" icon={<Plus size={14} />} style={{ marginTop: 8 }} onClick={() => setLines((ls) => [...ls, blankLine()])}>Add line</Button>
    </Modal>
  );
}

export interface GatePassLineRow {
  ref_code?: string | null;
  id: number;
  unique_code: string;
  gate_pass_no: string;
  supplier_name: string | null;
  item_description: string;
  issue_qty: string | number;
  inward_qty: string | number;
  uom: string;
}


export function NewGatePassInwardModal({ open, onClose, onSuccess, line }: { open: boolean; onClose: () => void; onSuccess: () => void; line: GatePassLineRow | null }) {
  // p3-jw: the return is recorded against the line's reference code (fetched from the ERP).
  return <RefCodeInwardModal open={open} onClose={onClose} onSuccess={onSuccess} module="rgp" initialCode={line ? (line.ref_code || line.unique_code) : null} />;
}
