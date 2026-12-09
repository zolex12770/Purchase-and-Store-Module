-- ============================================================================
-- 075 — Requisition approvals record who decided, as they were (owner, 2026-12-01)
--
-- Any HOD may now approve / reject / return a requisition someone else raised (whatever its
-- department), so each decision keeps the approver's name and employee ID as they were at that moment,
-- and on what basis they could decide (HOD_ROLE, DEPARTMENT_HOD, SUPER_ADMIN, USER_GRANT). Existing
-- rows are kept; their name and ID are filled from the user record (actor_basis stays NULL: it was
-- not recorded then). The HOD role itself is defined in auth/permissions.ts (seeded on a new
-- database; production's existing HOD role is left as it is).
-- ============================================================================

ALTER TABLE requisition_approvals ADD COLUMN IF NOT EXISTS actor_name TEXT;
ALTER TABLE requisition_approvals ADD COLUMN IF NOT EXISTS actor_employee_id TEXT;
ALTER TABLE requisition_approvals ADD COLUMN IF NOT EXISTS actor_basis TEXT;

UPDATE requisition_approvals a
   SET actor_name = u.employee_name, actor_employee_id = u.employee_id
  FROM users u
 WHERE u.id = a.actor_user_id AND a.actor_name IS NULL;
