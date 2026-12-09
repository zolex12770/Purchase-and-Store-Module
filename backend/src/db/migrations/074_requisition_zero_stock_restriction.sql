-- ============================================================================
-- 074 — Zero Live Stock Requisition restriction (owner, 2026-12-01)
--
-- Setting requisition.restrict_zero_stock (default ON): a requisition cannot be created, saved or
-- submitted with an item whose Live Available Stock (live stock less the balance still to issue on
-- APPROVED / PARTIALLY_ISSUED requisition lines that are not short-closed) is zero or less.
--
-- The API checks it first and names every affected line (domain/requisition-stock.ts). These
-- triggers are the backstop for every other path — the business-sheet import, scripts, any future
-- screen — so the rule cannot be bypassed. A database restore (zolex.history_restore) is never
-- blocked, and existing requisitions are not touched: only a NEW line, a line whose item changes or
-- whose quantity is raised, on a requisition that is still DRAFT / PENDING_APPROVAL / RETURNED, and
-- a submit (status becoming PENDING_APPROVAL), are checked.
-- ============================================================================

INSERT INTO app_settings (key, value, description)
VALUES ('requisition.restrict_zero_stock', 'true'::jsonb,
        'Restrict Requisition When Live Stock = 0. ON: a requisition cannot be created or submitted for an item whose Live Available Stock is zero or less. OFF: allowed, subject to the normal approval workflow. Changed only by an administrator, with a reason (audited).')
ON CONFLICT (key) DO NOTHING;

-- Live Available Stock of one item (same rule as the Inventory register's Available column).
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

CREATE OR REPLACE FUNCTION requisition_zero_stock_rule_on() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT value::text <> 'false' FROM app_settings WHERE key = 'requisition.restrict_zero_stock'), TRUE)
$$;

-- A new line, a changed item, or a raised quantity on a requisition that is still being raised.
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

DROP TRIGGER IF EXISTS trg_requisition_line_zero_stock ON requisition_lines;
CREATE TRIGGER trg_requisition_line_zero_stock
  BEFORE INSERT OR UPDATE OF item_id, requested_qty ON requisition_lines
  FOR EACH ROW EXECUTE FUNCTION trg_requisition_line_zero_stock();

-- A submit (status becoming PENDING_APPROVAL): every line is checked again.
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

DROP TRIGGER IF EXISTS trg_requisition_submit_zero_stock ON requisition_headers;
CREATE TRIGGER trg_requisition_submit_zero_stock
  BEFORE UPDATE OF status ON requisition_headers
  FOR EACH ROW EXECUTE FUNCTION trg_requisition_submit_zero_stock();
