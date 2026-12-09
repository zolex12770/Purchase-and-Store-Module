-- ============================================================================
-- 070 — GRN Requested By and Inventory Date-wise Filter Indexes
--
-- 1. Adds requester_user_id and requester_name to grn_headers:
--    Allows GRN to hold a dedicated 'Requested By' user alongside the existing
--    'Received By' (received_by_user_id) employee.
-- 2. Indexes for fast date-wise range queries across inventory categories and transactions.
-- ============================================================================

-- 1. GRN Requested By columns
ALTER TABLE grn_headers
  ADD COLUMN IF NOT EXISTS requester_user_id BIGINT NULL REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS requester_name    TEXT NULL;

CREATE INDEX IF NOT EXISTS ix_grn_requester_user
  ON grn_headers (requester_user_id) WHERE requester_user_id IS NOT NULL;

-- Safe historical backfill from linked Purchase Order when available
UPDATE grn_headers g
   SET requester_user_id = ph.requester_user_id,
       requester_name = ph.requester_name
  FROM purchase_order_headers ph
 WHERE ph.id = g.po_id
   AND g.requester_user_id IS NULL
   AND ph.requester_user_id IS NOT NULL;

-- 2. Performance indexes for date-range queries on inventory transactions & stock
CREATE INDEX IF NOT EXISTS ix_inv_txns_cat_date
  ON inventory_transactions (category, txn_date DESC);

CREATE INDEX IF NOT EXISTS ix_inv_items_cat_updated
  ON inventory_items (category, updated_at DESC);
