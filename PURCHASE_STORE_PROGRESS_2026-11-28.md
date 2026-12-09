# Purchase & Store ERP — Progress Report, 28 Nov 2026 (end of day)

**Production now:** release `release/p2-20261128` (commit `b9b5ffe`), database schema **060**.
Backend deployed 16:13 IST, frontend 16:14 IST (port 8080 / 4001). Sales 4100 and Planning 4200 were not touched (same process IDs before and after).

> **Warning: production was NOT built from this folder's working tree.** It was built from the worktree `.claude/worktrees/p2-integ`.
> This folder still holds the older 14:05 source written by another AI tool (Antigravity). That source is preserved in branch `snapshot/prod-src-20261128-1405` and is already merged into the release.
> **If dist is rebuilt here "in place", every item marked VERIFIED below disappears from production.** Before any rebuild, check out or merge `release/p2-20261128`.

Status words: **VERIFIED** = tested on live production or on a copy of production data · **IMPLEMENTED, NOT VERIFIED** · **PARTIAL** · **BLOCKED** · **NOT DONE**.

## 1. Owner's highest-priority items

| Requirement | Status | Evidence |
|---|---|---|
| User-wise Rights & Access (Admin sidebar tab; dashboard with roles, direct, restricted and effective permissions, last login, 2FA; filters; Excel/PDF export) | **VERIFIED** | Live: 656 users listed; module-wise detail page (Purchase/Store/Job Work/Admin, 95 permissions). XLSX/PDF exports checked: no hashes or secrets. Screens checked in a headless browser. |
| Grant / restrict individual permissions; assign roles; audit; backend enforces on the next request | **VERIFIED** (production-data copy) | A grant took effect on the next request (403 → 200) and a restriction likewise (→ 403). Role assignment works. Self-escalation to Super Admin is refused (403). Every change is audited with before/after values. |
| Password Management (temporary password shown once, one-time reset link, force change, revoke sessions, unlock, password history, failed-login lockout) | **VERIFIED** | Live: break-glass, then temporary-password sign-in, then forced change. Production-data copy: reuse of an old password refused; used and invalid reset links refused; old sessions ended; lockout and unlock work; a non-admin is refused. No password appears in the audit log. |
| Real 2FA, authenticator app (TOTP) + recovery codes | **VERIFIED (live)** | On production, account 10221: enrolment needs a correct code; the password alone is refused; a wrong code is refused; the right code signs in; a replayed code is refused; a recovery code works once; 2FA was then switched off again. A QR code is shown, but **scanning it with a phone has not been tested**. |
| Email OTP | **BLOCKED** | There is no mail provider and no mail library on this server. It needs an approved SMTP account. Nothing fake was built. |
| "Actual Password" column in the user Google Sheet | **VERIFIED (live)** | The ERP stores only one-way bcrypt hashes, so **original passwords cannot be retrieved or exported by anyone**. The column is now "Password Status (passwords are never stored or exported)", with the real state of each account. All 656 rows were re-exported; 0 old placeholders remain. **643 of 656 accounts still have their initial password.** |
| Indent / PO / GRN / Requisition Slip soft copies (preview, print, PDF, Excel, reprint, A4) + "Document Management" sidebar | **VERIFIED** | Live: real PO Z/CG/00121, indent ZI/AI/01126, GRN ZG/SS/1569 and requisition RN-1879 render, with Excel export. Company details come from Settings; the blank company GSTIN is left blank, not invented. Sheet-imported documents show "—" for fields the sheets never recorded. |
| Inventory FMS investigation + reconciliation report | **VERIFIED (report)** / **PENDING owner decision (fix)** | See §3. The read-only report runs live: 6,470 matched, 54 quantity mismatches, 0 missing in ERP. |

## 2. Master Execution directive

| Area | Status | Notes |
|---|---|---|
| Security: forged-token hole | **VERIFIED (live)** | The leaked AUTH_SECRET was rotated (owner-approved; old .env kept only in `ZolexERP\secure`). Tokens are now bound to a session and its key. A forged token gets 401, and a non-numeric subject gets 401 instead of 500. |
| Backups include Job Work tables (and the new tables) | **VERIFIED** | Backup-coverage tests pass; round-trip and older-backup restore tests pass. |
| Item Master reconciliation (3,213 vs 13,000+) | **VERIFIED (analysis)** | Sheet: 3,213 rows = 3,191 unique codes = exactly the 3,191 active ERP items. The ">13,000" were earlier sync runs, since soft-deleted. The sheet itself has 22 duplicate codes. "Item Name" and "Rack ID" are not stored. |
| Item sync mass-delete safety valve | **VERIFIED** (tests) | Removing more than 5% or more than 50 items is held until a sync admin confirms it. |
| Job Work: create/receive forms, ERP numbering, corrected KPIs, clickable drill-downs, charts, Annexure-II register, no fabricated print values, XSS fixed | **VERIFIED** (tests + live KPIs) | Live: 91 conversion challans (87 completed/closed); Annexure-II register 1,110 rows. Annexure-II/challan prints are **refused** for sheet rows that have no linked supplier GSTIN, instead of guessing. The statutory format still needs CA confirmation. |
| Reports & Analytics | **PARTIAL** | The other agent's module returned 500 for 9 reports and showed the item list under 23 other report titles. Fixed: **13 real reports return data live**. The other 24 are honestly "not available yet" and still need building. |
| Notifications (bell, unread count, read/unread) | **PARTIAL** | Built by the other agent; works live (240 overdue-Job-Work alerts). Its other categories and its generator logic have not been reviewed. |
| Role-wise permissions matrix | **IMPLEMENTED, NOT VERIFIED (UI)** | On the Roles page; saves through the guarded role API (API tested). |
| Active sessions & sign-in security page | **PARTIAL** | Built by the other agent; moved to `/admin/sessions`. The API answers live; not reviewed in depth. |
| Numbering by financial year; PO amendment history; QC-rejection-to-pending rule; GST 0% bug; sync ingest guards; store/stock issues found by the audit | **NOT DONE** | Most need owner decisions (see §4). |

## 3. Inventory FMS: what actually happens (read-only discovery)

1. The store enters receipts once, in a **master GRN sheet** (spreadsheet `1Lu8YKP4…`, tab `GRN`). **The ERP's service account cannot read it.**
2. Two copies of it reach the ERP:
   - **(a)** the business sheet's GRN tab (`IMPORTRANGE`) → the ERP GRN import (posts the GRN, MLN and **stock**);
   - **(b)** the RM / General inventory sheets (`Store GRN` = `IMPORTRANGE`, then "GRN Inward" / "GRN Register" with manual verification columns) → the inventory sync (posts **stock again**, then "aligns" the stock back to the sheet).
3. **6,498 receipts are posted to stock by both paths** and then cancelled out.
4. Trading staff **retype receipts by hand** ("Inward Trading"). Their "ERP" tab is a stale paste of last year's (FY 2025-26) GRNs, whose numbers are reused this year.
5. 67 GRN + item combinations repeat in the sheet, but the ERP kept one line each: either separate lots, or duplicates.

Duplicate inward in the ERP itself: **none found**. 7,945 GRN + item keys, no duplicate keys, and re-running the import adds nothing.

## 4. Decisions only the owner can make

1. **Stock system of record per category** (inventory sheet or ERP). Until it's decided, setting `google_sync.grn_mode = RECONCILE` would stop the double posting.
2. Grant the ERP read access to the master GRN sheet, and say whether repeated GRN + item rows are separate lots.
3. Rules for linking Job Work sheet rows to suppliers; CA confirmation of the Annexure-II / ITC-04 format; whether ERP receipts may be booked against sheet-made challans.
4. An SMTP account for Email OTP; when to make 2FA mandatory for Super Admins (currently optional for everyone).
5. **643 accounts are on their initial password**: have users change them, or issue temporary passwords.
6. Was the 24-Nov **`PRODUCTION_CUTOVER_PURGE`** (all purchase transactions deleted, then re-imported) intended?
7. **Only one AI agent should change production at a time.** Two agents rebuilt it the same day.
8. Delete the 5 `backend/scripts/*.mjs` files that contain the old (now rotated, inert) secret.

## 5. Test evidence

| Check | Result |
|---|---|
| Backend tests, before this work (production snapshot) | 1,162 passed, **27 failed** |
| Backend tests, merged release (`67e44aa`) | **1,296 passed**, 2 failed, 1 skipped. Both failures were backup coverage of the merged `notifications` table; fixed in `b9b5ffe`, and those files re-run 107/107. |
| End-to-end security flows (copy of production data incl. today's schema) | **53 / 53** |
| Headless-browser walkthrough of every new screen | **34 / 36**: the "Job work" sidebar group does not open by itself (cosmetic). |
| Production smoke (no account) | **11 / 11** |
| Production signed-in checks (read-only) | **20 / 20** |
| Production live 2FA + sheet export | **13 / 13** |
| Production reports | **13 / 13** offered reports return data |

The full frontend unit-test suite was **not** re-run on the merged release; the typecheck and build pass.

## 6. Rollback and recovery

- Backend: `backend\dist-prev-20261128-161249` (see `deploy\windows\deploy-backend-last.json`, `rollback-backend.ps1`).
- Frontend: copy `frontend\dist-prev-20261128-161404\index.html` back to `frontend\dist\index.html`.
- Data (full physical copies): `ZolexERP\backups\data-copy-20261128-161249` (just before deploy) and `…-155222`.
- Automation account 10221: password reset with the built-in break-glass tool (owner-approved), stored DPAPI-only as `10221-operator`.
