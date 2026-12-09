/**
 * Modal dialog for per-label quantity allocation in GRN (Feature C).
 *
 * Allows users to allocate specific quantities to individual labels,
 * rather than only equal distribution across all labels.
 *
 * Enforces total allocation = Received Qty validation, supports unequal quantities,
 * adding/removing labels, auto-equal distribution, clearing custom allocation,
 * and keyboard-friendly number input without spinner buttons.
 */
import { useEffect, useMemo, useState } from 'react';
import { Plus, Trash2, Sliders, CheckCircle2, AlertTriangle, RotateCcw } from 'lucide-react';
import { Modal, Button, QtyInput } from './ui';
import { qty, distributeQty, text } from '../lib/format';
import { compareQty, minusQty, quantityProblem, sumQty } from '../lib/quantity';

export interface LabelAllocationModalProps {
  open: boolean;
  itemCode: string;
  itemDescription: string;
  targetQty: number | string;
  uomCode?: string | null;
  initialAllocations?: string[] | null;
  defaultLabelCount?: number | string | null;
  onSave: (allocations: string[]) => void;
  onClear: () => void;
  onClose: () => void;
}

export function LabelAllocationModal({
  open,
  itemCode,
  itemDescription,
  targetQty,
  uomCode,
  initialAllocations,
  defaultLabelCount,
  onSave,
  onClear,
  onClose,
}: LabelAllocationModalProps) {
  const numericTarget = useMemo(() => {
    const n = Number(targetQty);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }, [targetQty]);

  // Working allocation list
  const [allocations, setAllocations] = useState<string[]>([]);

  // Initialize allocations whenever modal opens
  useEffect(() => {
    if (!open) return;
    if (initialAllocations && initialAllocations.length > 0) {
      setAllocations(initialAllocations.map((v) => Number(v || 0).toFixed(4)));
    } else {
      const count = Math.max(1, Math.trunc(Number(defaultLabelCount ?? 1)) || 1);
      setAllocations(distributeQty(numericTarget, count));
    }
  }, [open, initialAllocations, defaultLabelCount, numericTarget]);

  // Exact in ten-thousandths (lib/quantity.ts): a 0.0005 float tolerance let labels of 5 and
  // 4.9997 pass for a receipt of 10.
  const totalAllocated = useMemo(() => sumQty(allocations), [allocations]);
  const diff = Number(minusQty(numericTarget, totalAllocated));
  const isMatch = compareQty(totalAllocated, numericTarget) === 0
    && allocations.every((v) => quantityProblem(v) === null);

  const updateAllocation = (index: number, val: string) => {
    setAllocations((prev) => {
      const next = [...prev];
      next[index] = val;
      return next;
    });
  };

  const addLabel = () => {
    setAllocations((prev) => {
      const remaining = minusQty(numericTarget, sumQty(prev));
      return [...prev, compareQty(remaining, 0) > 0 ? remaining : '0.0000'];
    });
  };

  const removeLabel = (index: number) => {
    if (allocations.length <= 1) return;
    setAllocations((prev) => prev.filter((_, i) => i !== index));
  };

  const distributeEqually = () => {
    const count = Math.max(1, allocations.length);
    setAllocations(distributeQty(numericTarget, count));
  };

  const handleClear = () => {
    onClear();
    onClose();
  };

  const handleSave = () => {
    if (!isMatch) return;
    // Format to 4 decimal places
    const clean = allocations.map((v) => sumQty([v]));
    onSave(clean);
    onClose();
  };

  if (!open) return null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Label Quantity Allocation"
      subtitle={`${itemCode} — ${itemDescription}`}
      size="md"
      footer={
        <div style={{ display: 'flex', width: '100%', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--sp-2)' }}>
          <Button variant="ghost" size="sm" icon={<RotateCcw size={14} />} onClick={handleClear} title="Revert to standard equal distribution">
            Reset to Equal
          </Button>
          <div style={{ display: 'flex', gap: 'var(--sp-2)' }}>
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!isMatch || allocations.length === 0}
              onClick={handleSave}
            >
              Save Allocation
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
        {/* Header toolbar */}
        <div style={{
          display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap',
          gap: 'var(--sp-2)', padding: 'var(--sp-2) var(--sp-3)', background: 'var(--bg-inset)',
          borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)',
        }}>
          <div>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>Required Received Qty: </span>
            <strong style={{ fontSize: 'var(--text-md)', color: 'var(--ink-900)' }}>{qty(numericTarget)} {text(uomCode)}</strong>
          </div>
          <div style={{ display: 'flex', gap: 'var(--sp-2)' }}>
            <Button variant="ghost" size="sm" icon={<Sliders size={13} />} onClick={distributeEqually} title="Divide received quantity equally across all labels">
              Distribute Equally
            </Button>
            <Button variant="secondary" size="sm" icon={<Plus size={13} />} onClick={addLabel}>
              Add Label
            </Button>
          </div>
        </div>

        {/* Labels Table */}
        <div style={{ maxHeight: '340px', overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
          <table className="table table-compact" style={{ width: '100%', margin: 0 }}>
            <thead>
              <tr>
                <th style={{ width: 44, textAlign: 'center' }}>#</th>
                <th style={{ width: 100 }}>Label</th>
                <th className="right" style={{ minWidth: 140 }}>Quantity {uomCode ? `(${uomCode})` : ''}</th>
                <th className="right" style={{ width: 90 }}>Share</th>
                <th style={{ width: 44, textAlign: 'center' }} />
              </tr>
            </thead>
            <tbody>
              {allocations.map((val, idx) => {
                const numVal = Number(val) || 0;
                const sharePct = numericTarget > 0 ? ((numVal / numericTarget) * 100).toFixed(1) : '0.0';
                return (
                  <tr key={idx}>
                    <td style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>{idx + 1}</td>
                    <td>
                      <span className="cell-code" style={{ fontSize: 'var(--text-xs)' }}>Label {idx + 1}</span>
                    </td>
                    <td className="right">
                      <QtyInput
                        className="input-sm"
                        style={{ textAlign: 'right', fontWeight: 600 }}
                        value={val}
                        onChange={(e) => updateAllocation(idx, e.target.value)}
                        aria-label={`Quantity for label ${idx + 1}`}
                      />
                    </td>
                    <td className="right num" style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>
                      {sharePct}%
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={allocations.length <= 1}
                        onClick={() => removeLabel(idx)}
                        title={allocations.length <= 1 ? 'At least one label is required' : `Remove label ${idx + 1}`}
                      >
                        <Trash2 size={13} style={{ color: allocations.length <= 1 ? 'var(--text-faint)' : 'var(--danger-600)' }} />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Validation summary box */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 'var(--sp-2)', padding: 'var(--sp-2) var(--sp-3)',
          borderRadius: 'var(--radius-sm)',
          background: isMatch ? 'var(--success-50, #f0fdf4)' : 'var(--danger-50, #fef2f2)',
          border: `1px solid ${isMatch ? 'var(--success-200, #bbf7d0)' : 'var(--danger-200, #fecaca)'}`,
          fontSize: 'var(--text-sm)',
        }}>
          {isMatch ? (
            <>
              <CheckCircle2 size={16} style={{ color: 'var(--success-700, #15803d)', flexShrink: 0 }} />
              <span style={{ color: 'var(--success-800, #166534)' }}>
                <strong>Total Allocated: {qty(totalAllocated)} {text(uomCode)}</strong> — Exactly matches received quantity ({allocations.length} label{allocations.length !== 1 ? 's' : ''}).
              </span>
            </>
          ) : (
            <>
              <AlertTriangle size={16} style={{ color: 'var(--danger-700, #b91c1c)', flexShrink: 0 }} />
              <span style={{ color: 'var(--danger-800, #991b1b)' }}>
                <strong>Total Allocated: {qty(totalAllocated)} / {qty(numericTarget)} {text(uomCode)}</strong>
                {' · '}
                {diff > 0 ? `Unallocated: ${qty(diff)} remaining` : `Over-allocated by ${qty(-diff)}`}
              </span>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
