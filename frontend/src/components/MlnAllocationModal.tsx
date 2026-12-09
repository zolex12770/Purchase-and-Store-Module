/**
 * MLN Allocation Modal (Requirement 1 — MLN-wise Stock Issue).
 *
 * Allows users to choose FIFO (default/recommended) or manually select
 * specific MLN lots when issuing material in Requisition Issue and Direct Issue.
 *
 * Enforces:
 * - Sum of MLN allocations == Total issue quantity
 * - Individual MLN allocation <= available quantity in that MLN
 * - Integer quantities for discrete/countable UOMs (Nos, Pcs, etc.)
 * - Only eligible MLNs (posted GRNs, passed QC) are displayed
 */
import { useState, useEffect, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, AlertCircle, RotateCcw } from 'lucide-react';
import { api } from '../lib/api';
import { Modal, Button, QtyInput, Badge, LoadingBlock, ErrorState } from './ui';
import { qty, formatDate, toShortUom } from '../lib/format';
import { compareQty, minusQty, plainQty, qtyUnits, quantityProblem, sumQty, takeFromLots } from '../lib/quantity';

export interface EligibleMlnDto {
  mlnId: number;
  mlnNo: string;
  grnId: number;
  grnNo: string;
  grnDate: string | null;
  inwardAt: string;
  batchNo: string;
  location: string;
  originalQty: string;
  alreadyIssuedQty: string;
  availableQty: string;
  qcStatus: string;
}

export interface ItemMlnsResponse {
  itemId: number;
  itemCode: string;
  itemDescription: string;
  uomCode: string | null;
  isIntegerUom: boolean;
  liveStockQty: string;
  mlnStockQty: string;
  mlns: EligibleMlnDto[];
}

export interface MlnAllocationSelection {
  mlnNo: string;
  qty: string;
}

interface MlnAllocationModalProps {
  open: boolean;
  onClose: () => void;
  itemId: number;
  itemCode: string;
  itemDescription?: string;
  uomCode?: string | null;
  targetIssueQty: string | number;
  initialAllocations?: MlnAllocationSelection[];
  onConfirm: (allocations: MlnAllocationSelection[]) => void;
}

export function MlnAllocationModal({
  open,
  onClose,
  itemId,
  itemCode,
  itemDescription,
  uomCode,
  targetIssueQty,
  initialAllocations,
  onConfirm,
}: MlnAllocationModalProps) {
  const reqQty = plainQty(targetIssueQty);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['item-eligible-mlns', itemId],
    queryFn: async () => {
      try {
        return await api.get<ItemMlnsResponse>(`/inventory/items/${itemId}/mlns`);
      } catch (err: any) {
        if (err?.status === 404) {
          return await api.get<ItemMlnsResponse>(`/items/${itemId}/mlns`);
        }
        throw err;
      }
    },
    enabled: open && Boolean(itemId),
    staleTime: 5000,
  });

  const [mode, setMode] = useState<'FIFO' | 'MANUAL'>('FIFO');
  const [allocations, setAllocations] = useState<Record<string, string>>({});

  // One array per answer: a fresh [] on every render while loading re-ran the FIFO and the
  // initialising effect on every render.
  const mlns = useMemo(() => data?.mlns ?? [], [data]);
  const isInteger = data?.isIntegerUom ?? false;

  // FIFO auto-allocation: exact, oldest lot first (lib/quantity.ts takeFromLots, lines F8)
  const computeFifo = useMemo(
    () => takeFromLots(mlns.map((m) => ({ key: m.mlnNo, available: m.availableQty })), reqQty),
    [mlns, reqQty],
  );

  // Initialise on open or data load
  useEffect(() => {
    if (!open) return;
    if (initialAllocations && initialAllocations.length > 0) {
      setMode('MANUAL');
      const map: Record<string, string> = {};
      for (const a of initialAllocations) {
        map[a.mlnNo] = String(a.qty);
      }
      setAllocations(map);
    } else {
      setMode('FIFO');
      setAllocations(computeFifo);
    }
  }, [open, initialAllocations, computeFifo]);

  // When switching modes
  const handleSwitchMode = (newMode: 'FIFO' | 'MANUAL') => {
    setMode(newMode);
    if (newMode === 'FIFO') {
      setAllocations(computeFifo);
    }
  };

  // Each box keeps exactly what is typed: "0" (the first key of "0.5") used to delete the entry
  // and clear the box (lines F8). Empty and zero entries are dropped only when confirming.
  const handleQtyChange = (mlnNo: string, val: string) => {
    setAllocations((prev) => ({ ...prev, [mlnNo]: val }));
  };

  // Total allocated, exact (lib/quantity.ts)
  const totalAllocated = useMemo(() => sumQty(Object.values(allocations)), [allocations]);
  const diff = minusQty(totalAllocated, reqQty);
  const isMatched = compareQty(diff, 0) === 0 && compareQty(totalAllocated, 0) > 0;

  // Validation
  const validationError = useMemo(() => {
    for (const [mlnNo, qStr] of Object.entries(allocations)) {
      if (qStr.trim() === '' || qtyUnits(qStr) === 0n) continue;
      const problem = quantityProblem(qStr, { wholeUnits: isInteger, unitLabel: toShortUom(uomCode || data?.uomCode) });
      if (problem) return `MLN ${mlnNo}: ${problem}`;
      const m = mlns.find((x) => x.mlnNo === mlnNo);
      if (m && compareQty(qStr, m.availableQty) > 0) {
        return `MLN ${mlnNo}: Allocation ${qty(qStr)} exceeds available ${qty(m.availableQty)}.`;
      }
    }
    if (compareQty(totalAllocated, 0) === 0 && compareQty(reqQty, 0) > 0) {
      return 'No quantity allocated to any MLN.';
    }
    if (compareQty(diff, 0) > 0) {
      return `Allocated quantity (${qty(totalAllocated)}) exceeds required quantity (${qty(reqQty)}) by ${qty(diff)}.`;
    }
    if (compareQty(diff, 0) < 0) {
      return `Allocated quantity (${qty(totalAllocated)}) is short by ${qty(minusQty(reqQty, totalAllocated))} of required (${qty(reqQty)}).`;
    }
    return null;
  }, [totalAllocated, reqQty, diff, allocations, mlns, isInteger, uomCode, data?.uomCode]);

  const handleConfirm = () => {
    if (validationError) return;
    const result: MlnAllocationSelection[] = Object.entries(allocations)
      .filter(([, q]) => compareQty(q, 0) > 0)
      .map(([mlnNo, q]) => ({ mlnNo, qty: plainQty(q) }));
    onConfirm(result);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="MLN Stock Allocation"
      subtitle={`${itemCode} — ${itemDescription || ''} · Required: ${qty(reqQty)} ${toShortUom(uomCode || data?.uomCode)}`}
      size="lg"
      footer={
        <>
          <div style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
            {isMatched ? (
              <Badge tone="success" icon={<CheckCircle2 size={13} />}>
                Allocated: {qty(totalAllocated)} / {qty(reqQty)}
              </Badge>
            ) : (
              <Badge tone="danger" icon={<AlertCircle size={13} />}>
                Allocated: {qty(totalAllocated)} / {qty(reqQty)} ({compareQty(diff, 0) > 0 ? `+${qty(diff)}` : qty(diff)})
              </Badge>
            )}
          </div>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!isMatched || Boolean(validationError)}
            onClick={handleConfirm}
          >
            Apply Allocation
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)', flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', gap: 6 }}>
          <Button
            size="sm"
            variant={mode === 'FIFO' ? 'primary' : 'secondary'}
            onClick={() => handleSwitchMode('FIFO')}
          >
            FIFO (Auto-Recommended)
          </Button>
          <Button
            size="sm"
            variant={mode === 'MANUAL' ? 'primary' : 'secondary'}
            onClick={() => handleSwitchMode('MANUAL')}
          >
            Manual Selection
          </Button>
        </div>

        {mode === 'MANUAL' && (
          <Button
            size="xs"
            variant="ghost"
            icon={<RotateCcw size={13} />}
            onClick={() => setAllocations(computeFifo)}
          >
            Reset to FIFO
          </Button>
        )}
      </div>

      {isLoading ? (
        <LoadingBlock label="Fetching available MLNs for item…" height={180} />
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : mlns.length === 0 ? (
        <div style={{ padding: 'var(--sp-4)', textAlign: 'center', color: 'var(--text-muted)' }}>
          <AlertCircle size={24} style={{ margin: '0 auto 8px', color: 'var(--warning-500)' }} />
          <div>No active MLN lots found with stock for this item.</div>
          <div style={{ fontSize: 'var(--text-xs)', marginTop: 4 }}>
            Stock will be issued from general item inventory.
          </div>
        </div>
      ) : (
        <>
          <div className="table-wrap" style={{ maxHeight: 340, overflowY: 'auto' }}>
            <table className="table table-compact" style={{ width: '100%', fontSize: 'var(--text-xs)' }}>
              <thead>
                <tr>
                  <th>MLN No</th>
                  <th>GRN Reference</th>
                  <th>Inward Date</th>
                  <th>Batch / Loc</th>
                  <th className="right">Available</th>
                  <th className="right" style={{ width: 120 }}>Issue Qty</th>
                </tr>
              </thead>
              <tbody>
                {mlns.map((m) => {
                  const allocVal = allocations[m.mlnNo] ?? '';
                  const hasAlloc = compareQty(allocVal, 0) > 0;
                  return (
                    <tr
                      key={m.mlnNo}
                      style={{
                        background: hasAlloc ? 'var(--primary-50, rgba(59, 130, 246, 0.05))' : undefined,
                      }}
                    >
                      <td>
                        <span className="cell-code" style={{ fontWeight: 600 }}>{m.mlnNo}</span>
                      </td>
                      <td>
                        <div>{m.grnNo}</div>
                        <span style={{ fontSize: '10px', color: 'var(--text-faint)' }}>{m.qcStatus}</span>
                      </td>
                      <td>{formatDate(m.grnDate || m.inwardAt)}</td>
                      <td>
                        <div>{m.batchNo || '—'}</div>
                        <span style={{ fontSize: '10px', color: 'var(--text-faint)' }}>{m.location || '—'}</span>
                      </td>
                      <td className="right num">
                        <span style={{ fontWeight: 600 }}>{qty(m.availableQty)}</span>
                      </td>
                      <td className="right">
                        <QtyInput
                          integerOnly={isInteger}
                          disabled={mode === 'FIFO'}
                          className="input-sm"
                          style={{ textAlign: 'right', width: '100%' }}
                          value={allocVal}
                          placeholder="0"
                          aria-label={`Issue quantity from ${m.mlnNo}`}
                          onChange={(e) => handleQtyChange(m.mlnNo, e.target.value)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {validationError && (
            <div
              style={{
                marginTop: 'var(--sp-2)',
                padding: '6px 12px',
                background: 'var(--danger-50)',
                color: 'var(--danger-700)',
                borderRadius: 'var(--radius-sm)',
                fontSize: 'var(--text-xs)',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <AlertCircle size={14} style={{ flexShrink: 0 }} />
              <span>{validationError}</span>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
