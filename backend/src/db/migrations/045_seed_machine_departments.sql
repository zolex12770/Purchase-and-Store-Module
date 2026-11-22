-- Migration 045: Ensure Terminal and Deburring departments exist in lookups table
INSERT INTO lookups (category, code, name, extra, is_active, is_system)
VALUES 
  ('DEPARTMENT', 'TERMINAL', 'Terminal', '{"seed":"system"}'::jsonb, TRUE, FALSE),
  ('DEPARTMENT', 'DEBURRING', 'Deburring', '{"seed":"system"}'::jsonb, TRUE, FALSE)
ON CONFLICT (category, upper(code)) WHERE deleted_at IS NULL
DO NOTHING;
