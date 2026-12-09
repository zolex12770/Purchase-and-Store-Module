-- Migration 100: the GRN Type of the new Tools & Dies (TD) numbering series (owner directive
-- 2-Dec-2026, "Final Critical Fixes": Indent ZI/TD/NNNN -> PO Z/TD/NNNNN -> GRN ZG/TD/NNNN).
--
-- A PO-based GRN takes the GRN_TYPE entry of its purchase orders' series automatically
-- (domain/numbering.ts findLookupIdByToken); the business sheet's GRN Type column lists no
-- Tools & Dies type, so one is added here. It is marked seed 'migration-100': the sheet sync's
-- reconcileDocumentTypes switches off only seed 'demo' / 'google-sync' values that the sheet
-- does not list, so this value stays active. Idempotent; nothing existing is changed.

INSERT INTO lookups (category, code, name, description, sort_order, is_active, is_system, extra)
SELECT 'GRN_TYPE', 'TOOLS_DIES_GOODS_RECEIPT_NOTE', 'TOOLS & DIES GOODS RECEIPT NOTE',
       'GRN Type of the Tools & Dies (TD) series (ZG/TD/)', 0, TRUE, FALSE,
       '{"seed": "migration-100"}'::jsonb
 WHERE NOT EXISTS (
   SELECT 1 FROM lookups
    WHERE category = 'GRN_TYPE' AND deleted_at IS NULL
      AND (upper(code) = 'TOOLS_DIES_GOODS_RECEIPT_NOTE' OR lower(name) = lower('TOOLS & DIES GOODS RECEIPT NOTE'))
 );
