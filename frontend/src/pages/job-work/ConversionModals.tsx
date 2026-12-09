/**
 * Conversion & Moulding: new outward challan and inward receipt (package p2-jw).
 *
 * The forms post the API's own fields (snake_case) with the numeric supplier_id from the
 * supplier search and item_id from the item master picker. The challan / receipt number is
 * issued by the server inside the save (JWC-E/<FY>/0001 ...): the form never sends one.
 * Each submission carries an idempotency key, so a double click or a retry saves once.
 */
import { useState } from 'react';
import { Layers } from 'lucide-react';
import { api } from '../../lib/api';
import { useSubmitOnce } from '../../lib/submission';
import { useToast } from '../../components/Toast';
import { Button, Modal, Field, Input, Textarea } from '../../components/ui';
import { SupplierSelect, RequesterSelect } from '../../components/MasterSelect';
import { DcTypeSelect } from './JobWorkUnits';
import { RefCodeInwardModal } from './RefCodeInward';
import type { SupplierOption } from '../../lib/masters';
import { ItemCell, UomSelect, todayLocal, type PickedItem } from './jobWorkShared';

interface ConversionOutwardPayload {
  outward_date: string;
  supplier_id: number;
  category: string;
  process_category: string | null;
  item_id: number | null;
  item_name: string | null;
  outward_qty: number;
  uom: string;
  remarks: string | null;
  requested_by_user_id: number | null;
  dc_type: string | null;
}

export function NewConversionOutwardModal({ open, onClose, onSuccess }: { open: boolean; onClose: () => void; onSuccess: () => void }) {
  const toast = useToast();
  const [date, setDate] = useState(todayLocal);
  const [supplierId, setSupplierId] = useState<number | null>(null);
  const [supplier, setSupplier] = useState<SupplierOption | null>(null);
  const [category, setCategory] = useState('');
  const [process, setProcess] = useState('');
  const [item, setItem] = useState<PickedItem | null>(null);
  const [itemText, setItemText] = useState('');
  const [quantity, setQuantity] = useState('');
  const [uom, setUom] = useState('Kg');
  const [remarks, setRemarks] = useState('');
  const [requesterId, setRequesterId] = useState<number | null>(null);
  const [requesterName, setRequesterName] = useState<string | null>(null);
  const [dcType, setDcType] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});

  const reset = () => {
    setRequesterId(null); setRequesterName(null); setDcType('');
    setDate(todayLocal()); setSupplierId(null); setSupplier(null); setCategory(''); setProcess('');
    setItem(null); setItemText(''); setQuantity(''); setUom('Kg'); setRemarks(''); setErrors({});
  };

  const save = useSubmitOnce<ConversionOutwardPayload, { challan_no: string }>({
    formId: 'jw-conversion-outward',
    send: (p, key) => api.post('/job-work/conversion/outward', p, { idempotencyKey: key }),
    onSuccess: (r) => { toast.success(`Challan ${r.challan_no} created`); reset(); onSuccess(); onClose(); },
    onError: (err) => toast.fromError(err, 'The challan was not saved'),
  });

  const submit = () => {
    const e: Record<string, string> = {};
    const q = Number(quantity);
    if (!supplierId) e.supplier = 'Pick the job worker from the supplier master.';
    if (!category.trim()) e.category = 'Required.';
    if (!item && !itemText.trim()) e.item = 'Pick an item or type its description.';
    if (!(q > 0)) e.qty = 'Enter a quantity above 0.';
    if (!uom) e.uom = 'Required.';
    setErrors(e);
    if (Object.keys(e).length > 0) return;
    save.submit({
      outward_date: date, supplier_id: supplierId!, category: category.trim(), process_category: process.trim() || null,
      item_id: item?.id ?? null, item_name: item ? null : itemText.trim(), outward_qty: q, uom, remarks: remarks.trim() || null,
      requested_by_user_id: requesterId, dc_type: dcType || null,
    });
  };

  return (
    <Modal
      open={open}
      onClose={() => { if (!save.isPending) onClose(); }}
      size="lg"
      busy={save.isPending}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><Layers size={18} /> New conversion outward challan</span>}
      subtitle="The challan number is issued by the system when you save."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" onClick={submit} loading={save.isPending}>Create challan</Button>
        </>
      )}
    >
      <div className="form-grid">
        <Field label="Outward date" required><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="Job worker (supplier)" required error={errors.supplier} span={2}>
          <SupplierSelect value={supplierId} selectedName={supplier?.supplier_name} invalid={Boolean(errors.supplier)}
            onChange={(id, s) => { setSupplierId(id); setSupplier(s); }} />
        </Field>
        <Field label="Category" required error={errors.category}><Input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. Copper conversion" /></Field>
        <Field label="Process"><Input value={process} onChange={(e) => setProcess(e.target.value)} /></Field>
        <Field label="Item" required error={errors.item} span="full">
          <ItemCell item={item} text={itemText} onPick={(it) => { setItem(it); if (it?.uom) setUom(it.uom); }} onText={setItemText} invalid={Boolean(errors.item)} />
        </Field>
        <Field label="Quantity sent" required error={errors.qty}><Input numeric value={quantity} onChange={(e) => setQuantity(e.target.value)} /></Field>
        <Field label="Unit" required error={errors.uom}><UomSelect value={uom} onChange={setUom} /></Field>
        <Field label="Requested by"><RequesterSelect value={requesterId} selectedName={requesterName} onChange={(id, u) => { setRequesterId(id); setRequesterName(u?.employeeName ?? null); }} /></Field>
        <Field label="DC Type" hint="Which challan the goods travel under."><DcTypeSelect module="conversion" value={dcType} onChange={setDcType} /></Field>
        <Field label="Remarks" span="full"><Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} /></Field>
      </div>
      {item && item.uom && uom && item.uom.toUpperCase() !== uom.toUpperCase() && (
        <div style={{ marginTop: 8, fontSize: 'var(--fs-12)', color: 'var(--text-warning)' }}>
          The item's base unit is {item.uom}: a quantity in {uom} is accepted only when the item has a conversion factor (Units & Conversions).
        </div>
      )}
      {supplier && !supplier.gst_no && (
        <div style={{ marginTop: 8, fontSize: 'var(--fs-12)', color: 'var(--text-warning)' }}>
          This supplier has no GSTIN in the master: the Annexure-II and the delivery challan cannot be printed until it is added.
        </div>
      )}
    </Modal>
  );
}

export interface ConversionChallanRow {
  id: number;
  challan_no: string;
  ref_code?: string | null;
  vendor_name: string;
  item_name: string;
  outward_qty: string | number;
  total_received_qty: string | number;
  pending_qty: string | number;
  uom: string;
}



export function NewConversionInwardModal({
  open, onClose, onSuccess, challan,
}: { open: boolean; onClose: () => void; onSuccess: () => void; challan: ConversionChallanRow | null }) {
  // p3-jw: the receipt is recorded against the challan's reference code (fetched from the ERP).
  return <RefCodeInwardModal open={open} onClose={onClose} onSuccess={onSuccess} module="conversion" initialCode={challan ? (challan.ref_code || challan.challan_no) : null} />;
}
