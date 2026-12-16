-- Reversible rollback for 162_purchase_followups.sql
DROP TABLE IF EXISTS po_followup_sync_runs CASCADE;
DROP TABLE IF EXISTS po_followup_alert_acks CASCADE;
DROP TABLE IF EXISTS po_followup_logs CASCADE;
DROP TABLE IF EXISTS po_followup_target_revisions CASCADE;
DROP TABLE IF EXISTS po_followups CASCADE;
ALTER TABLE suppliers DROP COLUMN IF EXISTS default_lead_time_days;
