-- Migration 086: Activate all existing non-deleted Item Master items without modifying any other fields.

UPDATE items
   SET is_active = TRUE,
       updated_at = now()
 WHERE deleted_at IS NULL
   AND is_active = FALSE;
