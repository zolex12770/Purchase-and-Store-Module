-- Rollback for migration 163: Loss & Destroy direct scrap columns + requisition stock cap triggers.

DROP INDEX IF EXISTS idx_loss_lines_sync_status;

ALTER TABLE loss_destruction_lines
  DROP COLUMN IF EXISTS sheet_row_number,
  DROP COLUMN IF EXISTS sheet_last_error,
  DROP COLUMN IF EXISTS sheet_last_synced_at,
  DROP COLUMN IF EXISTS sheet_sync_status,
  DROP COLUMN IF EXISTS erp_txn_id,
  DROP COLUMN IF EXISTS balance_after_qty,
  DROP COLUMN IF EXISTS before_stock_qty,
  DROP COLUMN IF EXISTS item_category;

ALTER TABLE loss_destruction_headers
  DROP COLUMN IF EXISTS completed_at,
  DROP COLUMN IF EXISTS completed_by;

-- Restore migration 074 definitions
CREATE OR REPLACE FUNCTION requisition_available_stock(p_item_id BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(i.live_stock_qty, 0) - COALESCE((
           SELECT SUM(CASE WHEN rl.short_closed_at IS NOT NULL THEN 0
                           ELSE GREATEST(0, rl.requested_qty - COALESCE(v.issued_qty, 0)) END)
             FROM requisition_lines rl
             JOIN requisition_headers rh ON rh.id = rl.requisition_id
             JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
            WHERE rl.item_id = p_item_id AND rh.status IN ('APPROVED', 'PARTIALLY_ISSUED')), 0)
    FROM items i WHERE i.id = p_item_id
$$;

DROP FUNCTION IF EXISTS requisition_available_stock_for(BIGINT, BIGINT);

CREATE OR REPLACE FUNCTION trg_requisition_line_zero_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st TEXT; avail NUMERIC; code TEXT;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.item_id = OLD.item_id AND NEW.requested_qty <= OLD.requested_qty THEN RETURN NEW; END IF;
  IF NOT requisition_zero_stock_rule_on() THEN RETURN NEW; END IF;
  SELECT status INTO st FROM requisition_headers WHERE id = NEW.requisition_id;
  IF st IS NULL OR st NOT IN ('DRAFT', 'PENDING_APPROVAL', 'RETURNED') THEN RETURN NEW; END IF;
  avail := requisition_available_stock(NEW.item_id);
  IF avail IS NOT NULL AND avail <= 0 THEN
    SELECT item_code INTO code FROM items WHERE id = NEW.item_id;
    RAISE EXCEPTION 'Requisition cannot be created because Live Available Stock is zero (item %, available %).', code, avail
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_requisition_zero_stock';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION trg_requisition_submit_zero_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bad RECORD;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.status IS DISTINCT FROM 'PENDING_APPROVAL' OR OLD.status IS NOT DISTINCT FROM 'PENDING_APPROVAL' THEN RETURN NEW; END IF;
  IF NOT requisition_zero_stock_rule_on() THEN RETURN NEW; END IF;
  SELECT rl.item_code, requisition_available_stock(rl.item_id) AS avail INTO bad
    FROM requisition_lines rl
   WHERE rl.requisition_id = NEW.id AND requisition_available_stock(rl.item_id) <= 0
   ORDER BY rl.line_no LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Requisition cannot be created because Live Available Stock is zero (item %, available %).', bad.item_code, bad.avail
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_requisition_zero_stock';
  END IF;
  RETURN NEW;
END;
$$;

DELETE FROM schema_migrations WHERE version = 163;
