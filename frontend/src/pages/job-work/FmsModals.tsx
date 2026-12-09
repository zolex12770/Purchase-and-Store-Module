/**
 * Outsourced process (FMS): new multi-line delivery challan and receipt against one line
 * (package p2-jw). Posts lines[] with numeric supplier_id / item_id; the DC number and each
 * line's code (<DC>-1, <DC>-2 ...) are issued by the server. Idempotent submissions.
 */
import { useState } from 'react';
import { Factory, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useSubmitOnce } from '../../lib/submission';
import { useToast } from '../../components/Toast';
import { Button, Modal, Field, Input, IconButton } from '../../components/ui';
import { SupplierSelect, RequesterSelect } from '../../components/MasterSelect';
import { DcTypeSelect } from './JobWorkUnits';
import { RefCodeInwardModal } from './RefCodeInward';
import type { SupplierOption } from '../../lib/masters';
import { ItemCell, todayLocal, type PickedItem } from './jobWorkShared';

interface FmsLineDraft { key: number; item: PickedItem | null; text: string; details: string; nos: string; kg: string }
interface FmsPayload {
  entry_date: string;
  department: string;
  process_name: string;
  requested_by: string | null;
  requested_by_user_id: number | null;
  dc_type: string | null;
  supplier_id: number;
  transport_details: string | null;
  expected_return_date: string | null;
  lines: Array<{ item_id: number | null; item_name: string | null; item_details: string | null; qty_nos: number; weight_kg: number }>;
}

let lineSeq = 1;
const blankLine = (): FmsLineDraft => ({ key: lineSeq++, item: null, text: '', details: '', nos: '', kg: '' });

export function NewFmsOutwardModal({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const toast = useToast();
  const [date, setDate] = useState(todayLocal);
  const [department, setDepartment] = useState('');
  const [process, setProcess] = useState('');
  const [requestedBy, setRequestedBy] = useState('');
  const [requesterId, setRequesterId] = useState<number | null>(null);
  const [dcType, setDcType] = useState('');
  const [supplierId, setSupplierId] = useState<number | null>(null);
  const [supplier, setSupplier] = useState<SupplierOption | null>(null);
  const [transport, setTransport] = useState('');
  const [expected, setExpected] = useState('');
  const [lines, setLines] = useState<FmsLineDraft[]>(() => [blankLine()]);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const reset = () => {
    setDate(todayLocal()); setDepartment(''); setProcess(''); setRequestedBy(''); setRequesterId(null); setDcType(''); setSupplierId(null); setSupplier(null);
    setTransport(''); setExpected(''); setLines([blankLine()]); setErrors({});
  };
  const save = useSubmitOnce<FmsPayload, { dc_no: string; lines: unknown[] }>({
    formId: 'jw-fms-outward',
    send: (p, key) => api.post('/job-work/fms/outward', p, { idempotencyKey: key }),
    onSuccess: (r) => { toast.success(`Delivery challan ${r.dc_no} created with ${r.lines.length} line(s)`); reset(); onSuccess(); onClose(); },
    onError: (err) => toast.fromError(err, 'The delivery challan was not saved'),
  });

  const patch = (key: number, p: Partial<FmsLineDraft>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));

  const submit = () => {
    const e: Record<string, string> = {};
    if (!supplierId) e.supplier = 'Pick the job worker from the supplier master.';
    if (!department.trim()) e.department = 'Required.';
    if (!process.trim()) e.process = 'Required.';
    if (expected && expected < date) e.expected = 'On or after the challan date.';
    lines.forEach((l, i) => {
      if (!l.item && !l.text.trim()) e[`line${i}`] = 'Pick an item or type its description.';
      else if (!(Number(l.nos) > 0) && !(Number(l.kg) > 0)) e[`line${i}`] = 'Enter Nos or Kg.';
    });
    setErrors(e);
    if (Object.keys(e).length > 0) return;
    save.submit({
      entry_date: date, department: department.trim(), process_name: process.trim(), requested_by: requestedBy.trim() || null, requested_by_user_id: requesterId, dc_type: dcType || null,
      supplier_id: supplierId!, transport_details: transport.trim() || null, expected_return_date: expected || null,
      lines: lines.map((l) => ({
        item_id: l.item?.id ?? null, item_name: l.item ? null : l.text.trim(), item_details: l.details.trim() || null,
        qty_nos: Number(l.nos) || 0, weight_kg: Number(l.kg) || 0,
      })),
    });
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!save.isPending) onClose(); }}
      size="xl"
      busy={save.isPending}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><Factory size={18} /> New outsourced process delivery challan</span>}
      subtitle="The DC number and line codes are issued by the system when you save."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" onClick={submit} loading={save.isPending}>Create challan</Button>
        </>
      )}
    >
      <div className="form-grid">
        <Field label="Challan date" required><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Job worker (supplier)" required error={errors.supplier} span={2}>
          <SupplierSelect value={supplierId} selectedName={supplier?.supplier_name} invalid={Boolean(errors.supplier)}
            onChange={(id, s) => { setSupplierId(id); setSupplier(s); }} />
        </Field>
        <Field label="Process" required error={errors.process}><Input value={process} onChange={(e) => setProcess(e.target.value)} placeholder="e.g. Nickel plating" /></Field>
        <Field label="Department" required error={errors.department}><Input value={department} onChange={(e) => setDepartment(e.target.value)} /></Field>
        <Field label="Requested by"><RequesterSelect value={requesterId} selectedName={requestedBy || null} onChange={(id, u) => { setRequesterId(id); setRequestedBy(u?.employeeName ?? ''); }} /></Field>
        <Field label="DC Type"><DcTypeSelect module="fms" value={dcType} onChange={setDcType} /></Field>
        <Field label="Transport / vehicle"><Input value={transport} onChange={(e) => setTransport(e.target.value)} /></Field>
        <Field label="Expected return" error={errors.expected}><Input type="date" value={expected} onChange={(e) => setExpected(e.target.value)} /></Field>
      </div>
      <div style={{ marginTop: 14, fontWeight: 600, fontSize: 'var(--fs-13)' }}>Lines</div>
      <div style={{ overflowX: 'auto', marginTop: 6 }}>
        <table className="table" style={{ width: '100%', minWidth: 760 }}>
          <thead><tr><th style={{ width: 36 }}>#</th><th>Item</th><th style={{ width: 180 }}>Details</th><th style={{ width: 110 }}>Qty (Nos)</th><th style={{ width: 110 }}>Weight (Kg)</th><th style={{ width: 44 }} /></tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={l.key}>
                <td>{i + 1}</td>
                <td>
                  <ItemCell item={l.item} text={l.text} onPick={(it) => patch(l.key, { item: it })} onText={(t) => patch(l.key, { text: t })} invalid={Boolean(errors[`line${i}`])} />
                  {errors[`line${i}`] && <div style={{ color: 'var(--text-danger)', fontSize: 'var(--fs-12)' }}>{errors[`line${i}`]}</div>}
                </td>
                <td><Input value={l.details} onChange={(e) => patch(l.key, { details: e.target.value })} /></td>
                <td><Input numeric value={l.nos} onChange={(e) => patch(l.key, { nos: e.target.value })} /></td>
                <td><Input numeric value={l.kg} onChange={(e) => patch(l.key, { kg: e.target.value })} /></td>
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

export interface FmsLineRow {
  ref_code?: string | null;
  id: number;
  unique_code: string;
  dc_no: string;
  vendor_name: string | null;
  item_name: string;
  qty_nos: string | number;
  weight_kg: string | number;
  total_received_qty: string | number;
  total_received_weight: string | number;
}


export function NewFmsInwardModal({ open, onClose, onSuccess, line }: { open: boolean; onClose: () => void; onSuccess: () => void; line: FmsLineRow | null }) {
  // p3-jw: the receipt is recorded against the line's reference code (fetched from the ERP).
  return <RefCodeInwardModal open={open} onClose={onClose} onSuccess={onSuccess} module="fms" initialCode={line ? (line.ref_code || line.unique_code) : null} />;
}
