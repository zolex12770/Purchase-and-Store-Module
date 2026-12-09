/**
 * The confirmation an excess quantity needs (owner rule 3-Dec-2026, lib/excessQty.ts): the lines
 * above their indent's pending / PO's outstanding quantity, and a mandatory reason. Confirming
 * sends the same document again with excessConfirmed and the reason; the quantities are never
 * changed. The reason is kept in the audit trail.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button, Field, Modal, Textarea } from './ui';
import { qty } from '../lib/format';
import { EXCESS_REASON_MAX, excessReasonProblem, type ExcessLine } from '../lib/excessQty';

export function ExcessConfirmDialog({
  open, kind, lines, busy, onClose, onConfirm,
}: {
  open: boolean;
  /** PO: lines over their indents' pending quantity. GRN: lines over their PO's outstanding quantity. */
  kind: 'PO' | 'GRN';
  lines: readonly ExcessLine[];
  busy: boolean;
  onClose: () => void;
  onConfirm: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  // Each opening asks afresh.
  useEffect(() => { if (open) setReason(''); }, [open]);
  const problem = excessReasonProblem(reason);
  const isPo = kind === 'PO';

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy}
      size="lg"
      role="alertdialog"
      title={isPo ? 'Order more than the indent asks for?' : 'Receive more than the PO has outstanding?'}
      subtitle={isPo
        ? 'These lines order more than their indents still have pending. The quantity is saved exactly as entered.'
        : 'These lines receive more than their purchase orders still have outstanding. The quantity is received exactly as entered.'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Go back and change</Button>
          <Button variant="primary" loading={busy} disabled={problem !== null} onClick={() => onConfirm(reason.trim())}>
            Confirm excess and save
          </Button>
        </>
      }
    >
      <div className="table-wrap" style={{ marginBottom: 'var(--sp-3)' }}>
        <table className="table" aria-label="Excess quantity lines">
          <thead>
            <tr>
              <th>Line</th>
              <th>Item</th>
              <th>{isPo ? 'Indent' : 'Purchase order'}</th>
              <th className="right">{isPo ? 'Approved' : 'Ordered'}</th>
              <th className="right">{isPo ? 'Already ordered' : 'Already received'}</th>
              <th className="right">{isPo ? 'This PO' : 'This GRN'}</th>
              <th className="right">Excess</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={`${l.line}-${l.docNo}-${l.itemCode}`}>
                <td className="num">{l.line}</td>
                <td className="cell-code">{l.itemCode}</td>
                <td>
                  <span className="cell-code">{l.docNo || '—'}</span>
                  {l.financialYear && <span className="cell-muted" style={{ marginLeft: 6 }}>FY {l.financialYear}</span>}
                </td>
                <td className="right num">{qty(l.referenceQty)}</td>
                <td className="right num">{qty(l.alreadyQty)}</td>
                <td className="right num">{qty(l.requestedQty)}</td>
                <td className="right num" style={{ color: 'var(--warning-700)', fontWeight: 700 }}>
                  <AlertTriangle size={11} aria-hidden /> {qty(l.excessQty)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Field
        label="Reason for the excess quantity (optional)"
        error={reason.length > 0 && problem ? problem : undefined}
        hint={`${reason.trim().length} of ${EXCESS_REASON_MAX} characters · recorded in the audit trail with your name`}
      >
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={EXCESS_REASON_MAX}
                  placeholder={isPo ? 'Optional — why more is ordered than the indent asks for' : 'Optional — why more is received than the PO has outstanding'} autoFocus />
      </Field>
    </Modal>
  );
}
