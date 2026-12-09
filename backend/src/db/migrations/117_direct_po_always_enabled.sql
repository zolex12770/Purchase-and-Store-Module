-- ============================================================================
-- 117 — Direct PO always enabled (owner directive, 3-Dec-2026)
--
-- Direct PO creation is permanently permitted without an admin toggle.
-- ============================================================================
UPDATE app_settings
   SET value = '"NOT_REQUIRED"'::jsonb,
       description = 'Direct POs without an indent are always permitted.',
       updated_at = now()
 WHERE key = 'purchasing.indent_required';
