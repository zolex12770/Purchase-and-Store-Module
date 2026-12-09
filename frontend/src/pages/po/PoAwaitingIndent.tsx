/**
 * Purchase Order — Indent Pending For PO.
 *
 * The Indent Pending for PO screen in its 'po' mode (p7-del, owner directive 3-Dec-2026): ONLY genuinely
 * pending lines (server scope 'po' on v_indent_line_balance: approved, open, pending qty > 0, indent neither
 * cancelled, rejected nor closed), one row per indent line, no view chips, no HOD decisions, no Reopen and no
 * Cancel / Delete. Short-close is offered only to indent.approve / po.approve holders (lib/indentLines.ts
 * pendingScreenControls).
 */
import IndentPendingLines from '../indent/IndentPendingLines';

export default function PoAwaitingIndent() {
  return <IndentPendingLines mode="po" />;
}
