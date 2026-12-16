/**
 * Requisition — create / edit (Purchase Module tab 4).
 *
 * A material REQUEST, not a purchase document — no rate/GST is collected.
 * Department and HOD are never chosen here: they are resolved server-side
 * from the signed-in requester's own user record (department -> HOD mapping,
 * lookups.extra), exactly as the brief requires ("HOD must NOT be hardcoded
 * in the frontend"). Each line shows its Live Available Stock (live stock less
 * what approved requisitions still hold), read fresh from the server. While the
 * Zero Live Stock restriction is ON (Settings → Inventory Controls, ON by default)
 * a line whose item has none available cannot be saved or submitted; the server
 * enforces the same rule. Requesting MORE than is available is still allowed.
 */
import { useState, useEffect, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Save, Send, ArrowLeft, Info, Package, History, Layers } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { useLookupOptions, useEmployees, fetchItemProfile, type ItemProfile, type ItemOption } from '../../lib/masters';
import { ItemSelect, RequesterSelect } from '../../components/MasterSelect';
import { ItemPickerDialog } from '../../components/ItemPickerDialog';
import { ItemHistoryModal } from '../../components/ItemHistoryModal';
import { matchCostCentre } from '../../lib/costCentreMatch';
import {
  mayChangeRequisition, maySubmitRequisition, requisitionFormMode, requisitionFormActions, type RequisitionParties,
} from '../../lib/requisitionAccess';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, CardBody, CardHeader, Field, Input, QtyInput, Select, EmptyState, LoadingBlock, ErrorState, Banner,
} from '../../components/ui';
import { EditConflictNotice } from '../../components/EditConflictNotice';
import { qty, today, text, toShortUom, isIntegerUom } from '../../lib/format';
import { newLineUid } from '../../lib/lineUid';
import { checkLineQuantities, isBlankLine, sumQty } from '../../lib/quantity';
import { useEditLoad, isStaleEdit } from '../../lib/editForm';

const ZERO_STOCK_MESSAGE = 'Requisition cannot be created because Live Available Stock is zero.';
interface StockAvailability {
  ruleOn: boolean;
  items: Array<{ itemId: number; itemCode: string; liveStockQty: string; allocatedQty: string; availableQty: string; blocked: boolean }>;
}

interface LineDraft {
  uid: string;
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
  mainGroupName: string;
  requestedQty: string;
  uomId: number | null;
  uomCode: string;
  /** The item's Item Master unit: a whole-number unit takes whole quantities (lines F15). */
  itemUnit: string;
  remarks: string;
  live?: ItemProfile['live'];
}

const newLine = (): LineDraft => ({
  // Never time-based: lines made in one loop (multi-item picker) collided (owner P0, 2026-12-01).
  uid: newLineUid(),
  itemId: null, itemCode: '', itemDescription: '', mainGroupName: '',
  requestedQty: '', uomId: null, uomCode: '', itemUnit: '', remarks: '',
});

export default function RequisitionForm() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const { user, can, isSuperAdmin } = useAuth();
  // p3-invsync: the same rule as the server (requisition/routes.ts canRaiseOnBehalf): the Store (requisition.issue),
  // a user administrator or a Super Admin may raise a requisition for another employee.
  const canCreateOnBehalf = can('user.admin') || can('requisition.issue') || user?.roles.includes('ADMIN') || user?.roles.includes('STORE')
    || user?.roles.includes('STORE_USER') || isSuperAdmin;

  const { data: userOptions } = useEmployees();
  const [selectedUserId, setSelectedUserId] = useState<number | null>(user?.id ?? null);

  const [requisitionDate, setRequisitionDate] = useState(today());
  const [machineId, setMachineId] = useState<number | null>(null);
  const [costCentreId, setCostCentreId] = useState<number | null>(null);
  const [remarks, setRemarks] = useState('');
  const [lines, setLines] = useState<LineDraft[]>([newLine()]);
  const [historyItemId, setHistoryItemId] = useState<number | null>(null);
  const [multiPickerOpen, setMultiPickerOpen] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const costCentreManualRef = useRef(false);
  const submitting = useRef(false);
  // The item each line chose last: a slower answer for an earlier choice never lands (lines F9).
  const latestItemChoice = useRef(new Map<string, number>());
  const [saveAttempted, setSaveAttempted] = useState(false);

  const { options: costCentres } = useLookupOptions('COST_CENTRE');
  const { raw: allDepartments } = useLookupOptions('DEPARTMENT');
  const { raw: allMachines } = useLookupOptions('MACHINE');

  const effectiveUser = userOptions?.find((u) => u.id === selectedUserId) ?? user;
  const effectiveDepartmentId = effectiveUser?.departmentId;
  const effectiveDepartmentName = (effectiveUser as { departmentName?: string | null })?.departmentName ?? (effectiveUser as { department?: string })?.department;

  const userDept = allDepartments.find((d) => d.id === effectiveDepartmentId || d.name?.trim().toLowerCase() === effectiveDepartmentName?.trim().toLowerCase());
  const fallbackHodName = ((userDept?.extra as { hodName?: string } | undefined)?.hodName) || '';

  const deptHodQuery = useQuery({
    queryKey: ['department-hod', effectiveDepartmentId],
    queryFn: () => api.get<{ departmentId: number; hodUserId: number | null; hodName: string; hod: { employee_name: string } | null }>(`/requisitions/departments/${effectiveDepartmentId}/hod`),
    enabled: Boolean(effectiveDepartmentId),
  });
  const hodName = deptHodQuery.data?.hod?.employee_name || deptHodQuery.data?.hodName || fallbackHodName;

  const machines = allMachines
    .filter((m) => !effectiveDepartmentId || m.parentId === effectiveDepartmentId)
    .map((m) => ({ value: m.id, label: m.name }));

  /** p3-invsync: an existing requisition shows its own saved requester (the name on the record), never a re-resolved one. */
  const [savedRequester, setSavedRequester] = useState<string | null>(null);
  const existing = useQuery({
    queryKey: ['requisition', id],
    queryFn: () => api.get<Record<string, unknown>>(`/requisitions/${id}`),
    enabled: isEdit,
    // A copy fetched now, never a cached one (lines F5/F6).
    refetchOnMount: 'always',
  });

  // Filled once per requisition from that fresh copy: a refetch used to fill the form again and
  // wipe what the user had typed; a change by someone else is now announced instead (lib/editForm.ts).
  const edit = useEditLoad(existing, id, (data) => {
    const d = data as {
      requisition_date: string; machine_id: number | null; cost_centre_id: number | null;
      remarks: string; lines: Record<string, unknown>[];
    };
    setRequisitionDate(String(d.requisition_date).slice(0, 10));
    {
      const r = d as { employee_name?: string | null; employee_code?: string | null };
      setSavedRequester(r.employee_name ? `${r.employee_name}${r.employee_code ? ` (${r.employee_code})` : ''}` : null);
    }
    setMachineId(d.machine_id);
    setCostCentreId(d.cost_centre_id);
    if (d.cost_centre_id) costCentreManualRef.current = true;
    if ((d as { requester_user_id?: number }).requester_user_id) {
      setSelectedUserId(Number((d as { requester_user_id?: number }).requester_user_id));
    }
    setRemarks(d.remarks ?? '');
    const loaded: LineDraft[] = (d.lines ?? []).map((l) => ({
      uid: newLineUid('E'),
      itemId: Number(l.item_id),
      itemCode: String(l.item_code ?? ''),
      itemDescription: String(l.item_description ?? ''),
      mainGroupName: String(l.main_group_name ?? ''),
      requestedQty: String(l.requested_qty ?? ''),
      uomId: l.uom_id ? Number(l.uom_id) : null,
      uomCode: String(l.uom_code ?? ''),
      itemUnit: String(l.uom_code ?? ''),
      remarks: String(l.remarks ?? ''),
    }));
    setLines(loaded);
    setSaveAttempted(false);

    // Fetch live stock for informational display, and the item's own unit — onto a line that still has the item
    void Promise.all(loaded.map(async (l) => {
      if (!l.itemId) return;
      try {
        const p = await fetchItemProfile(l.itemId);
        setLines((ls) => ls.map((x) => (x.uid === l.uid && x.itemId === p.id ? { ...x, live: p.live, itemUnit: p.uomCode ?? '' } : x)));
      } catch {
        // snapshot fields remain visible
      }
    }));
  });

  // Department -> Cost Centre auto-match
  useEffect(() => {
    if (costCentreManualRef.current) return;
    if (!effectiveDepartmentName || costCentres.length === 0) return;
    const matched = matchCostCentre(effectiveDepartmentName, costCentres);
    if (matched != null) setCostCentreId(matched);
  }, [effectiveDepartmentName, costCentres]);

  async function selectItem(uid: string, itemId: number | null) {
    if (itemId === null) {
      latestItemChoice.current.delete(uid);
      setLines((ls) => ls.map((l) => (l.uid === uid ? { ...newLine(), uid: l.uid, requestedQty: l.requestedQty } : l)));
      return;
    }
    latestItemChoice.current.set(uid, itemId);
    try {
      const p = await fetchItemProfile(itemId);
      // Picked again meanwhile: this answer is for an earlier choice and must not land (lines F9).
      if (latestItemChoice.current.get(uid) !== itemId) return;
      setLines((ls) =>
        ls.map((l) =>
          l.uid === uid
            ? {
                ...l,
                itemId: p.id,
                itemCode: p.itemCode,
                itemDescription: p.itemDescription,
                mainGroupName: p.mainGroupName ?? '',
                uomId: p.uomId,
                uomCode: p.uomCode ?? '',
                itemUnit: p.uomCode ?? '',
                live: p.live,
              }
            : l,
        ),
      );
    } catch (err) {
      toast.fromError(err, 'Could not load item details');
    }
  }

  async function handleAddMultipleItems(items: ItemOption[]) {
    const existingIds = new Set(lines.map((l) => l.itemId).filter((id): id is number => id != null));
    const itemsToAdd = items.filter((it) => !existingIds.has(it.id));
    if (itemsToAdd.length === 0) return;

    const newDrafts: LineDraft[] = itemsToAdd.map((it) => ({
      ...newLine(),
      itemId: it.id,
      itemCode: it.item_code,
      itemDescription: it.item_description,
      uomId: it.uom_id ?? null,
      uomCode: it.uom_code ?? '',
      itemUnit: it.uom_code ?? '',
      mainGroupName: it.main_group_name ?? '',
    }));

    setLines((prev) => {
      // Only an empty placeholder makes way: a lone line with a quantity or remark typed into it
      // stays, so the save check can name it (lines F19).
      const base = prev.length === 1 && isBlankLine({ itemId: prev[0]!.itemId, qty: prev[0]!.requestedQty, otherInput: prev[0]!.remarks }) ? [] : prev;
      return [...base, ...newDrafts];
    });

    // The item details fill in as they arrive, all at once, onto the lines that still carry the item.
    await Promise.allSettled(itemsToAdd.map(async (it) => {
      const p = await fetchItemProfile(it.id);
      setLines((curr) =>
        curr.map((l) =>
          l.itemId === it.id
            ? {
                ...l,
                mainGroupName: p.mainGroupName ?? l.mainGroupName,
                itemUnit: p.uomCode ?? '',
                live: p.live,
              }
            : l,
        ),
      );
    }));
  }

  const updateLine = (uid: string, patch: Partial<LineDraft>) =>
    setLines((ls) => ls.map((l) => (l.uid === uid ? { ...l, ...patch } : l)));

  const removeLine = (uid: string) => {
    latestItemChoice.current.delete(uid);
    setLines((ls) => (ls.length === 1 ? [newLine()] : ls.filter((l) => l.uid !== uid)));
  };

  // Every item line is sent; one without a valid quantity stops the save and is named — it was
  // left out of the save silently, and on an edit the server then deleted it (owner P0, lines F3).
  const itemLines = lines.filter((l) => l.itemId != null);
  const qtyCheck = checkLineQuantities(lines.map((l) => ({
    key: l.uid, itemId: l.itemId, itemCode: l.itemCode, qty: l.requestedQty, otherInput: l.remarks,
    wholeUnits: isIntegerUom(l.itemUnit), unitLabel: toShortUom(l.itemUnit),
  })));
  const totals = {
    items: itemLines.length,
    qty: sumQty(itemLines.map((l) => l.requestedQty)),
  };
  const existingStatus = (existing.data as { status?: string } | undefined)?.status;
  // A RETURNED requisition is back with its raiser to correct and resubmit; only
  // one awaiting approval is saved without resubmitting (E2E S4-05).
  const mode = requisitionFormMode(isEdit, existingStatus);
  const parties = existing.data as RequisitionParties | undefined;
  const viewer = { id: user?.id, isSuperAdmin };
  const mayChange = !isEdit || (parties ? mayChangeRequisition(parties, viewer) : false);
  const formActions = requisitionFormActions(mode, {
    mayChange,
    maySubmit: !isEdit || (parties ? maySubmitRequisition(parties, viewer) : false),
  });

  // Live Available Stock of every item on the form, read now (never cached).
  const itemIdsKey = [...new Set(lines.map((l) => l.itemId).filter((v): v is number => v != null))].sort((a, b) => a - b).join(',');
  const availability = useQuery({
    queryKey: ['requisitions', 'stock-availability', itemIdsKey, isEdit ? id : 'new'],
    queryFn: () =>
      api.get<StockAvailability>(
        `/requisitions/stock-availability?itemIds=${itemIdsKey}${isEdit && id ? `&excludeRequisitionId=${id}` : ''}`,
      ),
    enabled: itemIdsKey.length > 0,
    staleTime: 0,
    gcTime: 0,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
  const availabilityOf = (itemId: number | null) =>
    itemId == null ? undefined : availability.data?.items.find((a) => a.itemId === itemId);
  const ruleOn = availability.data?.ruleOn ?? true;
  // Item-wise requested total across all lines on this form (handles repeated items cleanly)
  const itemTotalsInForm = new Map<number, number>();
  for (const l of itemLines) {
    if (l.itemId != null && Number(l.requestedQty) > 0) {
      itemTotalsInForm.set(l.itemId, (itemTotalsInForm.get(l.itemId) ?? 0) + Number(l.requestedQty));
    }
  }
  const exceedProblemFor = (l: LineDraft): string | undefined => {
    if (!ruleOn || l.itemId == null) return undefined;
    const a = availabilityOf(l.itemId);
    if (!a || a.blocked) return undefined;
    const reqNum = Number(l.requestedQty);
    if (!Number.isFinite(reqNum) || reqNum <= 0) return undefined;
    const totalReq = itemTotalsInForm.get(l.itemId) ?? reqNum;
    const availNum = Number(a.availableQty);
    if (totalReq > availNum) {
      const u = toShortUom(l.uomCode);
      return `Requested qty (${qty(totalReq)}${u ? ` ${u}` : ''}) exceeds Available Live Stock (${qty(availNum)}${u ? ` ${u}` : ''}).`;
    }
    return undefined;
  };
  // The server names refused lines by their index among the lines sent (itemLines).
  const sentUids = useRef<string[]>([]);
  const lineError = (uid: string): string | undefined => {
    const n = sentUids.current.indexOf(uid);
    return n >= 0 ? errors[`lines.${n}.itemId`] : undefined;
  };
  /** What is wrong with a line's quantity: live stock limit, server's word on the last save, or basic qty check. */
  const qtyProblem = (uid: string): string | undefined => {
    const n = sentUids.current.indexOf(uid);
    const l = lines.find((x) => x.uid === uid);
    return (
      (l ? exceedProblemFor(l) : undefined)
      ?? (n >= 0 ? errors[`lines.${n}.requestedQty`] : undefined)
      ?? (saveAttempted ? qtyCheck.problems.get(uid) : undefined)
    );
  };

  const save = useMutation({
    mutationFn: ({ submit }: { submit: boolean }) => {
      sentUids.current = itemLines.map((l) => l.uid);
      const payload = {
        requesterUserId: selectedUserId,
        requisitionDate, machineId, costCentreId, remarks, submit,
        // The version this form was filled from: a save over someone else's is refused (409).
        ...(isEdit ? { expectedUpdatedAt: edit.version } : {}),
        lines: itemLines.map((l) => ({ itemId: l.itemId, requestedQty: l.requestedQty.trim(), remarks: l.remarks })),
      };
      return isEdit
        ? api.put<{ id: number; requisition_no: string }>(`/requisitions/${id}`, payload)
        : api.post<{ id: number; requisition_no: string }>('/requisitions', payload);
    },
    onSuccess: (res, vars) => {
      toast.success(
        vars.submit ? 'Requisition submitted for HOD approval' : isEdit ? 'Requisition saved' : 'Requisition created',
        res.requisition_no,
      );
      void qc.invalidateQueries({ queryKey: ['requisitions'] });
      navigate(`/requisitions/${res.id}`);
    },
    onError: (err) => {
      if (isStaleEdit(err)) edit.markChanged();
      if (err instanceof ApiError) setErrors(err.fieldErrors);
      toast.fromError(err);
    },
  });

  function attemptSave(submit: boolean) {
    const issues: Record<string, string> = {};
    setSaveAttempted(true);
    sentUids.current = [];
    if (!costCentreId) issues.costCentreId = 'Select a cost centre.';
    if (itemLines.length === 0) issues.lines = 'Add at least one item line with a quantity.';
    else if (qtyCheck.message) issues.lines = qtyCheck.message;
    // Live Available Stock restriction: block zero stock AND requestedQty > availableQty item-wise.
    const blocked = itemLines.filter((l) => availabilityOf(l.itemId)?.blocked);
    const exceeded = itemLines.filter((l) => Boolean(exceedProblemFor(l)));
    if (blocked.length > 0 || exceeded.length > 0) {
      sentUids.current = itemLines.map((l) => l.uid);
      itemLines.forEach((l, n) => {
        if (availabilityOf(l.itemId)?.blocked) issues[`lines.${n}.itemId`] = ZERO_STOCK_MESSAGE;
        const ex = exceedProblemFor(l);
        if (ex) issues[`lines.${n}.requestedQty`] = ex;
      });
      if (blocked.length > 0) {
        issues.lines = `${ZERO_STOCK_MESSAGE} Remove or change: ${blocked.map((l) => l.itemCode).join(', ')}.`;
      } else if (exceeded.length > 0) {
        issues.lines = exceedProblemFor(exceeded[0]!)!;
      }
    }
    setErrors(issues);
    if (Object.keys(issues).length > 0) {
      toast.error('Please complete the requisition', Object.values(issues)[0]);
      return;
    }
    if (submitting.current) return;
    submitting.current = true;
    save.mutate({ submit }, { onSettled: () => { submitting.current = false; } });
  }

  // Without the requisition there is no status or raiser to decide the form by.
  if (isEdit && existing.error && !edit.filled) return <ErrorState error={existing.error} onRetry={() => void existing.refetch()} />;
  if (isEdit && !edit.filled) return <LoadingBlock label="Loading requisition…" />;

  return (
    <>
      <PageHeader
        title={isEdit ? 'Edit Requisition' : 'Create Requisition'}
        subtitle={ruleOn
          ? 'Request material for your department. Requested quantity must not exceed Available Live Stock.'
          : 'Request material for your department. Stores issues what is physically on hand.'}
        breadcrumbs={[{ label: 'Requisition', to: '/requisitions' }, { label: isEdit ? 'Edit' : 'New' }]}
        actions={
          <>
            <Button variant="ghost" size="sm" icon={<ArrowLeft size={13} />} onClick={() => navigate('/requisitions')}>
              Cancel
            </Button>
            {formActions.save && (
              <Button variant="secondary" size="sm" icon={<Save size={13} />}
                      loading={save.isPending && !save.variables?.submit}
                      onClick={() => attemptSave(false)}>
                {formActions.save}
              </Button>
            )}
            {formActions.submit && (
              <Button variant="primary" size="sm" icon={<Send size={13} />}
                      loading={save.isPending && save.variables?.submit === true}
                      onClick={() => attemptSave(true)}>
                {formActions.submit}
              </Button>
            )}
          </>
        }
      />

      {edit.changedElsewhere && <EditConflictNotice what="This requisition" onReload={edit.reload} />}

      {/* The server would refuse the save (assertOwnRequisition / assertRequisitionEditable),
          so the form says so instead of offering it (E2E S1-06: PU opened a colleague's edit form). */}
      {isEdit && (mode === 'locked' || !mayChange) && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Banner tone="warning">
            {mode === 'locked'
              ? <>This requisition is {String(existingStatus ?? '').replace(/_/g, ' ').toLowerCase()} and can no longer be edited.</>
              : <>This requisition was raised by someone else. Only the person who raised it, its HOD or an administrator can change it.</>}
          </Banner>
        </div>
      )}

      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <CardHeader title="Requisition header" subtitle="The requisition number is issued by the system when you save" />
        <CardBody>
          <div className="form-grid">
            <Field label="Requisition no.">
              <Input value={isEdit ? String((existing.data as { requisition_no?: string })?.requisition_no ?? '') : 'Auto-generated'} disabled />
            </Field>
            <Field
              label="Requested by"
              hint={canCreateOnBehalf ? 'Select employee requesting material' : 'From your signed-in session — not editable'}
            >
              {canCreateOnBehalf && !isEdit ? (
                <RequesterSelect
                  value={selectedUserId}
                  placeholder="Select employee"
                  onChange={(uid) => {
                    costCentreManualRef.current = false;
                    setSelectedUserId(uid);
                  }}
                />
              ) : (
                <Input value={isEdit && savedRequester ? savedRequester : effectiveUser ? `${effectiveUser.employeeName} (${effectiveUser.employeeId})` : ''} disabled />
              )}
            </Field>
            <Field label="Department" hint="Auto-resolved from user profile">
              <Input value={effectiveDepartmentName ?? '—'} disabled />
            </Field>
            <Field
              label="Approving HOD"
              hint={!hodName ? '⚠️ No HOD is currently configured for this department' : 'Auto-resolved from department master'}
            >
              <Input
                value={hodName || '— (No HOD configured)'}
                disabled
                style={!hodName ? { borderColor: 'var(--warning-400)', color: 'var(--warning-700)' } : undefined}
              />
            </Field>
            <Field label="Date" required>
              <Input type="date" value={requisitionDate} onChange={(e) => setRequisitionDate(e.target.value)} />
            </Field>
            <Field label="Machine no." hint="Only your department's machines are listed">
              <Select value={machineId ?? ''} placeholder="Select machine" onChange={(e) => setMachineId(e.target.value ? Number(e.target.value) : null)} options={machines} />
            </Field>
            <Field label="Cost centre" required error={errors.costCentreId} hint="Compulsory cost centre allocation">
              <Select
                value={costCentreId ?? ''} placeholder="Select cost centre"
                invalid={Boolean(errors.costCentreId)}
                onChange={(e) => {
                  costCentreManualRef.current = true;
                  setCostCentreId(e.target.value ? Number(e.target.value) : null);
                }}
                options={costCentres}
              />
            </Field>
            <Field label="Remarks" span={2}>
              <Input value={remarks} onChange={(e) => setRemarks(e.target.value)} placeholder="Purpose of this requisition" />
            </Field>
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Item lines"
          subtitle={`${itemLines.length} item line(s)`}
          actions={
            <div className="row items-center" style={{ gap: 8 }}>
              <Button
                variant="secondary"
                size="sm"
                icon={<Layers size={13} />}
                onClick={() => setMultiPickerOpen(true)}
                title="Select multiple items from master"
              >
                Add Multiple Items
              </Button>
              <Button variant="secondary" size="sm" icon={<Plus size={13} />} onClick={() => setLines((ls) => [...ls, newLine()])}>
                Add line
              </Button>
            </div>
          }
        />
        <CardBody flush>
          {errors.lines && (
            <div style={{ padding: 'var(--sp-3) var(--sp-4)', background: 'var(--danger-50)', color: 'var(--danger-700)', fontSize: 'var(--text-sm)', borderBottom: '1px solid var(--danger-100)' }}>
              {errors.lines}
            </div>
          )}

          <div className="table-with-actions-rail">
            <div className="table-wrap">
              <table className="table table-compact">
                <thead>
                  <tr>
                    <th style={{ width: 34 }}>#</th>
                    <th style={{ minWidth: 220 }}>Item Code</th>
                    <th style={{ minWidth: 190 }}>Item Name</th>
                    <th style={{ minWidth: 120 }}>Main Group</th>
                    <th className="right" style={{ width: 100 }}>Requested Qty</th>
                    <th style={{ width: 80 }}>UOM</th>
                    <th className="right" style={{ width: 120 }} title="Live stock less what approved requisitions still hold, read now">Live Stock</th>
                    <th className="right" style={{ width: 110 }}>Pending GRN</th>
                    <th style={{ minWidth: 160 }}>Remarks</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={l.uid}>
                      <td className="cell-muted num">{i + 1}</td>
                      <td>
                        <div className="row" style={{ gap: 4 }}>
                          <div className="grow" style={{ minWidth: 0 }}>
                            <ItemSelect
                              value={l.itemId}
                              selectedCode={l.itemCode}
                              selectedDescription={l.itemDescription}
                              onChange={(itemId) => void selectItem(l.uid, itemId)}
                            />
                          </div>
                          {l.itemId != null && (
                            <Button variant="ghost" size="sm" title="Item history" icon={<History size={13} />}
                                    onClick={() => setHistoryItemId(l.itemId)} />
                          )}
                        </div>
                      </td>
                      <td className="cell-wrap cell-strong" style={{ minWidth: 160, maxWidth: 280 }}>{text(l.itemDescription)}</td>
                      <td className="cell-muted">{text(l.mainGroupName)}</td>
                      <td>
                        <QtyInput
                          className="input-sm"
                          value={l.requestedQty}
                          onChange={(e) => updateLine(l.uid, { requestedQty: e.target.value })}
                          placeholder="0"
                          integerOnly={isIntegerUom(l.itemUnit)}
                          invalid={Boolean(qtyProblem(l.uid)) || (l.itemId != null && qtyCheck.problems.has(l.uid))}
                          aria-label={`Requested quantity for ${l.itemCode || 'this line'}`}
                        />
                        {qtyProblem(l.uid) && (
                          <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{qtyProblem(l.uid)}</div>
                        )}
                      </td>
                      <td className="cell-muted">{toShortUom(l.uomCode)}</td>
                      {(() => {
                        const a = availabilityOf(l.itemId);
                        const problem = lineError(l.uid) ?? (a?.blocked ? ZERO_STOCK_MESSAGE : undefined);
                        const overLimit = Boolean(exceedProblemFor(l));
                        return (
                          <>
                            <td
                              className="right num"
                              style={{
                                color: problem || overLimit ? 'var(--danger-600)' : 'var(--text-faint)',
                                fontWeight: problem || overLimit ? 600 : 400,
                                whiteSpace: 'normal',
                              }}
                              title={a ? `Live stock ${qty(a.liveStockQty)} − held by approved requisitions ${qty(a.allocatedQty)} = available ${qty(a.availableQty)}` : undefined}
                            >
                              {l.itemId == null ? '—' : a ? qty(a.availableQty) : availability.isLoading ? '…' : l.live ? qty(l.live.liveStockQty) : '—'}
                              {problem && (
                                <div role="alert" style={{ fontSize: 'var(--text-xs)', fontWeight: 500, textAlign: 'left', marginTop: 2 }}>
                                  {problem}
                                </div>
                              )}
                            </td>
                            <td className="right num cell-muted">
                              {l.live ? qty(l.live.pendingGrnQty) : '—'}
                            </td>
                          </>
                        );
                      })()}
                      <td>
                        <Input className="input-sm" value={l.remarks} onChange={(e) => updateLine(l.uid, { remarks: e.target.value })} placeholder="Optional" />
                      </td>
                    </tr>
                  ))}
                </tbody>
                {itemLines.length > 0 && (
                  <tfoot>
                    <tr>
                      <td colSpan={4} className="cell-strong" style={{ textAlign: 'right' }}>
                        Total — {totals.items} item{totals.items === 1 ? '' : 's'}
                      </td>
                      <td className="right num cell-strong">{qty(totals.qty)}</td>
                      <td />
                      <td />
                      <td />
                      <td />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            {lines.length > 0 && (
              <div className="actions-rail">
                <table className="table table-compact">
                  <thead><tr><th style={{ width: 44 }} /></tr></thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.uid}>
                        <td className="right">
                          <Button variant="ghost" size="sm" onClick={() => removeLine(l.uid)} title="Remove line" icon={<Trash2 size={13} />} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {lines.every((l) => !l.itemId) && (
            <EmptyState
              icon={<Package />}
              title="No items selected yet"
              message="Search an Item Code above — description, UOM and Live Stock fill in automatically from the Item Master."
            />
          )}
        </CardBody>
      </Card>

      <div
        className="row"
        style={{
          gap: 8, marginTop: 'var(--sp-3)', padding: 'var(--sp-3) var(--sp-4)',
          background: 'var(--info-50)', border: '1px solid var(--info-100)',
          borderRadius: 'var(--radius-sm)', fontSize: 'var(--text-xs)', color: 'var(--info-700)',
        }}
      >
        <Info size={14} style={{ flexShrink: 0 }} />
        <span>
          {mode === 'pending' ? (
            <>This requisition is <strong>awaiting HOD approval</strong>. Saving keeps it with the HOD, who then approves, returns or rejects it.</>
          ) : mode === 'returned' ? (
            <>
              This requisition was <strong>returned for correction</strong>. <strong>Save changes</strong> keeps it with
              you; <strong>Resubmit for HOD approval</strong> sends the corrected requisition back to the HOD.
            </>
          ) : (
            <>
              <strong>Save draft</strong> keeps this editable. <strong>Submit for HOD approval</strong> sends it to your
              department's HOD. {ruleOn
                ? <>An item with zero Live Available Stock cannot be requisitioned and Requested Quantity must not exceed Available Live Stock (Inventory Controls).</>
                : <>Requesting more than the current Live Stock is allowed; Stores decides the actual issue quantity
                  later, limited only by what is physically on hand at that time.</>}
            </>
          )}
        </span>
      </div>

      <ItemHistoryModal itemId={historyItemId} context="requisition" onClose={() => setHistoryItemId(null)} />

      {multiPickerOpen && (
        <ItemPickerDialog
          open={multiPickerOpen}
          multiSelect
          selectedIds={lines.map((l) => l.itemId).filter((id): id is number => id != null)}
          onClose={() => setMultiPickerOpen(false)}
          onSelectMultiple={handleAddMultipleItems}
        />
      )}
    </>
  );
}
