-- ============================================================================
-- 050 — Indent workflow: Expected Date, Indent Type -> item index, approval authority
--       (Release 2, package WP-IND; owner brief batch2 of 2026-11-24)
--
-- Schema and grants only. No business record is rewritten:
--
--   1. purchase_indent_headers.expected_date_required: TRUE on every indent raised in the ERP
--      from this release on (POST /indents writes it). Every existing row (sheet imports, the
--      ERP indents raised before) keeps FALSE, so history keeps the Expected Date it has, or
--      none; nothing is back-filled or invented. The CHECK makes the database itself refuse a
--      flagged indent without an Expected Date on or after its indent date. A flag instead of a
--      cut-over timestamp: a CHECK cannot read now(), and status changes of old rows (close,
--      unapprove) must keep passing.
--   2. An index on items.indent_type_id: the item picker filters by it (GET /items/picker).
--   3. indent_approvals gains a snapshot of who decided and under which authority (employee
--      id, name, roles, department, the indent's department, authority). Rows written before
--      this release stay NULL / '{}': nothing is inferred for the 1,807 historical rows.
--   4. The HOD role may view, approve, reject and print indents. Their authority is still
--      limited by the server to the departments they are mapped HOD of
--      (domain/indent-approval.ts). Additive, granted once: a right an administrator later
--      removes on the Roles screen stays removed. Where there is no HOD role (a new database)
--      nothing is inserted.
--   5. Two settings: indent.purchase_department_id (null = not configured) and
--      indent.item_type_rule (MAPPED_ONLY_WARN, the owner default). db/seed.ts adds them too, so a
--      restore of a backup taken before this migration gets them back at the next start.
-- ============================================================================

-- 1. Expected Date ------------------------------------------------------------
ALTER TABLE purchase_indent_headers
  ADD COLUMN expected_date_required BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE purchase_indent_headers ADD CONSTRAINT chk_indent_expected_date CHECK (
  NOT expected_date_required
  OR (required_by_date IS NOT NULL AND required_by_date >= indent_date));

CREATE INDEX ix_indent_required_by ON purchase_indent_headers (required_by_date)
  WHERE required_by_date IS NOT NULL;

-- 2. Item <-> Indent Type -----------------------------------------------------
CREATE INDEX ix_items_indent_type ON items (indent_type_id) WHERE deleted_at IS NULL;

-- 3. Approval snapshot --------------------------------------------------------
ALTER TABLE indent_approvals
  ADD COLUMN actor_employee_id     TEXT NULL,
  ADD COLUMN actor_name            TEXT NULL,
  ADD COLUMN actor_roles           TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN actor_department_id   BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL,
  ADD COLUMN actor_department_name TEXT NULL,
  ADD COLUMN indent_department_id  BIGINT NULL REFERENCES lookups (id) ON DELETE SET NULL,
  ADD COLUMN indent_department_name TEXT NULL,
  ADD COLUMN authority             TEXT NULL;

ALTER TABLE indent_approvals ADD CONSTRAINT chk_indent_approval_authority CHECK (
  authority IS NULL OR authority IN ('DEPARTMENT_HOD', 'PURCHASE_HOD', 'SUPER_ADMIN'));

-- 4. HOD role: indent rights (authority checked per indent by the server) ----
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r
  JOIN permissions p ON p.code IN ('indent.view', 'indent.approve', 'indent.reject', 'indent.print')
 WHERE r.code = 'HOD'
ON CONFLICT DO NOTHING;

-- 5. Settings -----------------------------------------------------------------
INSERT INTO app_settings (key, value, description)
VALUES ('indent.purchase_department_id', 'null'::jsonb,
        'The department whose mapped HOD (and secondary HOD) counts as a Purchase HOD for indent approval, besides every Purchase Head. Empty = only Purchase Heads.')
ON CONFLICT (key) DO NOTHING;

INSERT INTO app_settings (key, value, description)
VALUES ('indent.item_type_rule', '"MAPPED_ONLY_WARN"'::jsonb,
        'Indent Type -> item rule. MAPPED_ONLY_WARN: an item classified under another Indent Type is refused; an unclassified item is allowed with a warning. STRICT: only items classified under the indent''s type.')
ON CONFLICT (key) DO NOTHING;
