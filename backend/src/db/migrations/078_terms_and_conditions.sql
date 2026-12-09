-- ============================================================================
-- 078 — Supplier Terms & Conditions (owner priority 6, directive 2026-12-01)
--
-- A purchase order carried one free-text payment_terms. The company prints its
-- Terms & Conditions from a master list (the owner's 97 terms in 11 types), so:
--
--   terms_types          the groups a PO prints, in the owner's print order
--   terms_conditions     the master (Supporting Masters > Terms & Conditions)
--   supplier_terms       terms assigned to one supplier; on a new PO they win
--                        over the defaults, type by type
--   purchase_order_terms           each PO's own copy of its terms (a master
--   purchase_order_terms_revisions edit never changes it). Issuing freezes the
--                        copy as revision 0; an amendment adds revision n with
--                        its reason. The trigger below refuses any change to a
--                        frozen copy (a backup restore is never blocked).
--
-- purchase_order_headers.terms_revision is the PO's latest terms revision. It
-- is NULL on every existing order (no copy was ever taken: issued before this
-- migration, they print their payment_terms text). The server sets it (0, then
-- n per amendment) when it keeps an order's copy, so an order written any other
-- way, or restored from a backup taken before this migration, stays NULL too.
-- payment_terms stays: the server keeps it equal to the order's Payment Terms
-- rows, so lists, exports and the Google replica keep their column.
--
-- Additive and idempotent. No existing order is changed.
-- ============================================================================

-- ── 1. Tables ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS terms_types (
  id             BIGSERIAL PRIMARY KEY,
  code           TEXT        NOT NULL,
  name           TEXT        NOT NULL,                -- the label printed on the PO
  sort_order     INTEGER     NOT NULL DEFAULT 0,      -- print order
  allow_multiple BOOLEAN     NOT NULL DEFAULT TRUE,   -- FALSE: one term of this type per PO / supplier
  is_required    BOOLEAN     NOT NULL DEFAULT FALSE,  -- TRUE: a PO is not issued without one
  is_active      BOOLEAN     NOT NULL DEFAULT TRUE,
  is_system      BOOLEAN     NOT NULL DEFAULT FALSE,  -- the seeded types keep their code
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     BIGINT REFERENCES users (id) ON DELETE SET NULL,
  updated_by     BIGINT REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT chk_terms_type_code CHECK (code ~ '^[A-Z0-9_]{2,40}$'),
  CONSTRAINT chk_terms_type_name CHECK (length(btrim(name)) BETWEEN 1 AND 120)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_terms_types_code ON terms_types (upper(code));
CREATE UNIQUE INDEX IF NOT EXISTS uq_terms_types_name ON terms_types (lower(btrim(name)));

CREATE TABLE IF NOT EXISTS terms_conditions (
  id            BIGSERIAL PRIMARY KEY,
  code          TEXT        NOT NULL,                  -- as the owner wrote it ('DT!', 'P&F1', 'PT-51')
  terms_type_id BIGINT      NOT NULL REFERENCES terms_types (id) ON DELETE RESTRICT,
  description   TEXT        NOT NULL,                  -- the term text
  is_default    BOOLEAN     NOT NULL DEFAULT FALSE,    -- on every new PO unless its supplier has its own of the type
  sort_order    INTEGER     NOT NULL DEFAULT 0,        -- order within its type
  is_active     BOOLEAN     NOT NULL DEFAULT TRUE,     -- terms are deactivated, never deleted
  is_incomplete BOOLEAN     NOT NULL DEFAULT FALSE,    -- text cut off in the source list: a warning, not a block
  needs_review  BOOLEAN     NOT NULL DEFAULT FALSE,
  review_note   TEXT        NOT NULL DEFAULT '',
  version       INTEGER     NOT NULL DEFAULT 1,        -- +1 on every change of its text or type
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    BIGINT REFERENCES users (id) ON DELETE SET NULL,
  updated_by    BIGINT REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT chk_terms_code CHECK (code ~ '^\S{1,30}$'),
  CONSTRAINT chk_terms_description CHECK (length(btrim(description)) BETWEEN 1 AND 2000),
  CONSTRAINT chk_terms_default_active CHECK (is_active OR NOT is_default)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_terms_conditions_code ON terms_conditions (upper(code));
CREATE INDEX IF NOT EXISTS idx_terms_conditions_type ON terms_conditions (terms_type_id, sort_order);

CREATE TABLE IF NOT EXISTS supplier_terms (
  id          BIGSERIAL PRIMARY KEY,
  supplier_id BIGINT      NOT NULL REFERENCES suppliers (id) ON DELETE CASCADE,
  term_id     BIGINT      NOT NULL REFERENCES terms_conditions (id) ON DELETE RESTRICT,
  sort_order  INTEGER     NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  BIGINT REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT uq_supplier_terms UNIQUE (supplier_id, term_id)
);
CREATE INDEX IF NOT EXISTS idx_supplier_terms_term ON supplier_terms (term_id);

-- The type, code and text are copied, so a later master edit or type rename never changes a PO.
-- Who wrote a row is an id and a name WITHOUT a foreign key: removing a user must never update a
-- frozen row.
CREATE TABLE IF NOT EXISTS purchase_order_terms (
  id              BIGSERIAL PRIMARY KEY,
  po_id           BIGINT      NOT NULL REFERENCES purchase_order_headers (id) ON DELETE CASCADE,
  revision        INTEGER     NOT NULL DEFAULT 0,
  line_order      INTEGER     NOT NULL,
  terms_type_id   BIGINT      NOT NULL REFERENCES terms_types (id) ON DELETE RESTRICT,
  type_code       TEXT        NOT NULL,
  type_name       TEXT        NOT NULL,
  type_sort_order INTEGER     NOT NULL,
  term_id         BIGINT      REFERENCES terms_conditions (id) ON DELETE RESTRICT,  -- NULL: text typed on the PO
  term_code       TEXT        NOT NULL DEFAULT '',
  term_version    INTEGER,
  term_text       TEXT        NOT NULL,
  source          TEXT        NOT NULL,
  is_incomplete   BOOLEAN     NOT NULL DEFAULT FALSE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_id   BIGINT,
  created_by_name TEXT,
  CONSTRAINT uq_po_terms_line UNIQUE (po_id, revision, line_order),
  CONSTRAINT chk_po_terms_revision CHECK (revision >= 0),
  CONSTRAINT chk_po_terms_text CHECK (length(btrim(term_text)) BETWEEN 1 AND 2000),
  -- SUPPLIER / DEFAULT: filled in from the supplier's terms or the defaults; MANUAL_PICK: a master
  -- term chosen on the PO; MANUAL_TEXT: text typed or edited on the PO; LEGACY: the payment_terms
  -- text of an order issued before this migration, recorded when it is first amended.
  CONSTRAINT chk_po_terms_source CHECK (source IN ('SUPPLIER', 'DEFAULT', 'MANUAL_PICK', 'MANUAL_TEXT', 'LEGACY'))
);
CREATE INDEX IF NOT EXISTS idx_po_terms_term ON purchase_order_terms (term_id) WHERE term_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS purchase_order_terms_revisions (
  po_id           BIGINT      NOT NULL REFERENCES purchase_order_headers (id) ON DELETE CASCADE,
  revision        INTEGER     NOT NULL,
  kind            TEXT        NOT NULL,
  reason          TEXT        NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by_id   BIGINT,
  created_by_name TEXT,
  PRIMARY KEY (po_id, revision),
  CONSTRAINT chk_po_terms_revision_kind CHECK (kind IN ('ISSUED', 'AMENDMENT', 'LEGACY')),
  CONSTRAINT chk_po_terms_amendment_reason CHECK (kind <> 'AMENDMENT' OR length(btrim(reason)) > 0)
);

-- NULL on the existing orders, and no default (see the header): the server writes it with the copy.
ALTER TABLE purchase_order_headers ADD COLUMN IF NOT EXISTS terms_revision INTEGER;

-- ── 2. A frozen copy is never changed ───────────────────────────────────────
-- UPDATE is always refused. DELETE only of a draft's working copy (revision 0 of a DRAFT order),
-- or together with its purchase order (the cascade finds the header already gone), so deleting a
-- draft, the transaction reset and the data-management tools keep working. A backup restore
-- (zolex.history_restore, migration 069) is never blocked.

CREATE OR REPLACE FUNCTION po_terms_guard() RETURNS trigger
LANGUAGE plpgsql AS $fn$
DECLARE
  st TEXT;
BEGIN
  IF zolex_history_maintenance() THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'The terms of a purchase order are a kept copy and are never changed in place.'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_po_terms_frozen';
  END IF;
  SELECT status INTO st FROM purchase_order_headers WHERE id = OLD.po_id;
  IF FOUND AND (st <> 'DRAFT' OR OLD.revision > 0) THEN
    RAISE EXCEPTION 'The terms of an issued purchase order cannot be removed (purchase order %, revision %).', OLD.po_id, OLD.revision
      USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_po_terms_frozen';
  END IF;
  RETURN OLD;
END $fn$;

DROP TRIGGER IF EXISTS trg_po_terms_guard ON purchase_order_terms;
CREATE TRIGGER trg_po_terms_guard
  BEFORE UPDATE OR DELETE ON purchase_order_terms
  FOR EACH ROW EXECUTE FUNCTION po_terms_guard();

DROP TRIGGER IF EXISTS trg_po_terms_revisions_guard ON purchase_order_terms_revisions;
CREATE TRIGGER trg_po_terms_revisions_guard
  BEFORE UPDATE OR DELETE ON purchase_order_terms_revisions
  FOR EACH ROW EXECUTE FUNCTION po_terms_guard();

-- ── 3. The types, in the owner's print order ────────────────────────────────

INSERT INTO terms_types (code, name, sort_order, is_system) VALUES
  ('DELIVERY',           'Delivery Terms',                                     10, TRUE),
  ('FREIGHT',            'Freight Charges',                                    20, TRUE),
  ('PACKING_FORWARDING', 'P&F Charges',                                        30, TRUE),
  ('INSURANCE',          'Insurance Scope',                                    40, TRUE),
  ('PAYMENT',            'Payment Terms',                                      50, TRUE),
  ('INSPECTION',         'Inspection',                                         60, TRUE),
  ('WARRANTY',           'Warranty',                                           70, TRUE),
  ('DOCUMENTS_DOMESTIC', 'Documents Required Along With Material (Domestic)',  80, TRUE),
  ('SPECIAL',            'Special Conditions',                                 90, TRUE),
  ('GENERAL',            'General Terms',                                     100, TRUE),
  ('ORDER_ACK',          'Order Acknowledgement',                             110, TRUE)
ON CONFLICT DO NOTHING;

-- ── 4. The owner's 97 terms (terms-master.tsv, 2026-12-01) ──────────────────
-- Code, text and type exactly as given (spelling not corrected); sort_order is the list's order.
-- is_incomplete: the 20 texts cut off in the source export (18 marked TRUNCATED, PT12 and PT16
-- possibly). Flagged for review: PT55 (stays under Delivery Terms as given) and the code "DT!"
-- (kept verbatim). Defaults: Invoice, HSN, GT1, ODA. Each term gets its "created" audit row, so its
-- change history starts here.

WITH seeded AS (
  INSERT INTO terms_conditions (code, terms_type_id, description, is_default, sort_order, is_incomplete, needs_review, review_note)
  SELECT v.code, t.id, v.description, v.is_default, v.sort_order, v.is_incomplete, v.needs_review, v.review_note
    FROM (VALUES
      ('DT1', 'Delivery Terms', 'Within One Week.', FALSE, 10, FALSE, FALSE, ''),
      ('INS', 'Inspection', 'Inspection Report Required Along With The Material.', FALSE, 20, FALSE, FALSE, ''),
      ('PT', 'Payment Terms', '30 Days After Receiving Material At Our Premises.', FALSE, 30, FALSE, FALSE, ''),
      ('PT2', 'Payment Terms', '45 Days After Receiving Material At Our Premises.', FALSE, 40, FALSE, FALSE, ''),
      ('PT3', 'Payment Terms', '60 Days After Receiving Material At Our Premises.', FALSE, 50, FALSE, FALSE, ''),
      ('PT4', 'Payment Terms', '15 Days PDC After Receiving Material At Our Premises.', FALSE, 60, FALSE, FALSE, ''),
      ('FRT', 'Freight Charges', 'We Will Collect The Material From Our End.', FALSE, 70, FALSE, FALSE, ''),
      ('FRT2', 'Freight Charges', 'Through Any Reputed Transporter On Paid Basis.', FALSE, 80, FALSE, FALSE, ''),
      ('FRT3', 'Freight Charges', 'Through Any Reputed Transporter On To-Pay Basis.', FALSE, 90, FALSE, FALSE, ''),
      ('Invoice', 'Documents Required Along With Material (Domestic)', 'Please Send Invoice Along With The Material.', TRUE, 100, FALSE, FALSE, ''),
      ('DT!', 'Delivery Terms', 'Material Required On Urgent Basis.', FALSE, 110, FALSE, TRUE, 'Code is literally "DT!" in the source list.'),
      ('FRT4', 'Freight Charges', 'Free Delivery At Our Premises.', FALSE, 120, FALSE, FALSE, ''),
      ('HSN', 'Special Conditions', 'Please Always Mention HSN Code In The Invoice. Otherwise Material Will Not Be Accepted.', TRUE, 130, FALSE, FALSE, ''),
      ('ODA', 'Order Acknowledgement', 'Kindly Acknowledge The Receipt Of PO & Arrange To Deliver The Materials At The Earliest.', TRUE, 140, FALSE, FALSE, ''),
      ('PT5', 'Payment Terms', '100 % Against Perfoma Invoice.', FALSE, 150, FALSE, FALSE, ''),
      ('GT1', 'General Terms', 'Taxes As Per GST.', TRUE, 160, FALSE, FALSE, ''),
      ('PT6', 'Payment Terms', '25% Advance & 75% Against Perfoma Invoice.', FALSE, 170, FALSE, FALSE, ''),
      ('DT2', 'Delivery Terms', 'Within 3 To 4 Weeks After Confirm Purchase Order Along With Advance Payment.', FALSE, 180, FALSE, FALSE, ''),
      ('WR1', 'Warranty', '12 Months From Date Of Commisioning Defective Design Material & Workmanship.', FALSE, 190, FALSE, FALSE, ''),
      ('PT7', 'Payment Terms', '50 % Advance & 50 % After Instalation.', FALSE, 200, FALSE, FALSE, ''),
      ('PT8', 'Payment Terms', '30 % - Advance along with order, 30 % - After half the time of delivery, 30 % + Taxes - Against delivery.', FALSE, 210, FALSE, FALSE, ''),
      ('PT9', 'Payment Terms', '50 % advance along with the PO and balance 50 % against proforma invoice before dispatch.', FALSE, 220, FALSE, FALSE, ''),
      ('WT2', 'Warranty', '12 months from the date of supply.', FALSE, 230, FALSE, FALSE, ''),
      ('PT10', 'Payment Terms', '50% Advance & 50% Against Delivery.', FALSE, 240, FALSE, FALSE, ''),
      ('PT11', 'Payment Terms', '30 Days PDC Along With The Material.', FALSE, 250, FALSE, FALSE, ''),
      ('PT12', 'Payment Terms', '60% Advance upon signing the agreement, 30% Payment upon trial at the customer site, 10% Final Payment', FALSE, 260, TRUE, FALSE, 'Text may be cut off in the source list; check it against the original.'),
      ('DT4', 'Delivery Terms', 'After 8-10 Weeks Of Confirmed Purchase Order Along With Advance Payment.', FALSE, 270, FALSE, FALSE, ''),
      ('DT5', 'Delivery Terms', 'Material Required After 3 To 4 Weeks After Confirmed PO.', FALSE, 280, FALSE, FALSE, ''),
      ('PT13', 'Payment Terms', '50 % Advance & 50 % After 30 Days Of Receipt Of Material At Our Premises.', FALSE, 290, FALSE, FALSE, ''),
      ('GT2', 'General Terms', 'Above Rates Are Inclusive Of GST.', FALSE, 300, FALSE, FALSE, ''),
      ('P&F1', 'P&F Charges', 'Above Rates Are Inclusive Of Packing Charges.', FALSE, 310, FALSE, FALSE, ''),
      ('PT14', 'Payment Terms', '50 % Advance Along With PO, & 50 % After Successfull Trial Of Machine At Your Premises.', FALSE, 320, FALSE, FALSE, ''),
      ('PT15', 'Payment Terms', '20 % Advance Along With PO & 80 % After Successfull Trial At Your Premises.', FALSE, 330, FALSE, FALSE, ''),
      ('WR2', 'Warranty', 'Any Repair & Replacement During This Period Shall Be Free Of Cost.', FALSE, 340, FALSE, FALSE, ''),
      ('DT6', 'Delivery Terms', 'Within 6-8 Weeks After Confirm Purchase Order Along With Advance Payment.', FALSE, 350, FALSE, FALSE, ''),
      ('PT16', 'Payment Terms', '20 % Advance Along With PO, 20 % After One Month & 60 % After Successfull Trial Of machine at your works', FALSE, 360, TRUE, FALSE, 'Text may be cut off in the source list; check it against the original.'),
      ('INS1', 'Insurance Scope', 'Transit Insurance Will Be Beared By Zeeta Electrical Engineering Pvt Ltd.', FALSE, 370, FALSE, FALSE, ''),
      ('PT17', 'Payment Terms', 'PAYMENT SHALL BE DONE ON QUATERLY BASIS FOR FULL AMOUNT.', FALSE, 380, FALSE, FALSE, ''),
      ('PT18', 'Payment Terms', '50% ADVANCE ALONG WITH PURCHASE ORDER & 50% AFTER MATERIAL RECEIVED AT OUR PREMISES.', FALSE, 390, FALSE, FALSE, ''),
      ('PT19', 'Payment Terms', '50% of the total amount of certification as an advance application fee Balance after the release of the Scanne', FALSE, 400, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('DT7', 'Delivery Terms', 'Delivery Within 10-12 Days After Confirmed PO.', FALSE, 410, FALSE, FALSE, ''),
      ('PT20', 'Payment Terms', '10% advance with the purchase order and balance prior to shipment on readiness of the machine.', FALSE, 420, FALSE, FALSE, ''),
      ('WT3', 'Warranty', 'The machine is guaranteed for 12 months from the date of installation any repairs, replacement shall be free o', FALSE, 430, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('Report', 'Documents Required Along With Material (Domestic)', 'The accuracy test report of the machine shall be sent to us prior to shipment in order', FALSE, 440, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('DT', 'Delivery Terms', 'Within 3 to 4 days after confirm Purchase Order', FALSE, 450, FALSE, FALSE, ''),
      ('PT21', 'Payment Terms', '50%ADVANCE AND 25% AFTER ONE MONTH AND 25%AGAINS DELIVERY', FALSE, 460, FALSE, FALSE, ''),
      ('PT22', 'Payment Terms', '20% Advance & Balance 80% Against Perfoma Invoice Prior To Dispatch.', FALSE, 470, FALSE, FALSE, ''),
      ('PT23', 'Payment Terms', '40 % Advance, 60 % After Successfull Trail & Inspection At Our Premises.', FALSE, 480, FALSE, FALSE, ''),
      ('PT24', 'Payment Terms', '25% Advance Along With Purchase Order & 75% After Succesfull Trial At Your Premises And Before Dispatch.', FALSE, 490, FALSE, FALSE, ''),
      ('DT8', 'Delivery Terms', 'Around 4-5 months as FOB Thailand subject to final payment.', FALSE, 500, FALSE, FALSE, ''),
      ('PT25', 'Payment Terms', '25% Advance along with PO, 25% After 1 Month Of PO, 40% After successfull trial at your premises at 4000 A', FALSE, 510, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('WT4', 'Warranty', '13 Months From The Date Of Final Dispatch Or 12 Months From The Date Of Commisioning Of The Machine Wh', FALSE, 520, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT26', 'Payment Terms', '25 % Advance Along with purchase order, 20 % After 30 Days Of Purchase Order, 20 % After 60 Days Of Purc', FALSE, 530, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT27', 'Payment Terms', '70 % ADVANCE ALONG WITH PURCHASE ORDER & BALANCE 30 % BEFORE MACHINE DISPATCH.', FALSE, 540, FALSE, FALSE, ''),
      ('PT28', 'Payment Terms', '50% Advance With Purchase Order & 50% At The Time Of Application Inward In CGWA (Ahmedabad).', FALSE, 550, FALSE, FALSE, ''),
      ('PT29', 'Payment Terms', '100% Payment After Material Receiving At Our Premises.', FALSE, 560, FALSE, FALSE, ''),
      ('PT30', 'Payment Terms', '100% Payment Against Purchase Order.', FALSE, 570, FALSE, FALSE, ''),
      ('PT31', 'Payment Terms', '50% Advance along with the purchase order and balance 50% within 2 weeks from the date of receipt of the t', FALSE, 580, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT32', 'Payment Terms', '60 % advance and balance 40% after inspection but before dispatch.', FALSE, 590, FALSE, FALSE, ''),
      ('DT9', 'Delivery Terms', 'APPROXIMATELY 18 MONTHS AFTER RECEIPT OF CONFIRM PURCHASE ORDER ALONG WITH ADVANCE PAYME', FALSE, 600, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('GT3', 'General Terms', 'TERMS AND CONDITIONS SHALL BE AS PER YOUR QUOTATION NUMBER: T-010521 DATED: 01-05-2021.', FALSE, 610, FALSE, FALSE, ''),
      ('PT33', 'Payment Terms', '50% advance along with service order. Balance 50% is to be paid immediately at the end of the assignment.', FALSE, 620, FALSE, FALSE, ''),
      ('PT34', 'Payment Terms', '40% Advance against P.O (Perfoma) & 60% against Perfoma Invoice before dispatch.', FALSE, 630, FALSE, FALSE, ''),
      ('PT35', 'Payment Terms', '50% Advance against work order and 50% before final PPT handover.', FALSE, 640, FALSE, FALSE, ''),
      ('DT10', 'Delivery Terms', 'Material Required As Per Expected Date Mentioned In PO.', FALSE, 650, FALSE, FALSE, ''),
      ('PT36', 'Payment Terms', '50% Advance along with purchase Order & 40% against PI before despatch and 10% after successfully instal', FALSE, 660, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT37', 'Payment Terms', '50% Advance along with purchase Order & 40% against PI before despatch and 10% after material receipt at', FALSE, 670, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PTC0000001', 'Payment Terms', '50% Advance and Balance After Sample Approval', FALSE, 680, FALSE, FALSE, ''),
      ('PT38', 'Payment Terms', '60% with the purchase order. 40% on the fair ground before possession of the stand.', FALSE, 690, FALSE, FALSE, ''),
      ('DT11', 'Delivery Terms', 'Within 90 To 120 Days After Confirm PO Along With Advance Payment.', FALSE, 700, FALSE, FALSE, ''),
      ('PT39', 'Payment Terms', '10% advance and balance against the proforma invoice after receiving video of complete set up developed for', FALSE, 710, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT40', 'Payment Terms', '30% Advance By T/T Immediately Against PI And Balance 70 % By T/T Before Machine Completion And Before', FALSE, 720, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('WT5', 'Warranty', '12 Months From The Date Of Installation Or 15 Months From The Date Of Shipment Whichever Is Earlier.', FALSE, 730, FALSE, FALSE, ''),
      ('PT41', 'Payment Terms', '30% Advance with P.O, 60% with tax before dispatch & Balance after installation.', FALSE, 740, FALSE, FALSE, ''),
      ('GT4', 'General Terms', 'TERMS AND CONDITIONS SHALL BE AS PER YOUR QUOTATION NUMBER: V-120723 DATED: 12-07-2023.', FALSE, 750, FALSE, FALSE, ''),
      ('PT42', 'Payment Terms', '80 % payment Advance along with P.O and 20 % advance before dispatch.', FALSE, 760, FALSE, FALSE, ''),
      ('PT43', 'Payment Terms', '40 % Advace along with P.O and 50 % after inspection and 10 % after trail or within 30 Days', FALSE, 770, FALSE, FALSE, ''),
      ('PT44', 'Payment Terms', '30% Advance against perfoma and 70% against perfoma invoice before dispatch.', FALSE, 780, FALSE, FALSE, ''),
      ('WT6', 'Warranty', 'The machine is Warranty for 24 months from the date of installation any repairs, replacement shall be free of', FALSE, 790, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('SG', 'Special Conditions', 'To, Discontinue the service 15 days notice period required.', FALSE, 800, FALSE, FALSE, ''),
      ('WT7', 'Warranty', 'DG: 2 years from the date of invoice; Panel: 1 year from the date of invoice.', FALSE, 810, FALSE, FALSE, ''),
      ('PT55', 'Delivery Terms', '35% ADVANCE, 30% AFTER DELIVERY, 35% AFTER INSTALLATION', FALSE, 820, FALSE, TRUE, 'Typed Delivery Terms in the source list, but the text reads as Payment Terms.'),
      ('PT56', 'Payment Terms', '25 % Advance, 35% at the time of File Submission, 35 % at the time of RDSO inspection, 5 % at the time of C', FALSE, 830, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('GT5', 'General Terms', 'Air Fare, fooding, lodging (**** Hotel) & Covance extra as per visit to your office or RDSO', FALSE, 840, FALSE, FALSE, ''),
      ('GT6', 'General Terms', 'Any other Payment regarding RDSO Registration is Extra or As per Applicable', FALSE, 850, FALSE, FALSE, ''),
      ('GT7', 'General Terms', 'All the other expenses Regarding RDSO registration such as Legal fees/membership fees (to be submitted in f', FALSE, 860, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT323', 'Payment Terms', '70% ADVANCE AGANIST PERFORMA & 30% AFTER DELIVERY .', FALSE, 870, FALSE, FALSE, ''),
      ('PT45', 'Payment Terms', '25% Advance with PO , 10% Against FCD Approval , 10% Prior to Inverter Dispatch , 50% Prior to Module Dis', FALSE, 880, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT46', 'Payment Terms', '40% Advance against P.O (Perfoma) & 50% against Perfoma Invoice against delivery & 10% after installation', FALSE, 890, FALSE, FALSE, ''),
      ('PT47', 'Payment Terms', '50% ADVANCE AGAINST PO (PI) & 40% MATERIAL DELIVERY & 10% AFTER COMPLETION OF WORK', FALSE, 900, FALSE, FALSE, ''),
      ('PT48', 'Payment Terms', '40% advance alongwith PO ,50% on submission of documents reports. & 10% along with GST amount on sub', FALSE, 910, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('PT49', 'Payment Terms', '15 days after receiving invoice.', FALSE, 920, FALSE, FALSE, ''),
      ('PT50', 'Payment Terms', '7 DAY AFTER RECEIVING MATERIAL', FALSE, 930, FALSE, FALSE, ''),
      ('PT-51', 'Payment Terms', 'BEFORE MATERIAL DELIVERY', FALSE, 940, FALSE, FALSE, ''),
      ('PT52', 'Payment Terms', '15% advance payment, 15% after one month from the date of P.O. against Proforma Invoice, and the balance', FALSE, 950, TRUE, FALSE, 'Text is cut off in the source list; complete it from the original.'),
      ('DT12', 'Delivery Terms', 'Within 2 to 3 months from the date of P.O', FALSE, 960, FALSE, FALSE, ''),
      ('WT8', 'Warranty', '36 MONTH FROM DATE OF SUPPLY', FALSE, 970, FALSE, FALSE, '')
    ) AS v (code, type_name, description, is_default, sort_order, is_incomplete, needs_review, review_note)
    JOIN terms_types t ON t.name = v.type_name
  ON CONFLICT DO NOTHING
  RETURNING id, code, terms_type_id, description, is_default, is_incomplete, needs_review
)
INSERT INTO audit_logs (action, entity, entity_id, entity_label, after_data, source, message)
SELECT 'CREATE', 'terms_condition', s.id::text, s.code || ': ' || t.name,
       jsonb_build_object('code', s.code, 'type', t.name, 'description', s.description, 'isDefault', s.is_default,
                          'isIncomplete', s.is_incomplete, 'needsReview', s.needs_review),
       'SYSTEM', 'Migration 078: seeded from the owner''s Terms & Conditions list (2026-12-01)'
  FROM seeded s JOIN terms_types t ON t.id = s.terms_type_id;

-- ── 5. Permissions ──────────────────────────────────────────────────────────
-- auth/permissions.ts is the catalogue (the start-up seed keeps the labels); the grants for the
-- existing roles are made here. terms.manage is honoured for system.admin holders too
-- (modules/terms/routes.ts).

INSERT INTO permissions (code, module, action, label, description, sort_order) VALUES
  ('terms.view',      'terms',    'view',   'Terms & Conditions — view',      'View the Terms & Conditions master and supplier-specific terms', 0),
  ('terms.manage',    'terms',    'manage', 'Terms & Conditions — manage',    'Create, edit and deactivate terms and terms types; assign supplier-specific terms', 0),
  ('po_terms.edit',   'po_terms', 'edit',   'PO Terms & Conditions — edit',   'Change the terms of a new or draft purchase order', 0),
  ('po_terms.adjust', 'po_terms', 'adjust', 'PO Terms & Conditions — adjust', 'Amend the terms of an issued purchase order, with a reason (a new revision)', 0)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r
  JOIN permissions p ON (r.code, p.code) IN (VALUES
    ('SUPER_ADMIN', 'terms.view'), ('SUPER_ADMIN', 'terms.manage'), ('SUPER_ADMIN', 'po_terms.edit'), ('SUPER_ADMIN', 'po_terms.adjust'),
    ('PURCHASE_HEAD', 'terms.view'), ('PURCHASE_HEAD', 'terms.manage'), ('PURCHASE_HEAD', 'po_terms.edit'), ('PURCHASE_HEAD', 'po_terms.adjust'),
    ('PURCHASE_USER', 'terms.view'), ('PURCHASE_USER', 'po_terms.edit'),
    ('MANAGEMENT', 'terms.view'))
ON CONFLICT DO NOTHING;
