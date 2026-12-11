import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Download, Warehouse, ArrowRightLeft, Pencil, Trash2 } from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
import { useDownload } from '../../lib/useDownload';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PageHeader } from '../../layout/AppShell';
import { DataTable, type Column } from '../../components/DataTable';
import { ItemSelect } from '../../components/MasterSelect';
import type { ItemOption } from '../../lib/masters';
import {
  Button, Card, CardBody, Modal, Field, Input, Select, Checkbox, Tabs, Badge,
} from '../../components/ui';
import { qty, count, text, formatDateTime } from '../../lib/format';

interface RackRow {
  id: number;
  rack_code: string;
  rack_name: string;
  location: string;
  zone: string;
  description: string;
  capacity_note: string;
  is_active: boolean;
  item_count: number;
  total_allocated_qty: string;
}

interface AllocationRow {
  id: number;
  rack_id: number;
  rack_code: string;
  rack_name: string;
  location: string;
  zone: string;
  item_id: number;
  item_code: string;
  item_name: string;
  item_description: string;
  allocated_qty: string;
  live_stock_qty: string;
  uom_code: string | null;
  is_primary: boolean;
  notes: string;
}

interface MovementRow {
  id: number;
  rack_code: string;
  rack_name: string;
  item_code: string;
  item_description: string;
  delta_qty: string;
  balance_after: string;
  reference_type: string;
  reference_no: string | null;
  notes: string;
  created_by_name: string | null;
  created_at: string;
}

export default function RackManagementPage() {
  const { can } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const download = useDownload();

  const [tab, setTab] = useState<'allocations' | 'racks' | 'movements'>('allocations');
  const [search, setSearch] = useState('');
  const [rackFilter, setRackFilter] = useState('');

  const [rackModal, setRackModal] = useState<{ open: boolean; editing: RackRow | null }>({ open: false, editing: null });
  const [rackCode, setRackCode] = useState('');
  const [rackName, setRackName] = useState('');
  const [location, setLocation] = useState('');
  const [zone, setZone] = useState('');
  const [capacityNote, setCapacityNote] = useState('');
  const [description, setDescription] = useState('');
  const [isActive, setIsActive] = useState(true);

  const [allocModal, setAllocModal] = useState<{ open: boolean; mode: 'CREATE' | 'SET' }>({ open: false, mode: 'CREATE' });
  const [allocRackId, setAllocRackId] = useState<string>('');
  const [allocItemId, setAllocItemId] = useState<number | null>(null);
  const [allocItemCode, setAllocItemCode] = useState('');
  const [allocItemDesc, setAllocItemDesc] = useState('');
  const [allocQty, setAllocQty] = useState('0');
  const [allocPrimary, setAllocPrimary] = useState(true);
  const [allocNotes, setAllocNotes] = useState('');

  const [xferOpen, setXferOpen] = useState(false);
  const [fromRackId, setFromRackId] = useState('');
  const [toRackId, setToRackId] = useState('');
  const [xferItemId, setXferItemId] = useState<number | null>(null);
  const [xferItemCode, setXferItemCode] = useState('');
  const [xferItemDesc, setXferItemDesc] = useState('');
  const [xferQty, setXferQty] = useState('');
  const [xferNotes, setXferNotes] = useState('');

  const racks = useQuery({
    queryKey: ['racks', 'list', search],
    queryFn: () => api.getWithMeta<RackRow[], PageMeta>(`/racks${qs({ pageSize: 100, search: search || undefined })}`),
  });

  const allocations = useQuery({
    queryKey: ['racks', 'allocations', search, rackFilter],
    queryFn: () => api.getWithMeta<AllocationRow[], PageMeta>(`/racks/allocations${qs({ pageSize: 100, search: search || undefined, rackId: rackFilter || undefined })}`),
  });

  const movements = useQuery({
    queryKey: ['racks', 'movements', search, rackFilter],
    queryFn: () => api.get<MovementRow[]>(`/racks/movements${qs({ pageSize: 100, search: search || undefined, rackId: rackFilter || undefined })}`),
    enabled: tab === 'movements',
  });

  const saveRackMut = useMutation({
    mutationFn: () => {
      const payload = { rackCode, rackName, location, zone, capacityNote, description, isActive };
      return rackModal.editing
        ? api.put<RackRow>(`/racks/${rackModal.editing.id}`, payload)
        : api.post<RackRow>('/racks', payload);
    },
    onSuccess: (r) => {
      toast.success(`Saved rack ${r.rack_code}`);
      setRackModal({ open: false, editing: null });
      void qc.invalidateQueries({ queryKey: ['racks'] });
    },
    onError: (e) => toast.fromError(e, 'Could not save rack'),
  });

  const saveAllocMut = useMutation({
    mutationFn: () => {
      if (!allocRackId || !allocItemId) throw new Error('Select both a rack and an item.');
      return api.post('/racks/allocate', {
        rackId: Number(allocRackId),
        itemId: allocItemId,
        allocatedQty: Number(allocQty || 0),
        isPrimary: allocPrimary,
        notes: allocNotes,
        mode: allocModal.mode,
      });
    },
    onSuccess: () => {
      toast.success('Rack allocation saved');
      setAllocModal({ open: false, mode: 'CREATE' });
      void qc.invalidateQueries({ queryKey: ['racks'] });
    },
    onError: (e) => toast.fromError(e, 'Could not save rack allocation'),
  });

  const xferMut = useMutation({
    mutationFn: () => {
      if (!fromRackId || !toRackId || !xferItemId || !(Number(xferQty) > 0)) {
        throw new Error('Select source rack, destination rack, item, and quantity.');
      }
      return api.post('/racks/transfer', {
        fromRackId: Number(fromRackId),
        toRackId: Number(toRackId),
        itemId: xferItemId,
        qty: Number(xferQty),
        notes: xferNotes,
      });
    },
    onSuccess: () => {
      toast.success('Rack quantity transferred');
      setXferOpen(false);
      setXferQty(''); setXferNotes('');
      void qc.invalidateQueries({ queryKey: ['racks'] });
    },
    onError: (e) => toast.fromError(e, 'Transfer failed'),
  });

  const delAllocMut = useMutation({
    mutationFn: (allocId: number) => api.del(`/racks/allocations/${allocId}`),
    onSuccess: () => {
      toast.success('Removed rack allocation');
      void qc.invalidateQueries({ queryKey: ['racks'] });
    },
    onError: (e) => toast.fromError(e, 'Cannot remove allocation'),
  });

  const openEditRack = (r: RackRow) => {
    setRackCode(r.rack_code);
    setRackName(r.rack_name);
    setLocation(r.location);
    setZone(r.zone);
    setCapacityNote(r.capacity_note);
    setDescription(r.description);
    setIsActive(r.is_active);
    setRackModal({ open: true, editing: r });
  };

  const openNewRack = () => {
    setRackCode(''); setRackName(''); setLocation(''); setZone(''); setCapacityNote(''); setDescription(''); setIsActive(true);
    setRackModal({ open: true, editing: null });
  };

  const rackOptions = (racks.data?.data ?? []).map((r) => ({
    value: r.id,
    label: `${r.rack_code} — ${r.rack_name}${r.location ? ` (${r.location})` : ''}`,
  }));

  const allocCols: Column<AllocationRow>[] = [
    { key: 'rack', header: 'Rack', render: (a) => <><div className="cell-code">{a.rack_code}</div><div className="cell-muted" style={{ fontSize: 'var(--text-2xs)' }}>{a.rack_name}{a.location ? ` · ${a.location}` : ''}</div></> },
    { key: 'item', header: 'Item', render: (a) => <><div className="cell-code">{a.item_code}</div><div className="cell-strong">{a.item_name || a.item_description}</div></> },
    { key: 'rqty', header: 'Rack Qty', align: 'right', render: (a) => <span className="num cell-strong">{qty(a.allocated_qty)} {text(a.uom_code)}</span> },
    { key: 'lqty', header: 'Item Live Stock', align: 'right', render: (a) => <span className="num cell-muted">{qty(a.live_stock_qty)} {text(a.uom_code)}</span> },
    { key: 'primary', header: 'Primary', align: 'center', render: (a) => (a.is_primary ? <Badge tone="success">Primary</Badge> : <span className="cell-faint">—</span>) },
    { key: 'notes', header: 'Notes', render: (a) => <span className="cell-muted">{text(a.notes)}</span> },
    {
      key: 'act', header: '', align: 'right', width: '90px',
      render: (a) => (
        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }}>
          {can('rack.edit') && (
            <Button
              size="sm" variant="ghost" title="Edit rack qty"
              onClick={() => {
                setAllocRackId(String(a.rack_id));
                setAllocItemId(a.item_id);
                setAllocItemCode(a.item_code);
                setAllocItemDesc(a.item_description);
                setAllocQty(String(a.allocated_qty));
                setAllocPrimary(a.is_primary);
                setAllocNotes(a.notes);
                setAllocModal({ open: true, mode: 'SET' });
              }}
            >
              <Pencil size={13} />
            </Button>
          )}
          {can('rack.edit') && Number(a.allocated_qty) <= 0 && (
            <Button size="sm" variant="ghost" title="Remove empty allocation" onClick={() => delAllocMut.mutate(a.id)}>
              <Trash2 size={13} />
            </Button>
          )}
        </div>
      ),
    },
  ];

  const rackCols: Column<RackRow>[] = [
    { key: 'code', header: 'Rack Code', render: (r) => <span className="cell-code">{r.rack_code}</span> },
    { key: 'name', header: 'Rack Name', render: (r) => <span className="cell-strong">{r.rack_name}</span> },
    { key: 'loc', header: 'Location / Bay', render: (r) => text(r.location) },
    { key: 'zone', header: 'Zone', render: (r) => text(r.zone) },
    { key: 'items', header: 'Allocated Items', align: 'right', render: (r) => <span className="num">{count(r.item_count)}</span> },
    { key: 'qty', header: 'Total Rack Qty', align: 'right', render: (r) => <span className="num cell-strong">{qty(r.total_allocated_qty)}</span> },
    { key: 'status', header: 'Status', align: 'center', render: (r) => (r.is_active ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>) },
    {
      key: 'act', header: '', align: 'right', width: '60px',
      render: (r) => can('rack.edit') ? <Button size="sm" variant="ghost" onClick={() => openEditRack(r)}><Pencil size={13} /></Button> : null,
    },
  ];

  const moveCols: Column<MovementRow>[] = [
    { key: 'at', header: 'Timestamp', render: (m) => <span className="cell-muted">{formatDateTime(m.created_at)}</span> },
    { key: 'rack', header: 'Rack', render: (m) => <span className="cell-code">{m.rack_code}</span> },
    { key: 'item', header: 'Item', render: (m) => <><span className="cell-code">{m.item_code}</span> <span className="cell-muted">{m.item_description}</span></> },
    {
      key: 'delta', header: 'Change', align: 'right',
      render: (m) => (
        <span className="num cell-strong" style={{ color: Number(m.delta_qty) >= 0 ? 'var(--success-600)' : 'var(--danger-600)' }}>
          {Number(m.delta_qty) >= 0 ? `+${qty(m.delta_qty)}` : qty(m.delta_qty)}
        </span>
      ),
    },
    { key: 'bal', header: 'Rack Balance', align: 'right', render: (m) => <span className="num">{qty(m.balance_after)}</span> },
    { key: 'ref', header: 'Reference', render: (m) => <span>{m.reference_type} {m.reference_no ? `· ${m.reference_no}` : ''}</span> },
    { key: 'notes', header: 'Notes', render: (m) => text(m.notes) },
  ];

  return (
    <>
      <PageHeader
        title="Rack Management System"
        subtitle="Manage store racks, locate items by rack, allocate stock without duplicates, and track movements"
        breadcrumbs={[{ label: 'Inventory & Stock', to: '/inventory' }, { label: 'Rack Management' }]}
        actions={
          <>
            {can('rack.export') && (
              <Button
                variant="secondary" size="sm" icon={<Download size={13} />}
                onClick={() => void download(`/racks/export${qs({ search: search || undefined, rackId: rackFilter || undefined })}`, 'rack-allocations.xlsx')}
              >
                Export Report
              </Button>
            )}
            {can('rack.adjust') && (
              <Button variant="secondary" size="sm" icon={<ArrowRightLeft size={13} />} onClick={() => setXferOpen(true)}>
                Transfer Rack
              </Button>
            )}
            {can('rack.create') && (
              <>
                <Button
                  variant="secondary" size="sm" icon={<Warehouse size={13} />}
                  onClick={() => {
                    setAllocRackId(''); setAllocItemId(null); setAllocItemCode(''); setAllocItemDesc('');
                    setAllocQty('0'); setAllocPrimary(true); setAllocNotes('');
                    setAllocModal({ open: true, mode: 'CREATE' });
                  }}
                >
                  Allocate Item
                </Button>
                <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={openNewRack}>
                  New Rack
                </Button>
              </>
            )}
          </>
        }
      />

      <div style={{ marginBottom: 'var(--sp-3)' }}>
        <Tabs
          tabs={[
            { key: 'allocations', label: 'Item-Rack Lookup & Allocations', count: allocations.data?.meta.total },
            { key: 'racks', label: 'Racks Master', count: racks.data?.meta.total },
            { key: 'movements', label: 'Rack Movement Log' },
          ]}
          active={tab}
          onChange={(k) => setTab(k as typeof tab)}
        />
      </div>

      <Card style={{ marginBottom: 'var(--sp-3)' }}>
        <CardBody style={{ padding: 'var(--sp-3)' }}>
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <Input
              className="input-sm"
              style={{ maxWidth: 320 }}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Lookup item code / name or rack code / location…"
            />
            {tab !== 'racks' && (
              <Select
                className="input-sm"
                style={{ width: 240 }}
                value={rackFilter}
                onChange={(e) => setRackFilter(e.target.value)}
                options={rackOptions}
                placeholder="All racks"
              />
            )}
          </div>
        </CardBody>
      </Card>

      {tab === 'allocations' && (
        <DataTable
          columns={allocCols}
          rows={allocations.data?.data ?? []}
          rowKey={(r) => r.id}
          loading={allocations.isLoading}
          error={allocations.error}
          onRetry={() => void allocations.refetch()}
          emptyTitle="No rack allocations yet"
          emptyMessage="Allocate an item to a rack to track its physical bin location and quantity."
        />
      )}

      {tab === 'racks' && (
        <DataTable
          columns={rackCols}
          rows={racks.data?.data ?? []}
          rowKey={(r) => r.id}
          loading={racks.isLoading}
          error={racks.error}
          onRetry={() => void racks.refetch()}
          emptyTitle="No racks defined"
          emptyMessage="Create your first rack code and location."
        />
      )}

      {tab === 'movements' && (
        <DataTable
          columns={moveCols}
          rows={movements.data ?? []}
          rowKey={(r) => r.id}
          loading={movements.isLoading}
          error={movements.error}
          onRetry={() => void movements.refetch()}
          emptyTitle="No rack movements yet"
          emptyMessage="Movements appear automatically on GRN receipt, issues, transfers, and approved losses."
        />
      )}

      <Modal
        open={rackModal.open}
        onClose={() => setRackModal({ open: false, editing: null })}
        title={rackModal.editing ? `Edit Rack — ${rackModal.editing.rack_code}` : 'New Rack'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setRackModal({ open: false, editing: null })}>Cancel</Button>
            <Button variant="primary" loading={saveRackMut.isPending} onClick={() => saveRackMut.mutate()}>Save Rack</Button>
          </>
        }
      >
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Field label="Rack Code" required><Input value={rackCode} onChange={(e) => setRackCode(e.target.value)} placeholder="e.g. R-A1" /></Field>
          <Field label="Rack Name" required><Input value={rackName} onChange={(e) => setRackName(e.target.value)} placeholder="e.g. Bay A Rack 1" /></Field>
          <Field label="Location"><Input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Main Store / Floor 1" /></Field>
          <Field label="Zone"><Input value={zone} onChange={(e) => setZone(e.target.value)} placeholder="RM / Spares" /></Field>
          <Field label="Capacity Note" span="full"><Input value={capacityNote} onChange={(e) => setCapacityNote(e.target.value)} placeholder="Optional weight or pallet capacity" /></Field>
          <Field label="Description" span="full"><Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional" /></Field>
          <div className="field-span-full"><Checkbox label="Active" checked={isActive} onChange={setIsActive} /></div>
        </div>
      </Modal>

      <Modal
        open={allocModal.open}
        onClose={() => setAllocModal({ open: false, mode: 'CREATE' })}
        title={allocModal.mode === 'SET' ? 'Update Rack Allocation' : 'Allocate Item to Rack'}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAllocModal({ open: false, mode: 'CREATE' })}>Cancel</Button>
            <Button variant="primary" loading={saveAllocMut.isPending} onClick={() => saveAllocMut.mutate()}>Save Allocation</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Field label="Rack" required>
            <Select
              disabled={allocModal.mode === 'SET'}
              value={allocRackId}
              onChange={(e) => setAllocRackId(e.target.value)}
              options={rackOptions}
              placeholder="Select rack…"
            />
          </Field>
          <Field label="Item" required>
            <ItemSelect
              disabled={allocModal.mode === 'SET'}
              value={allocItemId}
              selectedCode={allocItemCode}
              selectedDescription={allocItemDesc}
              onChange={(id, itm: ItemOption | null) => {
                setAllocItemId(id);
                setAllocItemCode(itm?.item_code ?? '');
                setAllocItemDesc(itm?.item_description ?? '');
              }}
            />
          </Field>
          <Field label="Rack Quantity">
            <Input numeric type="number" step="0.0001" min="0" value={allocQty} onChange={(e) => setAllocQty(e.target.value)} />
          </Field>
          <Checkbox label="Primary storage rack for this item" checked={allocPrimary} onChange={setAllocPrimary} />
          <Field label="Notes"><Input value={allocNotes} onChange={(e) => setAllocNotes(e.target.value)} placeholder="Bin / shelf detail" /></Field>
        </div>
      </Modal>

      <Modal
        open={xferOpen}
        onClose={() => setXferOpen(false)}
        title="Transfer Item Quantity Between Racks"
        footer={
          <>
            <Button variant="ghost" onClick={() => setXferOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={xferMut.isPending} onClick={() => xferMut.mutate()}>Transfer</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Field label="Item" required>
            <ItemSelect
              value={xferItemId}
              selectedCode={xferItemCode}
              selectedDescription={xferItemDesc}
              onChange={(id, itm: ItemOption | null) => {
                setXferItemId(id);
                setXferItemCode(itm?.item_code ?? '');
                setXferItemDesc(itm?.item_description ?? '');
              }}
            />
          </Field>
          <Field label="From Rack" required><Select value={fromRackId} onChange={(e) => setFromRackId(e.target.value)} options={rackOptions} placeholder="Select source rack…" /></Field>
          <Field label="To Rack" required><Select value={toRackId} onChange={(e) => setToRackId(e.target.value)} options={rackOptions} placeholder="Select destination rack…" /></Field>
          <Field label="Quantity" required><Input numeric type="number" step="0.0001" min="0" value={xferQty} onChange={(e) => setXferQty(e.target.value)} /></Field>
          <Field label="Notes"><Input value={xferNotes} onChange={(e) => setXferNotes(e.target.value)} placeholder="Transfer reason" /></Field>
        </div>
      </Modal>
    </>
  );
}
