-- ============================================================================
-- 147 - Amend Indents, Purchase Orders and GRNs after approval (owner directive 5-Dec-2026, Part 2).
--
-- Authorised users may change an approved document: add, remove or change lines, quantities and rates,
-- always with a reason, with old and new values on record (audit_logs AMEND rows, document_history),
-- and without any silent change to stock, received quantities or money (the server refuses or asks for
-- an explicit confirmation; see modules/*/amend.ts).
--
--   indent.adjust  amend an APPROVED (or automatically CLOSED) indent; also needs the indent's approval
--                  authority (its department's HOD, a Purchase HOD or a Super Admin).
--   po.adjust      amend an issued purchase order (OPEN, PARTIALLY_RECEIVED or COMPLETED).
--   grn.adjust     remove a line of a POSTED GRN (its stock is reversed), or correct a quantity of an
--                  item a requisition has already drawn on (the lot's own issues are still protected).
--
-- Migrations run before the seed, and the seed gives an existing role only codes new to the catalogue,
-- so the grants are made here (as 141 does): each right goes to SUPER_ADMIN, to every role holding
-- system.admin, and to the roles that could already do the nearest thing today, so nobody loses an
-- ability they had: indent.adjust to indent approvers, po.adjust to the roles that could already edit an
-- issued PO (po.edit), grn.adjust to the roles that post and cancel GRNs (grn.approve). Any role can be
-- given or denied them on the Roles screen.
--
-- A removed (voided) GRN line is never deleted: its lot number, its quality inspection and its ledger
-- trail keep their RESTRICT links. It keeps its row with grn_qty = 0 and who/when/why it was removed, so
-- every SUM over grn_lines (PO received qty, Pending GRN, GRN values) corrects itself.
-- Rollback: deploy/windows/rollback-147.sql (refuses while any GRN line is voided).
-- ============================================================================

INSERT INTO permissions (code, module, action, label, description, sort_order) VALUES
  ('indent.adjust', 'indent', 'adjust', 'Purchase Indent — adjust',
   'Amend an approved indent (add, remove or change lines) with a reason', 0),
  ('po.adjust', 'po', 'adjust', 'Purchase Order — adjust',
   'Amend an issued purchase order (add, remove or change lines, quantities and rates) with a reason', 0),
  ('grn.adjust', 'grn', 'adjust', 'GRN — adjust',
   'Amend a posted GRN (remove a line, or correct a quantity already drawn on) with a reason; the stock is re-posted', 0)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r CROSS JOIN permissions p
 WHERE p.code = 'indent.adjust'
   AND (r.code = 'SUPER_ADMIN'
        OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions a ON a.id = rp.permission_id
                    WHERE rp.role_id = r.id AND a.code IN ('system.admin', 'indent.approve')))
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r CROSS JOIN permissions p
 WHERE p.code = 'po.adjust'
   AND (r.code = 'SUPER_ADMIN'
        OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions a ON a.id = rp.permission_id
                    WHERE rp.role_id = r.id AND a.code IN ('system.admin', 'po.edit')))
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r CROSS JOIN permissions p
 WHERE p.code = 'grn.adjust'
   AND (r.code = 'SUPER_ADMIN'
        OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions a ON a.id = rp.permission_id
                    WHERE rp.role_id = r.id AND a.code IN ('system.admin', 'grn.approve')))
ON CONFLICT DO NOTHING;

-- A user-level DENY of the right a role grants keeps working as before (effective-permissions.ts).

-- Removed (voided) GRN lines.
ALTER TABLE grn_lines ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ NULL;
ALTER TABLE grn_lines ADD COLUMN IF NOT EXISTS voided_by   BIGINT NULL REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE grn_lines ADD COLUMN IF NOT EXISTS void_reason TEXT NULL;

ALTER TABLE grn_lines DROP CONSTRAINT IF EXISTS chk_grn_qty;
ALTER TABLE grn_lines ADD CONSTRAINT chk_grn_qty CHECK (grn_qty > 0 OR voided_at IS NOT NULL);
ALTER TABLE grn_lines DROP CONSTRAINT IF EXISTS chk_grn_line_void;
ALTER TABLE grn_lines ADD CONSTRAINT chk_grn_line_void CHECK (
  voided_at IS NULL
  OR (grn_qty = 0 AND void_reason IS NOT NULL AND length(btrim(void_reason)) > 0));

CREATE INDEX IF NOT EXISTS ix_grn_lines_voided ON grn_lines (grn_id) WHERE voided_at IS NOT NULL;
