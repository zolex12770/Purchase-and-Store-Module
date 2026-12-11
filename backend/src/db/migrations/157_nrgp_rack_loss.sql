-- Migration 157:
--   Purchase & Store new functional modules:
--     A. Non-Returnable Gate Pass (NRGP)
--     B. Rack Management System
--     C. Loss & Destruction Management
--
--   Strictly scoped to Purchase & Store tables. Reversible via deploy/windows/rollback-157.sql.

ALTER TABLE stock_ledger DROP CONSTRAINT IF EXISTS chk_stock_ledger_type;
ALTER TABLE stock_ledger ADD CONSTRAINT chk_stock_ledger_type CHECK (txn_type IN (
  'GRN_INWARD', 'GRN_REVERSAL', 'REQUISITION_ISSUE', 'REQUISITION_REVERSAL',
  'DIRECT_ISSUE', 'DIRECT_ISSUE_REVERSAL', 'STOCK_ADJUSTMENT', 'STOCK_ADJUSTMENT_REVERSAL',
  'INVENTORY_IN', 'INVENTORY_OUT', 'INVENTORY_ADJUST', 'INVENTORY_REVERSAL', 'SHEET_SYNC',
  'STOCK_ALIGNMENT',
  'NRGP_OUTWARD', 'NRGP_REVERSAL', 'LOSS_DESTRUCTION', 'LOSS_DESTRUCTION_REVERSAL'
));

/* ── A. Non-Returnable Gate Pass (NRGP) ─────────────────────────────────────── */
CREATE TABLE IF NOT EXISTS nrgp_headers (
  id              SERIAL PRIMARY KEY,
  nrgp_no         TEXT NOT NULL UNIQUE,
  financial_year  TEXT NOT NULL,
  nrgp_date       DATE NOT NULL,
  nrgp_time       TEXT NOT NULL DEFAULT '',
  party_name      TEXT NOT NULL,
  party_address   TEXT NOT NULL DEFAULT '',
  party_contact   TEXT NOT NULL DEFAULT '',
  department_id   INTEGER REFERENCES lookups(id),
  department_name TEXT NOT NULL DEFAULT '',
  vehicle_no      TEXT NOT NULL DEFAULT '',
  reason          TEXT NOT NULL DEFAULT '',
  remarks         TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
  deduct_stock    BOOLEAN NOT NULL DEFAULT TRUE,
  stock_deducted  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by      INTEGER REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by     INTEGER REFERENCES users(id),
  approved_at     TIMESTAMPTZ,
  approval_notes  TEXT NOT NULL DEFAULT '',
  issued_by       INTEGER REFERENCES users(id),
  issued_at       TIMESTAMPTZ,
  cancelled_by    INTEGER REFERENCES users(id),
  cancelled_at    TIMESTAMPTZ,
  cancel_reason   TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_nrgp_headers_date ON nrgp_headers(nrgp_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_nrgp_headers_status ON nrgp_headers(status);

CREATE TABLE IF NOT EXISTS nrgp_lines (
  id                 SERIAL PRIMARY KEY,
  nrgp_id            INTEGER NOT NULL REFERENCES nrgp_headers(id) ON DELETE CASCADE,
  line_no            INTEGER NOT NULL,
  item_id            INTEGER NOT NULL REFERENCES items(id),
  item_code          TEXT NOT NULL,
  item_name          TEXT NOT NULL DEFAULT '',
  item_description   TEXT NOT NULL,
  item_specification TEXT NOT NULL DEFAULT '',
  uom_id             INTEGER REFERENCES lookups(id),
  uom_code           TEXT,
  qty                NUMERIC(18,4) NOT NULL,
  remarks            TEXT NOT NULL DEFAULT '',
  rack_id            INTEGER,
  UNIQUE(nrgp_id, line_no)
);

CREATE INDEX IF NOT EXISTS idx_nrgp_lines_item ON nrgp_lines(item_id);

/* ── B. Rack Management System ──────────────────────────────────────────────── */
CREATE TABLE IF NOT EXISTS racks (
  id            SERIAL PRIMARY KEY,
  rack_code     TEXT NOT NULL UNIQUE,
  rack_name     TEXT NOT NULL,
  location      TEXT NOT NULL DEFAULT '',
  zone          TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  capacity_note TEXT NOT NULL DEFAULT '',
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_by    INTEGER REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS item_rack_allocations (
  id            SERIAL PRIMARY KEY,
  rack_id       INTEGER NOT NULL REFERENCES racks(id) ON DELETE CASCADE,
  item_id       INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  allocated_qty NUMERIC(18,4) NOT NULL DEFAULT 0,
  min_qty       NUMERIC(18,4),
  notes         TEXT NOT NULL DEFAULT '',
  is_primary    BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by    INTEGER REFERENCES users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(rack_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_item_rack_item ON item_rack_allocations(item_id);
CREATE INDEX IF NOT EXISTS idx_item_rack_rack ON item_rack_allocations(rack_id);

CREATE TABLE IF NOT EXISTS rack_movements (
  id             SERIAL PRIMARY KEY,
  rack_id        INTEGER NOT NULL REFERENCES racks(id) ON DELETE CASCADE,
  item_id        INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  delta_qty      NUMERIC(18,4) NOT NULL,
  balance_after  NUMERIC(18,4) NOT NULL,
  reference_type TEXT NOT NULL,
  reference_id   INTEGER,
  reference_no   TEXT,
  notes          TEXT NOT NULL DEFAULT '',
  created_by     INTEGER REFERENCES users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rack_movements_item ON rack_movements(item_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_rack_movements_rack ON rack_movements(rack_id, id DESC);

/* ── C. Loss & Destruction Management ───────────────────────────────────────── */
CREATE TABLE IF NOT EXISTS loss_destruction_headers (
  id                 SERIAL PRIMARY KEY,
  loss_no            TEXT NOT NULL UNIQUE,
  financial_year     TEXT NOT NULL,
  entry_date         DATE NOT NULL,
  entry_time         TEXT NOT NULL DEFAULT '',
  loss_type          TEXT NOT NULL DEFAULT 'DAMAGED',
  department_id      INTEGER REFERENCES lookups(id),
  department_name    TEXT NOT NULL DEFAULT '',
  responsible_person TEXT NOT NULL DEFAULT '',
  reason             TEXT NOT NULL DEFAULT '',
  remarks            TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'PENDING_APPROVAL',
  stock_deducted     BOOLEAN NOT NULL DEFAULT FALSE,
  created_by         INTEGER REFERENCES users(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_by        INTEGER REFERENCES users(id),
  approved_at        TIMESTAMPTZ,
  approval_notes     TEXT NOT NULL DEFAULT '',
  rejected_by        INTEGER REFERENCES users(id),
  rejected_at        TIMESTAMPTZ,
  rejection_reason   TEXT NOT NULL DEFAULT '',
  cancelled_by       INTEGER REFERENCES users(id),
  cancelled_at       TIMESTAMPTZ,
  cancel_reason      TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_loss_headers_date ON loss_destruction_headers(entry_date DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_loss_headers_status ON loss_destruction_headers(status);

CREATE TABLE IF NOT EXISTS loss_destruction_lines (
  id                 SERIAL PRIMARY KEY,
  loss_id            INTEGER NOT NULL REFERENCES loss_destruction_headers(id) ON DELETE CASCADE,
  line_no            INTEGER NOT NULL,
  item_id            INTEGER NOT NULL REFERENCES items(id),
  item_code          TEXT NOT NULL,
  item_name          TEXT NOT NULL DEFAULT '',
  item_description   TEXT NOT NULL,
  item_specification TEXT NOT NULL DEFAULT '',
  uom_id             INTEGER REFERENCES lookups(id),
  uom_code           TEXT,
  qty                NUMERIC(18,4) NOT NULL,
  estimated_value    NUMERIC(18,2) NOT NULL DEFAULT 0,
  reason             TEXT NOT NULL DEFAULT '',
  rack_id            INTEGER REFERENCES racks(id),
  UNIQUE(loss_id, line_no)
);

CREATE INDEX IF NOT EXISTS idx_loss_lines_item ON loss_destruction_lines(item_id);
