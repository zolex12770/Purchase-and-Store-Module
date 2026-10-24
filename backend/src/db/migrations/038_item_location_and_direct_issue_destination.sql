-- ============================================================================
-- 038 — Direct Issue Destination Location
--
-- Adds optional destination_location to direct_issue_headers.
-- ============================================================================

ALTER TABLE direct_issue_headers
  ADD COLUMN IF NOT EXISTS destination_location TEXT NOT NULL DEFAULT '';
