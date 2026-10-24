-- 041_gstin_lookup_records.sql: GSTIN Lookup & Taxpayer Database
-- Stores authoritative taxpayer registration details, jurisdictions, addresses, and verification history.

CREATE TABLE IF NOT EXISTS gstin_lookup_records (
  id                          BIGSERIAL PRIMARY KEY,
  gstin                       VARCHAR(15) NOT NULL,
  legal_name                  TEXT NOT NULL,
  trade_name                  TEXT,
  registration_date           DATE,
  constitution_of_business    TEXT,
  status                      VARCHAR(50) NOT NULL DEFAULT 'ACTIVE',
  taxpayer_type               VARCHAR(50) DEFAULT 'Regular',
  cancellation_date           DATE,
  aadhaar_authenticated       VARCHAR(20) DEFAULT 'NOT_AVAILABLE',
  ekyc_verified               VARCHAR(20) DEFAULT 'NOT_AVAILABLE',
  nature_of_business          JSONB DEFAULT '[]'::jsonb,
  goods_and_services          JSONB DEFAULT '[]'::jsonb,
  additional_trade_names      JSONB DEFAULT '[]'::jsonb,
  state_jurisdiction          JSONB DEFAULT '{}'::jsonb,
  central_jurisdiction        JSONB DEFAULT '{}'::jsonb,
  principal_address           JSONB DEFAULT '{}'::jsonb,
  additional_addresses        JSONB DEFAULT '[]'::jsonb,
  loa_lop_from                DATE,
  loa_lop_to                  DATE,
  source_provider             VARCHAR(50) NOT NULL DEFAULT 'OFFICIAL_PORTAL',
  lookup_timestamp            TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw_response                JSONB,
  created_by                  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  updated_by                  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_gstin_lookup_records_gstin UNIQUE (gstin)
);

CREATE INDEX IF NOT EXISTS idx_gstin_lookup_gstin ON gstin_lookup_records (gstin);
CREATE INDEX IF NOT EXISTS idx_gstin_lookup_legal_name ON gstin_lookup_records (legal_name);
CREATE INDEX IF NOT EXISTS idx_gstin_lookup_status ON gstin_lookup_records (status);
