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
import { Modal, Button, Input, Badge, LoadingBlock, ErrorState } from './ui';
import { qty, formatDate, toShortUom } from '../lib/format';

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
  const reqQtyNum = Number(targetIssueQty) || 0;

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

  const mlns = data?.mlns ?? [];
  const isInteger = data?.isIntegerUom ?? false;

  // Compute FIFO auto-allocation
  const computeFifo = useMemo(() => {
    let remaining = reqQtyNum;
    const res: Record<string, string> = {};
    for (const m of mlns) {
      if (remaining <= 0) break;
      const avail = Number(m.availableQty);
      if (avail <= 0) continue;
      const toTake = Math.min(avail, remaining);
      res[m.mlnNo] = String(toTake);
      remaining -= toTake;
    }
    return res;
  }, [mlns, reqQtyNum]);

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

  const handleQtyChange = (mlnNo: string, val: string) => {
    setAllocations((prev) => {
      const next = { ...prev };
      if (val === '' || Number(val) <= 0) {
        delete next[mlnNo];
      } else {
        next[mlnNo] = val;
      }
      return next;
    });
  };

  // Total allocated
  const totalAllocated = useMemo(() => {
    return Object.values(allocations).reduce((sum, v) => sum + (Number(v) || 0), 0);
  }, [allocations]);

  const diff = Math.round((totalAllocated - reqQtyNum) * 10000) / 10000;
  const isMatched = Math.abs(diff) < 0.0001 && totalAllocated > 0;

  // Validation
  const validationError = useMemo(() => {
    if (totalAllocated === 0 && reqQtyNum > 0) {
      return 'No quantity allocated to any MLN.';
    }
    if (Math.abs(diff) >= 0.0001) {
      if (diff > 0) {
        return `Allocated quantity (${qty(totalAllocated)}) exceeds required quantity (${qty(reqQtyNum)}) by ${qty(diff)}.`;
      }
      return `Allocated quantity (${qty(totalAllocated)}) is short by ${qty(Math.abs(diff))} of required (${qty(reqQtyNum)}).`;
    }

    for (const [mlnNo, qStr] of Object.entries(allocations)) {
      const q = Number(qStr);
      const m = mlns.find((x) => x.mlnNo === mlnNo);
      if (!m) continue;
      const avail = Number(m.availableQty);
      if (q > avail) {
        return `MLN ${mlnNo}: Allocation ${qty(q)} exceeds available ${qty(avail)}.`;
      }
      if (isInteger && !Number.isInteger(q)) {
        return `MLN ${mlnNo}: ${toShortUom(uomCode || data?.uomCode)} requires whole number quantities.`;
      }
    }

    return null;
  }, [totalAllocated, reqQtyNum, diff, allocations, mlns, isInteger, uomCode, data?.uomCode]);

  const handleConfirm = () => {
    if (validationError) return;
    const result: MlnAllocationSelection[] = Object.entries(allocations)
      .filter(([_, q]) => Number(q) > 0)
      .map(([mlnNo, q]) => ({ mlnNo, qty: String(q) }));
    onConfirm(result);
    onClose();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="MLN Stock Allocation"
      subtitle={`${itemCode} — ${itemDescription || ''} · Required: ${qty(reqQtyNum)} ${toShortUom(uomCode || data?.uomCode)}`}
      size="lg"
      footer={
        <>
          <div style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
            {isMatched ? (
              <Badge tone="success" icon={<CheckCircle2 size={13} />}>
                Allocated: {qty(totalAllocated)} / {qty(reqQtyNum)}
              </Badge>
            ) : (
              <Badge tone="danger" icon={<AlertCircle size={13} />}>
                Allocated: {qty(totalAllocated)} / {qty(reqQtyNum)} ({diff > 0 ? `+${qty(diff)}` : qty(diff)})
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
                  const hasAlloc = Number(allocVal) > 0;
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
                        <Input
                          numeric
                          type="number"
                          integerOnly={isInteger}
                          step={isInteger ? 1 : '0.0001'}
                          min="0"
                          max={m.availableQty}
                          disabled={mode === 'FIFO'}
                          className="input-sm"
                          style={{ textAlign: 'right', width: '100%' }}
                          value={allocVal}
                          placeholder="0"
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
