-- 040_mln_issue_allocations.sql: MLN-Wise Stock Issue in Requisition Issue and Direct Issue
-- Stores the exact MLN allocation breakdown on each issue line for complete traceability.

ALTER TABLE requisition_issue_lines ADD COLUMN IF NOT EXISTS mln_allocations JSONB;
ALTER TABLE direct_issue_lines ADD COLUMN IF NOT EXISTS mln_allocations JSONB;
