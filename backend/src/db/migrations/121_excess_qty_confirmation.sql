-- ============================================================================
-- 121 — Excess quantities accepted with confirmation (owner rule, 3-Dec-2026)
--
-- A PO quantity above the indent line's Pending PO Qty, and a GRN quantity above the PO line's
-- outstanding quantity, are ACCEPTED: the form warns, the user confirms the excess with a reason,
-- the quantity is recorded exactly as entered and the confirmation goes into the audit trail
-- (domain/quantities.ts ExcessGate). Until now both were hard-blocked.
--
-- 1. The company-wide switches po.allow_over_order and grn.allow_over_receipt (seeded OFF since
--    the first release, read by no code) are turned ON. ON = excess allowed with confirmation;
--    OFF = refused as before. An administrator can still switch either OFF on the Settings screen.
--
-- 2. The database backstop against over-ordering by an ERP purchase order (067
--    fn_po_source_within_approved, a deferred constraint trigger on po_indent_sources) lets an
--    excess through only when BOTH the switch is ON AND the transaction that wrote it confirmed
--    the excess (the API sets the transaction-local zolex.po_excess_confirmed = 'on' after the
--    user confirmed it). A write by any other path (script, SQL) is still refused. The HOD
--    approval rule is unchanged: an unapproved line can never be ordered.
--
-- Nothing else changes: the balance views already clamp at zero (v_indent_line_balance
-- pending_po_qty = MAX(0, approved - ordered); v_po_line_balance pending_grn_qty =
-- MAX(0, po_qty - received)) and v_po_header_balance derives COMPLETED when nothing is pending.
-- ============================================================================

INSERT INTO app_settings (key, value, description)
VALUES
  ('po.allow_over_order', 'true'::jsonb,
   'Allow a PO quantity above the indent''s pending (HOD-approved) quantity. ON: accepted after a warning, when the user confirms the excess with a reason (audited). OFF: refused.'),
  ('grn.allow_over_receipt', 'true'::jsonb,
   'Allow a GRN quantity above the PO''s outstanding quantity. ON: accepted after a warning, when the user confirms the excess with a reason (audited). OFF: refused.')
ON CONFLICT (key) DO UPDATE
  SET value = EXCLUDED.value, description = EXCLUDED.description, updated_at = now();

CREATE OR REPLACE FUNCTION fn_po_source_within_approved() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  erp_po    BOOLEAN;
  po_status TEXT;
  bal       RECORD;
BEGIN
  SELECT (poh.created_by IS NOT NULL), poh.status INTO erp_po, po_status
    FROM purchase_order_lines pol JOIN purchase_order_headers poh ON poh.id = pol.po_id
   WHERE pol.id = NEW.po_line_id;
  IF erp_po IS NOT TRUE OR po_status = 'CANCELLED' THEN
    RETURN NULL;
  END IF;
  SELECT indent_no, line_no, approval_state, approved_qty, ordered_qty INTO bal
    FROM v_indent_line_balance WHERE indent_line_id = NEW.indent_line_id;
  IF bal.approval_state IS DISTINCT FROM 'APPROVED' THEN
    RAISE EXCEPTION 'Indent % line % is not HOD-approved (%): it cannot be ordered.', bal.indent_no, bal.line_no, bal.approval_state
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_po_source_within_approved';
  END IF;
  IF bal.ordered_qty > bal.approved_qty
     AND NOT (COALESCE(current_setting('zolex.po_excess_confirmed', TRUE), '') = 'on'
              AND COALESCE((SELECT value = 'true'::jsonb FROM app_settings WHERE key = 'po.allow_over_order'), FALSE)) THEN
    RAISE EXCEPTION 'Indent % line % would be ordered % against an approved % .', bal.indent_no, bal.line_no, bal.ordered_qty, bal.approved_qty
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_po_source_within_approved';
  END IF;
  RETURN NULL;
END
$fn$;
