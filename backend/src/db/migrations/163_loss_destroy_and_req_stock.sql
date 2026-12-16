-- ============================================================================
-- 163 — Loss & Destroy Direct Scrap + Sheet Sync & Requisition Live Stock Cap
--       Additive columns + concurrency-safe requisition stock trigger updates.
--       Reversible via deploy/windows/rollback-163.sql.
-- ============================================================================

ALTER TABLE loss_destruction_headers
  ADD COLUMN IF NOT EXISTS completed_by INTEGER REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

ALTER TABLE loss_destruction_lines
  ADD COLUMN IF NOT EXISTS item_category TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS before_stock_qty NUMERIC(18,4),
  ADD COLUMN IF NOT EXISTS balance_after_qty NUMERIC(18,4),
  ADD COLUMN IF NOT EXISTS erp_txn_id TEXT,
  ADD COLUMN IF NOT EXISTS sheet_sync_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS sheet_last_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sheet_last_error TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sheet_row_number INTEGER;

CREATE INDEX IF NOT EXISTS idx_loss_lines_sync_status
  ON loss_destruction_lines(sheet_sync_status);

UPDATE loss_destruction_lines
   SET erp_txn_id = 'LOSS-TXN-' || loss_id || '-' || line_no
 WHERE erp_txn_id IS NULL;

-- Live Available Stock of one item, optionally excluding a requisition currently
-- being created/edited/approved so its own lines are not double-counted.
CREATE OR REPLACE FUNCTION requisition_available_stock_for(
  p_item_id BIGINT,
  p_exclude_req_id BIGINT DEFAULT NULL
) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(i.live_stock_qty, 0) - COALESCE((
           SELECT SUM(CASE WHEN rl.short_closed_at IS NOT NULL THEN 0
                           ELSE GREATEST(0, rl.requested_qty - COALESCE(v.issued_qty, 0)) END)
             FROM requisition_lines rl
             JOIN requisition_headers rh ON rh.id = rl.requisition_id
             JOIN v_requisition_line_balance v ON v.requisition_line_id = rl.id
            WHERE rl.item_id = p_item_id
              AND rh.status IN ('PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED')
              AND (p_exclude_req_id IS NULL OR rh.id <> p_exclude_req_id)), 0)
    FROM items i WHERE i.id = p_item_id
$$;

CREATE OR REPLACE FUNCTION requisition_available_stock(p_item_id BIGINT) RETURNS NUMERIC
LANGUAGE sql STABLE AS $$
  SELECT requisition_available_stock_for(p_item_id, NULL)
$$;

-- Requisition line write backstop:
-- 1) Preserves zero-stock block when available <= 0
-- 2) Enforces SUM(requested_qty on this requisition for item) <= available live stock
CREATE OR REPLACE FUNCTION trg_requisition_line_zero_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st TEXT;
  avail NUMERIC;
  other_lines NUMERIC;
  total_req NUMERIC;
  code TEXT;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.item_id = OLD.item_id AND NEW.requested_qty <= OLD.requested_qty THEN RETURN NEW; END IF;
  IF NOT requisition_zero_stock_rule_on() THEN RETURN NEW; END IF;

  SELECT status INTO st FROM requisition_headers WHERE id = NEW.requisition_id;
  IF st IS NULL OR st NOT IN ('DRAFT', 'PENDING_APPROVAL', 'RETURNED') THEN RETURN NEW; END IF;

  avail := requisition_available_stock_for(NEW.item_id, NEW.requisition_id);
  IF avail IS NULL THEN RETURN NEW; END IF;

  SELECT item_code INTO code FROM items WHERE id = NEW.item_id;
  IF avail <= 0 THEN
    RAISE EXCEPTION 'Requisition cannot be created because Live Available Stock is zero (item %, available %).', code, avail
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_requisition_zero_stock';
  END IF;

  SELECT COALESCE(SUM(requested_qty), 0)
    INTO other_lines
    FROM requisition_lines
   WHERE requisition_id = NEW.requisition_id
     AND item_id = NEW.item_id
     AND id IS DISTINCT FROM NEW.id;
  total_req := other_lines + COALESCE(NEW.requested_qty, 0);

  IF total_req > avail THEN
    RAISE EXCEPTION 'Requested quantity (%) exceeds available Live Stock (%) for item %.', total_req, avail, code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_requisition_stock_cap';
  END IF;

  RETURN NEW;
END;
$$;

-- Requisition submit / approval backstop: revalidates every line item total <= available live stock
CREATE OR REPLACE FUNCTION trg_requisition_submit_zero_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  bad RECORD;
  exceed RECORD;
BEGIN
  IF current_setting('zolex.history_restore', true) = 'on' THEN RETURN NEW; END IF;
  IF NEW.status NOT IN ('PENDING_APPROVAL', 'APPROVED')
     OR OLD.status IS NOT DISTINCT FROM NEW.status THEN
    RETURN NEW;
  END IF;
  IF NOT requisition_zero_stock_rule_on() THEN RETURN NEW; END IF;

  SELECT rl.item_code, requisition_available_stock_for(rl.item_id, NEW.id) AS avail
    INTO bad
    FROM requisition_lines rl
   WHERE rl.requisition_id = NEW.id
     AND requisition_available_stock_for(rl.item_id, NEW.id) <= 0
   ORDER BY rl.line_no LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Requisition cannot be created because Live Available Stock is zero (item %, available %).', bad.item_code, bad.avail
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_requisition_zero_stock';
  END IF;

  SELECT agg.item_code, agg.req_qty, agg.avail
    INTO exceed
    FROM (
      SELECT MIN(rl.line_no) AS first_line,
             rl.item_code,
             SUM(rl.requested_qty) AS req_qty,
             requisition_available_stock_for(rl.item_id, NEW.id) AS avail
        FROM requisition_lines rl
       WHERE rl.requisition_id = NEW.id
       GROUP BY rl.item_id, rl.item_code
    ) agg
   WHERE agg.avail IS NOT NULL AND agg.req_qty > agg.avail
   ORDER BY agg.first_line LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Requested quantity (%) exceeds available Live Stock (%) for item %.', exceed.req_qty, exceed.avail, exceed.item_code
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_requisition_stock_cap';
  END IF;

  RETURN NEW;
END;
$$;
