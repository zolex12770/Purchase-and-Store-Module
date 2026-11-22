-- Migration 046: Grant sync.admin, backup.create, backup.view to PURCHASE_HEAD role
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'PURCHASE_HEAD'
  AND p.code IN ('sync.admin', 'backup.create', 'backup.view')
ON CONFLICT DO NOTHING;
