/**
 * Job Work package p3-jw: DC Type picker, line close / reopen / cancel dialog, and the
 * Units & Conversions panel (base unit and item-specific factors, with history).
 *
 * A factor reads "1 <base unit> = <factor> <unit>" for ONE item (1 PCS = 2 KG). Only users
 * with job_work.config change factors or base units, always with a reason; the server validates
 * and keeps the history. No factor is ever assumed: an item without one cannot change unit.
 */
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ruler, Lock, Unlock, Ban } from 'lucide-react';
import { api, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Badge, Banner, Button, Card, CardBody, CardHeader, Field, Input, Modal, Select, Textarea } from '../../components/ui';
import { formatDate } from '../../lib/format';
import { useDebounced } from '../../components/simple';
import type { RefModule } from './RefCodeInward';

export interface DcTypeOptions {
  types: { value: string; label: string; document: 'annexure-ii' | 'challan' | 'gate-pass'; statutory: boolean; description: string }[];
  byModule: Record<RefModule, string[]>;
  defaults: Record<RefModule, string>;
}

export function useDcTypes() {
  return useQuery({ queryKey: ['jw-dc-types'], queryFn: () => api.get<DcTypeOptions>('/job-work/dc-types'), staleTime: 3_600_000 });
}

export function DcTypeSelect({ module, value, onChange }: { module: RefModule; value: string; onChange: (v: string) => void }) {
  const { data } = useDcTypes();
  const allowed = data?.byModule[module] ?? [];
  return (
    <Select value={value || data?.defaults[module] || ''} data-testid={`jw-dc-type-${module}`} onChange={(e) => onChange(e.target.value)}>
      {allowed.map((v) => {
        const t = data?.types.find((x) => x.value === v);
        return <option key={v} value={v}>{t?.label ?? v}</option>;
      })}
    </Select>
  );
}

/* ── Close / reopen / cancel a line ─────────────────────────────────────────────────────── */

export interface StatusTarget { module: RefModule; id: number; ref: string; status: string; source: string; received: number }

export function StatusActionDialog({ target, onClose, onDone }: { target: StatusTarget | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const closed = target ? ['Completed', 'Closed', 'Close', 'Cancelled'].includes(target.status) : false;
  const action: 'CLOSE' | 'REOPEN' = closed ? 'REOPEN' : 'CLOSE';
  const send = async (a: 'CLOSE' | 'REOPEN' | 'CANCEL') => {
    if (!target) return;
    setBusy(true);
    try {
      const r = await api.post<{ status: { computed: string } }>(`/job-work/${target.module}/outward/${target.id}/status`, { action: a, reason: reason.trim() });
      toast.success(`${target.ref}: ${r.status.computed}`);
      setReason('');
      onDone();
      onClose();
    } catch (err) {
      toast.fromError(err, 'The status was not changed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={Boolean(target)}
      onClose={() => { if (!busy) onClose(); }}
      size="sm"
      busy={busy}
      title={<span style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>{closed ? <Unlock size={16} /> : <Lock size={16} />} {closed ? 'Reopen' : 'Close'} {target?.ref}</span>}
      subtitle={target ? `Now: ${target.status}` : undefined}
      footer={(
        <>
          {target && target.source === 'ERP' && target.received <= 0 && !closed && (
            <Button variant="danger" icon={<Ban size={14} />} onClick={() => void send('CANCEL')} loading={busy}>Cancel line</Button>
          )}
          <Button variant="ghost" onClick={onClose} disabled={busy}>Back</Button>
          <Button variant="primary" onClick={() => void send(action)} loading={busy} data-testid="jw-status-confirm">{closed ? 'Reopen' : 'Close line'}</Button>
        </>
      )}
    >
      <div style={{ fontSize: 'var(--fs-12)', marginBottom: 8 }}>
        {closed
          ? 'A line closed in the ERP or in the sheet can be reopened while something is still pending. A fully received line stays completed.'
          : 'Closing keeps the pending quantity on record (short close); no further receipt can be recorded until it is reopened.'}
      </div>
      <Field label="Reason (optional)"><Textarea rows={2} value={reason} data-testid="jw-status-reason" onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

/* ── Units & Conversions ─────────────────────────────────────────────────────────────────── */

interface UnitItemRow { id: number; item_code: string; item_description: string; item_uom: string | null; base_override: string | null; base_uom: string | null; factors: number }
interface ItemUnitsDetail {
  itemId: number; itemCode: string; description: string; itemUom: string | null; baseUom: string | null; baseSource: string | null;
  factors: { id: number; uom: string; factor: number; baseUom: string; remarks: string | null; updatedAt: string }[];
  staleFactors: { id: number; uom: string; factor: number; baseUom: string }[];
  history: { id: number; action: string; uom: string | null; base_uom: string | null; old_factor: string | null; new_factor: string | null; old_base_uom: string | null; new_base_uom: string | null; reason: string; changed_by_name: string | null; changed_at: string }[];
}

export function UnitsPanel() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const debounced = useDebounced(search, 300);
  const [itemId, setItemId] = useState<number | null>(null);
  const [uom, setUom] = useState('');
  const [factor, setFactor] = useState('');
  const [reason, setReason] = useState('');
  const [base, setBase] = useState('');
  const [baseReason, setBaseReason] = useState('');
  const [busy, setBusy] = useState(false);
  const admin = can('job_work.config');

  const list = useQuery({
    queryKey: ['jw-units', debounced],
    queryFn: () => api.get<UnitItemRow[]>(`/job-work/units/items${qs({ search: debounced || undefined, with_factors: debounced ? undefined : 'yes' })}`),
  });
  const detail = useQuery({
    queryKey: ['jw-units-item', itemId],
    queryFn: () => api.get<ItemUnitsDetail>(`/job-work/units/items/${itemId}`),
    enabled: Boolean(itemId),
  });
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['jw-units'] }); void qc.invalidateQueries({ queryKey: ['jw-units-item'] }); };

  const saveFactor = async () => {
    if (!itemId) return;
    setBusy(true);
    try {
      const r = await api.post<{ action: string }>('/job-work/units/factors', { item_id: itemId, uom: uom.trim(), factor: factor.trim(), reason: reason.trim() });
      toast.success(r.action === 'UNCHANGED' ? 'The factor is unchanged' : 'Conversion factor saved');
      setFactor(''); setReason(''); refresh();
    } catch (err) { toast.fromError(err, 'The factor was not saved'); } finally { setBusy(false); }
  };
  const deactivate = async (id: number) => {
    const why = window.prompt('Reason for deactivating this factor');
    if (!why) return;
    try { await api.post(`/job-work/units/factors/${id}/deactivate`, { reason: why }); toast.success('Factor deactivated'); refresh(); } catch (err) { toast.fromError(err, 'Not deactivated'); }
  };
  const saveBase = async () => {
    if (!itemId) return;
    setBusy(true);
    try { await api.post('/job-work/units/base-unit', { item_id: itemId, base_uom: base.trim(), reason: baseReason.trim() }); toast.success('Base unit set'); setBase(''); setBaseReason(''); refresh(); }
    catch (err) { toast.fromError(err, 'The base unit was not set'); } finally { setBusy(false); }
  };

  const d = detail.data;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(260px, 1fr) 2fr', gap: 12 }}>
      <Card>
        <CardHeader title={<span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}><Ruler size={15} /> Items</span>} />
        <CardBody>
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search item code or description" data-testid="jw-units-search" />
          <div style={{ marginTop: 8, maxHeight: 420, overflow: 'auto' }}>
            {(list.data ?? []).map((r) => (
              <button key={r.id} type="button" onClick={() => setItemId(r.id)} data-testid={`jw-units-item-${r.item_code}`}
                style={{ display: 'block', width: '100%', textAlign: 'left', padding: '6px 8px', border: 'none', borderBottom: '1px solid var(--border-1)', background: itemId === r.id ? 'var(--surface-3)' : 'transparent', cursor: 'pointer' }}>
                <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, fontSize: 'var(--fs-12)' }}>{r.item_code} <Badge tone={r.base_uom ? 'neutral' : 'warning'}>{r.base_uom ?? 'no base unit'}</Badge>{r.factors > 0 && <Badge tone="info">{r.factors} factor(s)</Badge>}</div>
                <div style={{ fontSize: 'var(--fs-12)', color: 'var(--text-2)' }}>{r.item_description}</div>
              </button>
            ))}
            {list.data && list.data.length === 0 && <div className="muted" style={{ fontSize: 'var(--fs-12)', padding: 8 }}>{debounced ? 'No item matches.' : 'No item has a conversion factor yet. Search an item to add one.'}</div>}
          </div>
        </CardBody>
      </Card>
      <Card>
        <CardHeader title={d ? `${d.itemCode} · ${d.description}` : 'Pick an item'} />
        <CardBody>
          {!d && <div className="muted" style={{ fontSize: 'var(--fs-12)' }}>Base unit = the item master UOM unless an authorised user sets another. A factor is item-specific: “1 base unit = factor unit”.</div>}
          {d && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 'var(--fs-12)' }}>
              <div data-testid="jw-units-base">Base unit: <b>{d.baseUom ?? '—'}</b> ({d.baseSource === 'OVERRIDE' ? 'set for job work' : d.baseSource === 'ITEM_UOM' ? `item master UOM ${d.itemUom}` : 'the item has no valid UOM'})</div>
              {!d.baseUom && <Banner tone="warning">This item has no base unit: no quantity of it can change unit until one is set.</Banner>}
              <table className="table" style={{ width: '100%' }}>
                <thead><tr><th>Factor</th><th>Remarks</th><th>Updated</th><th /></tr></thead>
                <tbody data-testid="jw-units-factors">
                  {d.factors.map((f) => (
                    <tr key={f.id}><td><b>1 {d.baseUom} = {f.factor} {f.uom}</b></td><td>{f.remarks ?? ''}</td><td>{formatDate(f.updatedAt)}</td>
                      <td>{admin && <Button size="xs" variant="ghost" onClick={() => void deactivate(f.id)}>Deactivate</Button>}</td></tr>
                  ))}
                  {d.factors.length === 0 && <tr><td colSpan={4} className="muted">No conversion factor: quantities of this item are received only in {d.baseUom ?? 'its unit'}.</td></tr>}
                </tbody>
              </table>
              {d.staleFactors.length > 0 && <Banner tone="warning">{d.staleFactors.length} factor(s) were set against an earlier base unit and no longer apply.</Banner>}
              {admin && d.baseUom && (
                <div className="form-grid">
                  <Field label={`1 ${d.baseUom} =`} required><Input numeric value={factor} data-testid="jw-units-factor" onChange={(e) => setFactor(e.target.value)} placeholder="e.g. 2" /></Field>
                  <Field label="Unit" required><Input value={uom} data-testid="jw-units-uom" onChange={(e) => setUom(e.target.value)} placeholder="e.g. KG" /></Field>
                  <Field label="Reason / source (optional)" span="full"><Input value={reason} data-testid="jw-units-reason" onChange={(e) => setReason(e.target.value)} placeholder="Optional — e.g. weighing slip 30-11: 100 pcs = 200 kg" /></Field>
                  <Field span="full"><Button variant="primary" onClick={() => void saveFactor()} loading={busy} data-testid="jw-units-save">Save factor</Button></Field>
                </div>
              )}
              {admin && (
                <details>
                  <summary>Set the base unit for job work (the item master UOM is not changed)</summary>
                  <div className="form-grid" style={{ marginTop: 6 }}>
                    <Field label="Base unit"><Input value={base} onChange={(e) => setBase(e.target.value)} placeholder="e.g. NOS" /></Field>
                    <Field label="Reason" span={2}><Input value={baseReason} onChange={(e) => setBaseReason(e.target.value)} /></Field>
                    <Field span="full"><Button variant="secondary" onClick={() => void saveBase()} loading={busy}>Set base unit</Button></Field>
                  </div>
                </details>
              )}
              <div>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>History</div>
                {d.history.length === 0 ? <div className="muted">No change yet.</div> : (
                  <ul style={{ margin: 0, paddingLeft: 16 }} data-testid="jw-units-history">
                    {d.history.map((h) => (
                      <li key={h.id}>{formatDate(h.changed_at)} · {h.action}{h.action === 'BASE_UNIT' ? ` ${h.old_base_uom ?? '—'} → ${h.new_base_uom}` : ` ${h.uom}: ${h.old_factor ?? '—'} → ${h.new_factor ?? 'inactive'}`} · {h.changed_by_name ?? ''} · {h.reason}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

/* ── Correct an ERP receipt (job_work.edit) ─────────────────────────────────────────────── */

export interface CorrectionTarget { module: RefModule; id: number; receiptNo: string; qty: number; uom: string; kg?: number }

export function CorrectReceiptDialog({ target, onClose, onDone }: { target: CorrectionTarget | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [qtyText, setQtyText] = useState('');
  const [kgText, setKgText] = useState('');
  const [uom, setUom] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const key = target ? `${target.module}-${target.id}` : '';
  const [loadedFor, setLoadedFor] = useState('');
  if (target && loadedFor !== key) {
    setLoadedFor(key); setQtyText(String(target.qty)); setKgText(target.kg !== undefined ? String(target.kg) : ''); setUom(target.uom); setReason('');
  }
  const save = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await api.post(`/job-work/${target.module}/inward/${target.id}/correct`, {
        qty: Number(qtyText) || 0, uom: target.module === 'fms' ? null : uom, net_weight: target.module === 'fms' ? Number(kgText) || 0 : null, reason: reason.trim(),
      });
      toast.success(`Receipt ${target.receiptNo} corrected`);
      onDone();
      onClose();
    } catch (err) {
      toast.fromError(err, 'The receipt was not corrected');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={Boolean(target)} onClose={() => { if (!busy) onClose(); }} size="sm" busy={busy}
      title={`Correct receipt ${target?.receiptNo ?? ''}`}
      subtitle="The receipt keeps its number and its outward reference; the quantity is converted and checked again."
      footer={(<><Button variant="ghost" onClick={onClose} disabled={busy}>Back</Button><Button variant="primary" onClick={() => void save()} loading={busy}>Save correction</Button></>)}>
      <div className="form-grid">
        <Field label={target?.module === 'fms' ? 'Quantity (Nos)' : 'Quantity'} required><Input numeric value={qtyText} onChange={(e) => setQtyText(e.target.value)} /></Field>
        {target?.module === 'fms'
          ? <Field label="Net weight (Kg)"><Input numeric value={kgText} onChange={(e) => setKgText(e.target.value)} /></Field>
          : <Field label="Unit" required hint="Another unit only through the item's factor."><Input value={uom} onChange={(e) => setUom(e.target.value)} /></Field>}
        <Field label="Reason (optional)" span="full"><Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}
