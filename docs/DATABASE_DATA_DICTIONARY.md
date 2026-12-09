# ZEETA / ZOLEX Purchase-to-Store ERP — Comprehensive Database Data Dictionary

**System**: Purchase-to-Store Enterprise ERP  
**Organization**: Zeeta Electrical Engineering Pvt. Ltd. / Zolex  
**Database Engine**: PostgreSQL (PGlite embedded & Standard PostgreSQL 16 compatible)  
**Version**: 2.0 Production Ready  
**Status**: Authoritative & Reconciled  

---

## 1. Architectural Principles & Ownership

The database acts as the single source of truth for the entire Purchase-to-Store workflow.
- **One-Way Ingestion**: External Google Sheets are synchronised via `google_sync_jobs` into relational tables; ERP never permits Google Sheets to overwrite approved/posted ERP transactions.
- **Derived Immutability (ADR-004)**: Calculated figures (e.g. pending quantities, final rates, line amounts, balance views) are computed by the database via generated columns or views (`v_indent_line_balance`, `v_po_line_balance`, `v_requisition_line_balance`) rather than stored or overwritten.
- **FIFO & Authoritative Ledger (ADR-005)**: All physical store inventory is tracked exclusively through `stock_ledger` and serialized MLNs (`grn_line_mlns`).

---

## 2. Table Catalog by Functional Module

### Module 1: Master Data

#### Table: `lookups`
- **Business Purpose**: Core lookup dictionary managing categories (UOM, Indent Type, PO Type, Department, Cost Centre, Item Type, Machine, Rejection Reason, Location).
- **Module Responsible**: Masters Module
- **Source of Data**: System Seed & Google Sheets Sync (`cost_centre`, `department`, etc.)

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Unique lookup ID |
| `category` | `TEXT` | | NOT NULL | Lookup category code (e.g. `INDENT_TYPE`, `UOM`, `DEPARTMENT`, `COST_CENTRE`) |
| `code` | `TEXT` | | NOT NULL | Unique alphanumeric category code |
| `name` | `TEXT` | | NOT NULL | Display name |
| `sort_order` | `INTEGER` | | NOT NULL DEFAULT 100 | Display ordering |
| `is_active` | `BOOLEAN` | | NOT NULL DEFAULT TRUE | Active flag |
| `is_system` | `BOOLEAN` | | NOT NULL DEFAULT FALSE | Protected system constant |
| `extra` | `JSONB` | | NOT NULL DEFAULT '{}' | Metadata (e.g. `hodUserId` for Department) |
| `created_at` | `TIMESTAMPTZ` | | NOT NULL DEFAULT now() | Creation timestamp |
| `updated_at` | `TIMESTAMPTZ` | | NOT NULL DEFAULT now() | Last update timestamp |
| `deleted_at` | `TIMESTAMPTZ` | | NULLABLE | Soft deletion timestamp |

- **Indexes**: `idx_lookups_category_sort_name` (`category`, `sort_order`, `name`), `idx_lookups_category_code` (`category`, `code`).
- **Relationships**: Referenced by `items`, `suppliers`, `purchase_indent_headers`, `purchase_order_headers`, `requisition_headers`.

---

#### Table: `items`
- **Business Purpose**: Item Master cataloging raw materials, consumables, tools, trading and packing items.
- **Module Responsible**: Master / Engineering / Stores
- **Source of Data**: Google Sheets `Item Master` Sync & ERP Item Master Screen

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Unique item ID |
| `item_code` | `TEXT` | | NOT NULL UNIQUE | Unique ERP Item Code (e.g., `RM-COP-001`) |
| `item_description`| `TEXT` | | NOT NULL | Item name / description |
| `item_specification`| `TEXT` | | NOT NULL DEFAULT '' | Technical specification / tolerance |
| `item_type_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Item category lookup |
| `department_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Owning department |
| `cost_centre_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Default cost centre |
| `main_group_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | High-level classification group |
| `sub_main_group_id`| `BIGINT` | **FK** | REFERENCES `lookups(id)` | Sub-classification group |
| `indent_type_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Cascading indent type mapping |
| `uom_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Unit of measurement |
| `hsn_code` | `TEXT` | | NOT NULL DEFAULT '' | Harmonized System Nomenclature (GST) |
| `standard_rate` | `NUMERIC(18,4)`| | NULLABLE | Base standard purchase rate |
| `min_stock` | `NUMERIC(18,4)`| | NULLABLE | Minimum planning threshold |
| `max_stock` | `NUMERIC(18,4)`| | NULLABLE | Maximum planning threshold |
| `reorder_level` | `NUMERIC(18,4)`| | NULLABLE | Reorder threshold triggering Auto-Indent |
| `reorder_qty` | `NUMERIC(18,4)`| | NULLABLE | Default auto-indent reorder batch size |
| `live_stock_qty`| `NUMERIC(18,4)`| | NOT NULL DEFAULT 0 | Synchronized current balance |
| `inventory_category`| `TEXT` | | NOT NULL DEFAULT 'GENERAL'| Category (`RM`, `FG`, `TRADING`, `WIP`, `GENERAL`) |
| `qc_required` | `BOOLEAN` | | NOT NULL DEFAULT FALSE | True if inward items require mandatory QC |
| `is_active` | `BOOLEAN` | | NOT NULL DEFAULT TRUE | Active flag |
| `created_at` | `TIMESTAMPTZ` | | NOT NULL DEFAULT now() | Record creation |
| `updated_at` | `TIMESTAMPTZ` | | NOT NULL DEFAULT now() | Record update |
| `deleted_at` | `TIMESTAMPTZ` | | NULLABLE | Soft delete timestamp |

- **Indexes**: `idx_items_indent_type_active`, `idx_items_code_lower`, `idx_items_department_cost`.
- **Relationships**: One-to-Many with `purchase_indent_lines`, `purchase_order_lines`, `grn_lines`, `requisition_lines`, `stock_ledger`.

---

#### Table: `suppliers`
- **Business Purpose**: Vendor master repository with commercial terms, tax identifiers, and contact details.
- **Module Responsible**: Procurement / Accounts
- **Source of Data**: Google Sheets `Supplier Master` Sync & ERP Entry

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Unique supplier ID |
| `supplier_code` | `TEXT` | | NOT NULL UNIQUE | Vendor code (e.g. `SUP-0012`) |
| `supplier_name` | `TEXT` | | NOT NULL | Legal vendor company name |
| `gst_no` | `TEXT` | | NOT NULL DEFAULT '' | 15-character GSTIN |
| `payment_terms` | `TEXT` | | NOT NULL DEFAULT '' | Agreed commercial payment terms |
| `address`, `city`, `state`, `country`, `pin_code` | `TEXT` | | | Registered commercial address details |
| `mobile_no`, `email`, `contact_person` | `TEXT` | | | Contact information |
| `verification_status` | `TEXT` | | DEFAULT 'VERIFIED' | Verification state (`VERIFIED`, `UNVERIFIED`) |
| `is_active` | `BOOLEAN` | | NOT NULL DEFAULT TRUE | Active status |
| `created_at`, `updated_at`, `deleted_at` | `TIMESTAMPTZ` | | | Audit timestamps |

---

### Module 2: Purchase Indent

#### Table: `purchase_indent_headers`
- **Business Purpose**: Indent / requisition header initiating purchase requirements.
- **Module Responsible**: Procurement / Planning
- **Source of Data**: User entry or Google Sheets `Purchase Indent` tab

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Unique indent header ID |
| `indent_no` | `TEXT` | | NOT NULL UNIQUE | Formatted indent number (`IND-YYYYMMDD-####`) |
| `indent_date` | `DATE` | | NOT NULL | Date of indent creation |
| `indent_time` | `TEXT` | | NOT NULL DEFAULT '' | Time of creation |
| `indent_type_id`| `BIGINT` | **FK** | REFERENCES `lookups(id)` | Indent type category |
| `department_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Requesting department |
| `cost_centre_id`| `BIGINT` | **FK** | REFERENCES `lookups(id)` | Cost centre allocation |
| `suggested_supplier_id` | `BIGINT` | **FK** | REFERENCES `suppliers(id)` | Optional preferred vendor |
| `requested_by_user_id` | `BIGINT` | **FK** | REFERENCES `users(id)` | Requesting user |
| `required_by_date` | `DATE` | | NULLABLE | Target required date |
| `status` | `TEXT` | | DEFAULT 'DRAFT' | Lifecycle: `DRAFT`, `PENDING_APPROVAL`, `APPROVED`, `REJECTED`, `CANCELLED`, `CLOSED` |
| `approved_at`, `approved_by` | `TIMESTAMPTZ`, `BIGINT` | **FK** | | Approval audit |
| `rejection_reason` | `TEXT` | | NULLABLE | Justification if rejected |

#### Table: `purchase_indent_lines`
- **Business Purpose**: Individual material lines requested under an indent.

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Line ID |
| `indent_id` | `BIGINT` | **FK** | REFERENCES `purchase_indent_headers(id)` ON DELETE CASCADE | Parent indent |
| `line_no` | `INTEGER` | | NOT NULL | Sequence index (1, 2, 3...) |
| `item_id` | `BIGINT` | **FK** | REFERENCES `items(id)` | Requested item |
| `item_code`, `item_description` | `TEXT` | | NOT NULL | Historical snapshot at indent creation |
| `indent_qty` | `NUMERIC(18,4)`| | NOT NULL CHECK (>0) | Quantity requested |
| `uom_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Measurement unit |
| `remarks` | `TEXT` | | NOT NULL DEFAULT '' | Line-level notes |

---

### Module 3: Purchase Order

#### Table: `purchase_order_headers`
- **Business Purpose**: Legally binding purchase contract issued to a supplier.
- **Module Responsible**: Purchase Department
- **Source of Data**: ERP Direct PO or Indent-to-PO Conversion / Google Sheets Sync

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Order header ID |
| `po_no` | `TEXT` | | NOT NULL UNIQUE | Formatted PO number (`PO-YYYYMMDD-####`) |
| `po_date` | `DATE` | | NOT NULL | Date of PO issuance |
| `po_type_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | PO classification type |
| `supplier_id` | `BIGINT` | **FK** | REFERENCES `suppliers(id)` | Vendor |
| `currency_code` | `TEXT` | | NOT NULL DEFAULT 'INR' | Commercial currency |
| `payment_terms` | `TEXT` | | NOT NULL DEFAULT '' | Agreed commercial payment terms |
| `delivery_date` | `DATE` | | NULLABLE | Promised delivery schedule |
| `delivery_address`| `TEXT` | | NOT NULL DEFAULT '' | Site delivery destination |
| `status` | `TEXT` | | DEFAULT 'DRAFT' | `DRAFT`, `APPROVED`, `PARTIALLY_RECEIVED`, `CLOSED`, `CANCELLED` |
| `source_mode` | `TEXT` | | NOT NULL DEFAULT 'DIRECT' | Origin: `DIRECT` or `INDENT` |

#### Table: `purchase_order_lines`
- **Business Purpose**: Ordered item rows with rates, taxes, and auto-computed generated amounts.

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Order line ID |
| `po_id` | `BIGINT` | **FK** | REFERENCES `purchase_order_headers(id)` ON DELETE CASCADE | Parent PO |
| `line_no` | `INTEGER` | | NOT NULL | Line sequence |
| `item_id` | `BIGINT` | **FK** | REFERENCES `items(id)` | Item ordered |
| `po_qty` | `NUMERIC(18,4)`| | NOT NULL CHECK (>0) | Quantity ordered |
| `rate` | `NUMERIC(18,4)`| | NOT NULL CHECK (>=0) | Gross unit rate |
| `discount_pct` | `NUMERIC(9,4)` | | NOT NULL DEFAULT 0 | Percentage discount |
| `final_rate` | `NUMERIC(18,4)`| | **GENERATED STORED** | `round(rate * (1 - discount_pct / 100), 4)` |
| `amount` | `NUMERIC(18,2)`| | **GENERATED STORED** | `round(po_qty * final_rate, 2)` |

#### Table: `po_indent_sources`
- **Business Purpose**: Links PO lines to originating indent lines, tracking consumed quantities without duplication.
- **Relationships**: `po_line_id` -> `purchase_order_lines.id`, `indent_line_id` -> `purchase_indent_lines.id`.

---

### Module 4: Goods Receipt Note (GRN) & Store Gate Entry

#### Table: `grn_headers`
- **Business Purpose**: Authoritative store receipt acknowledging gate delivery from supplier.
- **Module Responsible**: Store & Receiving Gate
- **Source of Data**: ERP Inward Form / Google Sheets Inward Sync

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | GRN ID |
| `grn_no` | `TEXT` | | NOT NULL UNIQUE | Formatted GRN number (`GRN-YYYYMMDD-####`) |
| `grn_date` | `DATE` | | NOT NULL | Inward delivery date |
| `po_id` | `BIGINT` | **FK** | REFERENCES `purchase_order_headers(id)` | Associated PO |
| `supplier_id` | `BIGINT` | **FK** | REFERENCES `suppliers(id)` | Delivering vendor |
| `challan_no` | `TEXT` | | NOT NULL DEFAULT '' | Vendor invoice / delivery challan reference |
| `challan_date` | `DATE` | | NULLABLE | Vendor challan date |
| `vehicle_no` | `TEXT` | | NOT NULL DEFAULT '' | Inward transport vehicle number |
| `status` | `TEXT` | | DEFAULT 'DRAFT' | `DRAFT`, `POSTED`, `CANCELLED` |
| `qc_status` | `TEXT` | | DEFAULT 'NOT_APPLICABLE'| Quality stage: `NOT_APPLICABLE`, `PENDING_QC`, `QC_IN_PROGRESS`, `QC_PASSED`, `QC_FAILED`, `ACCEPTED_WITH_DEVIATION`, `ON_HOLD`, `CANCELLED` |

#### Table: `grn_lines`
- **Business Purpose**: Individual material lots received on a GRN.
- **Columns**: `id`, `grn_id`, `line_no`, `po_line_id`, `item_id`, `item_code`, `item_description`, `grn_qty`, `uom_id`, `rate`, `amount` (`GENERATED round(grn_qty * rate, 2)`).

---

### Module 5: Quality Control (QC)

#### Table: `qc_inspections`
- **Business Purpose**: Comprehensive inspection record for inward receipts requiring technical or laboratory approval before release to store stock.
- **Module Responsible**: Quality Assurance
- **Source of Data**: QC Inspection Workflow

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | QC Inspection ID |
| `grn_id` | `BIGINT` | **FK** | REFERENCES `grn_headers(id)` | Inward GRN |
| `grn_line_id` | `BIGINT` | **FK** | REFERENCES `grn_lines(id)` | Inward line |
| `item_id` | `BIGINT` | **FK** | REFERENCES `items(id)` | Inspected item |
| `item_code`, `item_name` | `TEXT` | | NOT NULL | Item details snapshot |
| `received_qty` | `NUMERIC(18,4)`| | NOT NULL | Total batch received |
| `accepted_qty` | `NUMERIC(18,4)`| | NOT NULL DEFAULT 0 | Quantity accepted to stock |
| `rejected_qty` | `NUMERIC(18,4)`| | NOT NULL DEFAULT 0 | Quantity rejected / return to vendor |
| `accepted_deviation_qty`| `NUMERIC(18,4)`| | NOT NULL DEFAULT 0 | Quantity accepted under technical concession |
| `status` | `TEXT` | | NOT NULL | `PENDING_QC`, `QC_IN_PROGRESS`, `QC_PASSED`, `QC_FAILED`, `ACCEPTED_WITH_DEVIATION`, `ON_HOLD`, `CANCELLED` |
| `inspector_user_id`| `BIGINT` | **FK** | REFERENCES `users(id)` | Quality inspector |
| `inspected_at` | `TIMESTAMPTZ` | | NULLABLE | Completion timestamp |
| `rejection_reason`| `TEXT` | | NULLABLE | Detailed defect code / explanation |

---

### Module 6: Inventory, Store Ledger & MLN

#### Table: `stock_ledger`
- **Business Purpose**: Immutable chronological FIFO audit ledger of all physical inventory movements.
- **Module Responsible**: Stores / Inventory
- **Source of Data**: GRN Inward, QC Releases, Requisition Issues, Direct Issues, Adjustments

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Transaction entry sequence ID |
| `item_id` | `BIGINT` | **FK** | REFERENCES `items(id)` | Movement item |
| `txn_type` | `TEXT` | | NOT NULL | Transaction nature (`GRN_INWARD`, `GRN_REVERSAL`, `REQUISITION_ISSUE`, `DIRECT_ISSUE`, `STOCK_ADJUSTMENT`, etc.) |
| `txn_date` | `DATE` | | NOT NULL | Effective transaction date |
| `qty_in` | `NUMERIC(18,4)`| | NOT NULL DEFAULT 0 CHECK (>=0)| Quantity added to physical inventory |
| `qty_out` | `NUMERIC(18,4)`| | NOT NULL DEFAULT 0 CHECK (>=0)| Quantity deducted from physical inventory |
| `balance_after` | `NUMERIC(18,4)`| | NOT NULL CHECK (>=0) | Computed running balance after transaction |
| `reference_type`| `TEXT` | | NOT NULL | Source doc type (`GRN`, `REQUISITION_ISSUE`, `DIRECT_ISSUE`) |
| `reference_id` | `BIGINT` | | NOT NULL | Source document ID |
| `reference_no` | `TEXT` | | NOT NULL DEFAULT '' | Business identifier (e.g., `GRN-20261120-0001`) |
| `mln_no` | `TEXT` | | NULLABLE | Material Lot Number tracked |
| `location` | `TEXT` | | NOT NULL DEFAULT '' | Warehouse rack/bin allocation |
| `created_at` | `TIMESTAMPTZ` | | NOT NULL DEFAULT now() | Exact system post timestamp |

#### Table: `grn_line_mlns`
- **Business Purpose**: Material Lot Numbers generated per batch for strict FIFO trace and barcode tracking.
- **Columns**: `id`, `mln_no` (UNIQUE), `grn_line_id`, `grn_id`, `item_id`, `sr_no`, `qty`, `uom_id`, `batch_no`, `location`, `issued_at`, `print_count`.

---

### Module 7: Requisition & Internal Store Issues

#### Table: `requisition_headers`
- **Business Purpose**: Departmental material draw requests.
- **Module Responsible**: Production / Maintenance / General Stores

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | Requisition ID |
| `requisition_no`| `TEXT` | | NOT NULL UNIQUE | Formatted code (`REQ-YYYYMMDD-####`) |
| `requisition_date`| `DATE` | | NOT NULL | Date of request |
| `requester_user_id`| `BIGINT` | **FK** | REFERENCES `users(id)` | Drawing employee |
| `department_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Charging department |
| `cost_centre_id`| `BIGINT` | **FK** | REFERENCES `lookups(id)` | Charging cost centre |
| `machine_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Target machine allocation |
| `status` | `TEXT` | | DEFAULT 'DRAFT' | `DRAFT`, `PENDING_APPROVAL`, `APPROVED`, `PARTIALLY_ISSUED`, `ISSUED`, `REJECTED`, `CANCELLED` |

#### Tables: `requisition_lines`, `requisition_issues`, `requisition_issue_lines`
- **Business Purpose**: Line-level breakdown and store fulfillment posting, deducting from `stock_ledger` via FIFO.

#### Tables: `direct_issue_headers`, `direct_issue_lines`
- **Business Purpose**: Direct emergency counter issue without advance requisition.

---

### Module 8: User Management, Roles & Security

#### Table: `users`
- **Business Purpose**: User accounts, employee master, authentication, and role assignments.
- **Module Responsible**: IT Administration / HR

| Column Name | Data Type | PK/FK | Constraints / Default | Description |
| :--- | :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | **PK** | NOT NULL | User / Account ID |
| `employee_id` | `TEXT` | | NOT NULL UNIQUE | Organization Employee ID (e.g. `31322`, `ADM001`) |
| `employee_name` | `TEXT` | | NOT NULL | User's full name |
| `designation` | `TEXT` | | NOT NULL DEFAULT '' | Job title / designation |
| `department_id` | `BIGINT` | **FK** | REFERENCES `lookups(id)` | Employee department |
| `email` | `TEXT` | | NULLABLE | Official email address |
| `mobile_no` | `TEXT` | | NULLABLE | Contact telephone |
| `password_hash` | `TEXT` | | NOT NULL | Encrypted password (bcrypt 12 rounds; NEVER EXPORTED) |
| `is_active` | `BOOLEAN` | | NOT NULL DEFAULT TRUE | Active account flag |
| `must_change_password`| `BOOLEAN`| | NOT NULL DEFAULT FALSE | Force password change flag |
| `failed_login_count`| `INTEGER` | | NOT NULL DEFAULT 0 | Brute force lock counter |
| `locked_until` | `TIMESTAMPTZ` | | NULLABLE | Lockout expiry timestamp |
| `last_login_at` | `TIMESTAMPTZ` | | NULLABLE | Last sign-in timestamp |
| `password_changed_at`| `TIMESTAMPTZ`| | NULLABLE | Last credential modification |
| `created_at`, `updated_at`, `deleted_at` | `TIMESTAMPTZ` | | | Audit timestamps |

#### Tables: `roles`, `permissions`, `role_permissions`, `user_roles`, `user_sessions`
- **Business Purpose**: Granular RBAC (Role-Based Access Control) matrix enforcing strict principle of least privilege.

---

### Module 9: Operations, Synchronization & Auditing

#### Tables: `google_sync_jobs`, `google_sync_errors`, `google_sheet_mappings`
- **Business Purpose**: Tracks every background and manual sync with Google Sheets, storing row metrics, duration, and logging data discrepancies.

#### Table: `audit_logs`
- **Business Purpose**: Tamper-evident operational audit trail capturing user IP, request ID, entity, before/after JSON states, and business actions.

---

## 3. Database Views & Virtual Balance Architecture

1. `v_indent_line_balance`:
   - Computes open required quantities by subtracting consumed quantities in `po_indent_sources` from original indent quantities.
   - Evaluates `is_eligible_for_po` status: `status = 'APPROVED' AND pending_qty > 0`.
2. `v_po_line_balance`:
   - Computes delivery progress: `open_pending_qty = GREATEST(0, po_qty - received_qty)`.
   - Incorporates line rates, discounts, and PO statuses (`po_status <> 'CANCELLED'`).
3. `v_requisition_line_balance`:
   - Computes remaining unissued items: `open_pending_qty = GREATEST(0, requested_qty - issued_qty)`.

---
*Document verified against active schema migrations 001 through 053.*
