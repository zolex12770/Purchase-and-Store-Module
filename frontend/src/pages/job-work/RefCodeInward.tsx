/**
 * Inward by Job Work reference code (package p3-jw). One form for the three registers:
 *
 *   - type or scan the code printed on the outward document (Enter fetches it);
 *   - the ERP returns the original outward: job worker, item, quantity + unit, date + reference,
 *     base unit and conversion factors, receipts so far and what is pending. A code of another
 *     register, job worker or item, a cancelled, closed or fully received line is refused by the
 *     server with its reason, shown here; nothing else is ever loaded in its place;
 *   - the quantity can be entered in another unit only when the item has a factor for it: the
 *     form previews the quantity in the base unit and what stays pending, the server converts,
 *     checks the balance and audits the receipt (it keeps the entered quantity and unit too);
 *   - Conversion & Moulding only: a different item received (the moulded part made from the
 *     material sent) needs the right to edit Job Work records and a reason.
 */
import { useEffect, useMemo, useState } from 'react';
import { ArrowDownLeft, ScanLine, AlertTriangle } from 'lucide-react';
import { api, qs, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useSubmitOnce } from '../../lib/submission';
import { useToast } from '../../components/Toast';
import { Badge, Banner, Button, Checkbox, Field, Input, Modal, Select, Textarea } from '../../components/ui';
import { qty, formatDate } from '../../lib/format';
import { ItemCell, todayLocal, type PickedItem } from './jobWorkShared';

export type RefModule = 'conversion' | 'fms' | 'rgp';

export interface FetchedOutward {
  module: RefModule;
  moduleLabel: string;
  recordId: number;
  refCode: string | null;
  registered: boolean;
  docNo: string;
  lineCode: string | null;
  date: string | null;
  source: string;
  dcType: string | null;
  supplier: { id: number | null; name: string; gstin: string | null; state: string | null; address: string | null; linked: boolean };
  item: { id: number | null; code: string | null; description: string; linked: boolean };
  original: { qty: number; uom: string; qtyNos?: number; weightKg?: number };
  base: { uom: string | null; sentQty: number; enteredPerBase: number; factors: { uom: string; factor: number }[]; baseSource: string | null };
  received: { baseQty: number; count: number; unconverted: number; nos?: number; kg?: number; receipts: { receiptNo: string; date: string | null; enteredQty: number | null; enteredUom: string | null; baseQty: number | null; source: string }[] };
  pending: { baseQty: number; balanceBase: number; inOriginalUnit: number; alternatives: { uom: string; qty: number }[]; nos?: number; kg?: number };
  status: { computed: string; isClosed: boolean; erpStatus: string | null; fullyReceived: boolean };
  requestedBy: string | null;
  tolerancePct: number;
  warnings: string[];
}

/** Twin of the server's unit spelling rules (KG = KGS, NOS = NO = PCS = QTY). */
export function normUom(u: string | null | undefined): string | null {
  const raw = String(u ?? '').trim();
  if (!raw) return null;
  const s = raw.replace(/[.\s]+$/, '').toUpperCase();
  if (['KG', 'KGS', 'KILOGRAM', 'KILOGRAMS', 'KILO', 'KILOS'].includes(s)) return 'KG';
  if (['NOS', 'NO', 'NUMBER', 'NUMBERS', 'PCS', 'PC', 'PIECE', 'PIECES', 'QTY', 'QUANTITY'].includes(s)) return 'NOS';
  return /[A-Z]/.test(s) ? s : null;
}

/** Quantity in the base unit through the outward item's factors, or null when no factor allows it. */
export function toBase(f: FetchedOutward, q: number, unit: string): number | null {
  const u = normUom(unit);
  const b = f.base.uom;
  if (!u || !b) return null;
  if (u === b) return q;
  const k = f.base.factors.find((x) => normUom(x.uom) === u)?.factor;
  return k && k > 0 ? Math.round((q / k) * 10_000) / 10_000 : null;
}

const MODULE_PATH: Record<RefModule, string> = { conversion: 'conversion', fms: 'fms', rgp: 'gate-pass' };

export function RefCodeInwardModal({
  open, onClose, onSuccess, module, initialCode,
}: { open: boolean; onClose: () => void; onSuccess: () => void; module: RefModule; initialCode?: string | null }) {
  const toast = useToast();
  const { can } = useAuth();
  const [code, setCode] = useState('');
  const [fetched, setFetched] = useState<FetchedOutward | null>(null);
  const [lookupError, setLookupError] = useState<{ message: string; code?: string } | null>(null);
  const [looking, setLooking] = useState(false);
  const [date, setDate] = useState(todayLocal);
  const [invoice, setInvoice] = useState('');
  const [quantity, setQuantity] = useState('');
  const [unit, setUnit] = useState('');
  const [kg, setKg] = useState('');
  const [remarks, setRemarks] = useState('');
  const [cert, setCert] = useState('');
  const [qcReq, setQcReq] = useState(false);
  const [otherItem, setOtherItem] = useState(false);
  const [recvItem, setRecvItem] = useState<PickedItem | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');

  const reset = () => {
    setCode(''); setFetched(null); setLookupError(null); setDate(todayLocal()); setInvoice(''); setQuantity(''); setUnit('');
    setKg(''); setRemarks(''); setCert(''); setQcReq(false); setOtherItem(false); setRecvItem(null); setReason(''); setError('');
  };

  const lookup = async (raw: string) => {
    const c = raw.trim();
    if (!c) { setLookupError({ message: 'Enter or scan the reference code printed on the outward document.' }); return; }
    setLooking(true);
    setLookupError(null);
    setFetched(null);
    try {
      const f = await api.get<FetchedOutward>(`/job-work/ref-codes/lookup${qs({ code: c, module })}`);
      setFetched(f);
      setUnit(module === 'fms' ? '' : f.original.uom);
    } catch (err) {
      const e = err instanceof ApiError ? err : null;
      setLookupError({ message: err instanceof Error ? err.message : 'The code could not be checked.', code: (e?.details?.code as string | undefined) ?? e?.code });
    } finally {
      setLooking(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    reset();
    if (initialCode) { setCode(initialCode); void lookup(initialCode); }
  }, [open, initialCode]); // eslint-disable-line react-hooks/exhaustive-deps

  const units = useMemo(() => {
    if (!fetched) return [] as string[];
    const list = [fetched.original.uom, fetched.base.uom ?? '', ...fetched.base.factors.map((f) => f.uom)].filter(Boolean);
    const seen = new Set<string>();
    return list.filter((u) => { const k = normUom(u) ?? u; if (seen.has(k)) return false; seen.add(k); return true; });
  }, [fetched]);

  const q = Number(quantity);
  const kgN = Number(kg);
  const incomingBase = useMemo(() => {
    if (!fetched || !(q > 0 || kgN > 0)) return null;
    if (module === 'fms') {
      const basisKg = fetched.base.uom === 'KG';
      if (basisKg) return kgN > 0 ? kgN : (q > 0 ? toBase({ ...fetched, base: { ...fetched.base, uom: 'KG' } }, q, 'NOS') : null);
      return q > 0 ? q : (kgN > 0 ? toBase(fetched, kgN, 'KG') : null);
    }
    if (otherItem) return null; // converted by the server with the received item's own factor
    return toBase(fetched, q, unit || fetched.original.uom);
  }, [fetched, q, kgN, unit, module, otherItem]);
  const pendingAfter = fetched && incomingBase !== null ? Math.max(fetched.pending.baseQty - incomingBase, 0) : null;
  const exceeds = fetched && incomingBase !== null && incomingBase > fetched.pending.baseQty * (1 + fetched.tolerancePct / 100) + 1e-9;

  const save = useSubmitOnce<Record<string, unknown>, { receipt_no: string }>({
    formId: `jw-ref-inward-${module}`,
    send: (p, key) => api.post(`/job-work/${MODULE_PATH[module]}/inward`, p, { idempotencyKey: key }),
    onSuccess: (r) => { toast.success(`Receipt ${r.receipt_no} recorded against ${fetched?.refCode ?? ''}`); reset(); onSuccess(); onClose(); },
    onError: (err) => toast.fromError(err, 'The receipt was not saved'),
  });

  const submit = () => {
    if (!fetched) return;
    if (module === 'fms') {
      if (!(q > 0) && !(kgN > 0)) { setError('Enter the quantity (Nos) or the net weight (Kg) received.'); return; }
    } else if (!(q > 0)) { setError('Enter the quantity received.'); return; }
    if (otherItem && !recvItem) { setError('Pick the item received.'); return; }
    if (exceeds) { setError(`That is more than the ${qty(fetched.pending.baseQty)} ${fetched.base.uom} pending.`); return; }
    setError('');
    const ref = fetched.refCode ?? fetched.lineCode ?? code.trim();
    if (module === 'conversion') {
      save.submit({
        ref_code: ref, receipt_date: date, invoice_no: invoice.trim() || null, received_qty: q, uom: unit || fetched.original.uom,
        item_id: otherItem ? recvItem?.id ?? null : null, override_reason: otherItem ? reason.trim() : null,
        rm_test_cert_status: cert.trim() || null, qc_required: qcReq, remarks: remarks.trim() || null,
      });
    } else if (module === 'fms') {
      save.submit({ ref_code: ref, receipt_date: date, invoice_no: invoice.trim() || null, received_qty: q > 0 ? q : 0, net_weight: kgN > 0 ? kgN : 0, remarks: remarks.trim() || null });
    } else {
      save.submit({ ref_code: ref, receive_date: date, invoice_no: invoice.trim() || null, receive_qty: q, uom: unit || fetched.original.uom, remarks: remarks.trim() || null });
    }
  };

  const f = fetched;
  return (
    <Modal
      open={open}
      onClose={() => { if (!save.isPending) onClose(); }}
      size="lg"
      busy={save.isPending}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}><ArrowDownLeft size={18} /> Record receipt by reference code</span>}
      subtitle={module === 'conversion' ? 'Conversion & Moulding' : module === 'fms' ? 'Outsourced process (FMS)' : 'Returnable gate pass'}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
          <Button variant="primary" onClick={submit} loading={save.isPending} disabled={!f}>Record receipt</Button>
        </>
      )}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', marginBottom: 12 }}>
        <div style={{ flex: 1 }}>
          <Field label="Reference code" required hint="Scan or type the code printed on the outward document, then press Enter.">
            <Input autoFocus value={code} data-testid="jw-ref-code" onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void lookup(code); } }} placeholder="e.g. DC-274-535 or JWREF-0000018" />
          </Field>
        </div>
        <Button variant="secondary" icon={<ScanLine size={14} />} loading={looking} onClick={() => void lookup(code)} data-testid="jw-ref-fetch">Fetch</Button>
      </div>

      {lookupError && <Banner tone="danger"><span data-testid="jw-ref-error">{lookupError.message}</span></Banner>}

      {f && (
        <div data-testid="jw-ref-fetched" style={{ border: '1px solid var(--border-1)', borderRadius: 'var(--radius-md)', padding: 10, marginBottom: 12, background: 'var(--surface-2)', fontSize: 'var(--fs-12)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
            <span><b style={{ fontFamily: 'var(--font-mono)' }}>{f.refCode ?? f.lineCode}</b> · {f.moduleLabel} · doc {f.docNo} · {formatDate(f.date)}</span>
            <span>{f.status.computed}{f.source === 'ERP' ? ' · ERP' : ' · Sheet'}</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 6 }}>
            <div><div className="muted">Job worker</div><b>{f.supplier.name || '—'}</b> {f.supplier.linked ? <Badge tone="success">master</Badge> : <Badge tone="warning">not linked</Badge>}</div>
            <div><div className="muted">Item</div><b>{f.item.code ?? ''}</b> {f.item.description}</div>
            <div><div className="muted">Sent</div><b>{module === 'fms' ? `${qty(f.original.qtyNos ?? 0)} Nos / ${qty(f.original.weightKg ?? 0)} Kg` : `${qty(f.original.qty)} ${f.original.uom}`}</b></div>
            <div><div className="muted">Base unit</div><b>{f.base.uom ?? '—'}</b>{f.base.factors.length > 0 ? ` · ${f.base.factors.map((x) => `1 ${f.base.uom} = ${x.factor} ${x.uom}`).join(', ')}` : ' · no conversion factor'}</div>
            <div><div className="muted">Received so far</div><b>{qty(f.received.baseQty)} {f.base.uom}</b> in {f.received.count} receipt(s){f.received.unconverted > 0 ? `, ${f.received.unconverted} not convertible` : ''}</div>
            <div data-testid="jw-ref-pending"><div className="muted">Pending</div><b>{qty(f.pending.baseQty)} {f.base.uom}</b>{f.pending.alternatives.filter((a) => a.uom !== f.base.uom).map((a) => ` = ${qty(a.qty)} ${a.uom}`).join('')}</div>
          </div>
          {f.warnings.map((w) => <div key={w} style={{ marginTop: 6, color: 'var(--text-warning)', display: 'flex', gap: 6 }}><AlertTriangle size={13} /> {w}</div>)}
        </div>
      )}

      {f && (
        <div className="form-grid">
          <Field label="Receipt date" required><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          {module === 'fms' ? (
            <>
              <Field label="Quantity received (Nos)"><Input numeric value={quantity} data-testid="jw-ref-qty" onChange={(e) => setQuantity(e.target.value)} /></Field>
              <Field label="Net weight received (Kg)"><Input numeric value={kg} data-testid="jw-ref-kg" onChange={(e) => setKg(e.target.value)} /></Field>
            </>
          ) : (
            <>
              <Field label="Quantity received" required><Input numeric value={quantity} data-testid="jw-ref-qty" onChange={(e) => setQuantity(e.target.value)} /></Field>
              <Field label="Unit" required hint={otherItem ? 'Converted with the received item\'s factor.' : 'Another unit only through the item\'s factor.'}>
                <Select value={unit} data-testid="jw-ref-unit" onChange={(e) => setUnit(e.target.value)}>
                  {units.map((u) => <option key={u} value={u}>{u}</option>)}
                  {otherItem && recvItem?.uom && !units.includes(recvItem.uom) && <option value={recvItem.uom}>{recvItem.uom}</option>}
                </Select>
              </Field>
            </>
          )}
          <Field label="Job worker invoice / challan no."><Input value={invoice} onChange={(e) => setInvoice(e.target.value)} /></Field>
          {module === 'conversion' && <Field label="RM test certificate"><Input value={cert} onChange={(e) => setCert(e.target.value)} /></Field>}
          {module === 'conversion' && can('job_work.edit') && (
            <Field span="full"><Checkbox checked={otherItem} onChange={(v) => setOtherItem(Boolean(v))} label="A different item was received (e.g. the moulded part made from the material sent)" /></Field>
          )}
          {otherItem && (
            <>
              <Field label="Item received" required span="full"><ItemCell item={recvItem} text="" onPick={(it) => { setRecvItem(it); if (it?.uom) setUnit(it.uom); }} onText={() => undefined} /></Field>
              <Field label="Why it differs" required span="full"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. sleeves moulded from the granules sent" /></Field>
            </>
          )}
          <Field label="Remarks" span="full"><Textarea rows={2} value={remarks} onChange={(e) => setRemarks(e.target.value)} /></Field>
          {module === 'conversion' && <Field span="full"><Checkbox checked={qcReq} onChange={(v) => setQcReq(Boolean(v))} label="QC required on this receipt" /></Field>}
        </div>
      )}

      {f && (q > 0 || kgN > 0) && (
        <div data-testid="jw-ref-preview" style={{ marginTop: 8, fontSize: 'var(--fs-12)' }}>
          {incomingBase === null
            ? (otherItem || module === 'fms'
              ? 'The server converts this quantity with the item\'s own factor and checks the balance (refused when the item has none).'
              : <span style={{ color: 'var(--text-danger)' }}>No conversion factor from {unit} to {f.base.uom} for this item: the receipt will be refused. Enter it in {f.base.uom}, or have an authorised user define the factor.</span>)
            : <>This receipt = <b>{qty(incomingBase)} {f.base.uom}</b>; pending after it <b>{qty(pendingAfter ?? 0)} {f.base.uom}</b>
              {f.base.factors.map((x) => <span key={x.uom}> = {qty(Math.round((pendingAfter ?? 0) * x.factor * 10_000) / 10_000)} {x.uom}</span>)}
              {exceeds ? <span style={{ color: 'var(--text-danger)' }}> — more than is pending</span> : ''}.</>}
        </div>
      )}
      {error && <div style={{ marginTop: 8, color: 'var(--text-danger)', fontSize: 'var(--fs-12)' }}>{error}</div>}
    </Modal>
  );
}
