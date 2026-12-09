-- ============================================================================
-- 053_performance_indexes.sql — High-Performance Query Indexes (Phase 1B)
-- Adds targeted composite and covering indexes across master lookups, items,
-- indents, purchase orders, goods receipt notes, requisitions, and stock ledger.
-- ============================================================================

-- 1. Lookups: Fast retrieval of active categories and options
CREATE INDEX IF NOT EXISTS idx_lookups_category_sort_name
  ON lookups (category, sort_order, name)
  WHERE deleted_at IS NULL AND is_active = TRUE;

-- 2. Items: Fast search & autocomplete by code, description, indent type, and active status
CREATE INDEX IF NOT EXISTS idx_items_indent_type_active
  ON items (indent_type_id, is_active)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_items_code_lower
  ON items (lower(item_code));

CREATE INDEX IF NOT EXISTS idx_items_department_cost
  ON items (department_id, cost_centre_id)
  WHERE deleted_at IS NULL;

-- 3. Purchase Indents: Fast list retrieval and balance joins
CREATE INDEX IF NOT EXISTS idx_indents_date_status
  ON purchase_indent_headers (indent_date DESC, status);

CREATE INDEX IF NOT EXISTS idx_indent_lines_item_header
  ON purchase_indent_lines (item_id, indent_id);

CREATE INDEX IF NOT EXISTS idx_indent_lines_header_id
  ON purchase_indent_lines (indent_id);

-- 4. Purchase Orders: Fast list filtering, status aggregation, and supplier lookup
CREATE INDEX IF NOT EXISTS idx_po_headers_date_status
  ON purchase_order_headers (po_date DESC, status);

CREATE INDEX IF NOT EXISTS idx_po_headers_supplier_id
  ON purchase_order_headers (supplier_id);

CREATE INDEX IF NOT EXISTS idx_po_lines_po_header
  ON purchase_order_lines (po_id);

CREATE INDEX IF NOT EXISTS idx_po_lines_item_id
  ON purchase_order_lines (item_id);

-- 5. GRN & Quality Control: Fast lookup by PO line, item, supplier, and QC status
CREATE INDEX IF NOT EXISTS idx_grn_headers_date_status
  ON grn_headers (grn_date DESC, status, qc_status);

CREATE INDEX IF NOT EXISTS idx_grn_headers_supplier_id
  ON grn_headers (supplier_id);

CREATE INDEX IF NOT EXISTS idx_grn_lines_header_id
  ON grn_lines (grn_id);

CREATE INDEX IF NOT EXISTS idx_grn_lines_po_line_id
  ON grn_lines (po_line_id);

CREATE INDEX IF NOT EXISTS idx_grn_lines_item_id
  ON grn_lines (item_id);

-- 6. Requisitions: Fast pending queue, department, and requester lookups
CREATE INDEX IF NOT EXISTS idx_req_headers_date_status
  ON requisition_headers (requisition_date DESC, status);

CREATE INDEX IF NOT EXISTS idx_req_headers_dept_status
  ON requisition_headers (department_id, status);

CREATE INDEX IF NOT EXISTS idx_req_lines_header_id
  ON requisition_lines (requisition_id);

CREATE INDEX IF NOT EXISTS idx_req_lines_item_id
  ON requisition_lines (item_id);

-- 7. Stock Ledger & MLNs: Fast FIFO and balance lookups
CREATE INDEX IF NOT EXISTS idx_stock_ledger_item_txn_date
  ON stock_ledger (item_id, txn_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_stock_ledger_mln_lookup
  ON stock_ledger (mln_no)
  WHERE mln_no IS NOT NULL AND mln_no <> '';

CREATE INDEX IF NOT EXISTS idx_grn_line_mlns_item_issued
  ON grn_line_mlns (item_id, issued_at ASC);
