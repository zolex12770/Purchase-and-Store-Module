-- ============================================================================
-- 141 — QC decision change by an authorised administrator (owner addendum 2026-12-04, item 2).
--
-- Until now a QC Passed / Accepted with deviation decision was final: nobody could change it.
-- qc.adjust ("change a recorded QC decision") lets an authorised user change any recorded
-- decision (passed, failed, on hold, in progress) with a mandatory reason; the server re-posts
-- the line's stock through the same stock helpers (domain/stock.ts) and audits old and new.
-- Granted here to SUPER_ADMIN and to every role that holds system.admin (the administrator
-- roles); any other role gets it on the Roles screen like every other permission.
-- The inspection keeps when, by whom and why its decision was last changed, and how often;
-- the full history is the audit trail (append-only since migration 140).
-- ============================================================================

INSERT INTO permissions (code, module, action, label, description, sort_order) VALUES
  ('qc.adjust', 'qc', 'adjust', 'Quality Control — change a recorded decision',
   'Change a recorded QC decision (passed, failed, on hold) with a reason; the stock is re-posted', 0)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r CROSS JOIN permissions p
 WHERE p.code = 'qc.adjust'
   AND (r.code = 'SUPER_ADMIN'
        OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions a ON a.id = rp.permission_id
                    WHERE rp.role_id = r.id AND a.code = 'system.admin'))
ON CONFLICT DO NOTHING;

ALTER TABLE qc_inspections ADD COLUMN IF NOT EXISTS decision_changed_at TIMESTAMPTZ;
ALTER TABLE qc_inspections ADD COLUMN IF NOT EXISTS decision_changed_by BIGINT REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE qc_inspections ADD COLUMN IF NOT EXISTS decision_changed_by_name TEXT;
ALTER TABLE qc_inspections ADD COLUMN IF NOT EXISTS decision_change_reason TEXT;
ALTER TABLE qc_inspections ADD COLUMN IF NOT EXISTS decision_change_count INTEGER NOT NULL DEFAULT 0;
