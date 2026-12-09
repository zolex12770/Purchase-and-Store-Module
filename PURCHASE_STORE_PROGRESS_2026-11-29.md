# Purchase & Store ERP — Progress Report, 29 Nov 2026

**Production now:** integration branch `p3/base`, commit `48ad327`, database schema **064**.
Backend deployed 16:12 IST, frontend 16:13 IST (ports 4001 / 8080). Every deploy today used the safe procedure:
a full copy of the database first, a check that the copy opens, then the swap, with automatic rollback if the new build does not start.

> **Warning: production was overwritten twice today by another tool.** At 28-Nov 18:03 and again at 29-Nov 13:19 IST, something
> on this PC compiled the old source in `Desktop\Purchase Module\backend` straight into the live server. It most likely
> was Google Antigravity, which is open on this machine. Each time document search, 2FA, user-wise rights and the Requisition
> sheet fix disappeared. **Only one tool should deploy to production.** Never run `tsc` / `npm run build` in that folder;
> build from `.claude\worktrees\p3-base`.

Status words: **VERIFIED** = tested on live production or on a copy of today's production data ·
**IMPLEMENTED, NOT VERIFIED** · **PARTIAL** · **BLOCKED** · **NOT DONE**.

## 1. What was fixed today

| # | Your request | Status | Evidence |
|---|---|---|---|
| 1 | "Requisition not updating in the Google Sheet" (Purchase Module Database, tab Requisition) | **VERIFIED (live)** | Cause: the export job got stuck in a loop on 26-Nov. It re-wrote the Purchase Indent tab about 345 times and blocked every other tab for 3 days. Fixed, and a full re-export ran 10:31-11:01. **Requisition tab: 7,241 rows = 7,241 in the ERP** (read back from the live sheet, every key unique). All 12 tabs now match the ERP. New changes reach the sheet within about a minute (15:05: 14 changes, 1 API call). A sign-in no longer forces the whole tab to be cleared and re-written. |
| 2 | "Could not search the documents — /api/v1/documents/search not found" | **VERIFIED (live)** | Cause: the overwritten build (see the warning above). Restored at 10:09 and again at 14:59. Search works for indent, PO, GRN, requisition and issue slip. |
| 3 | Reports: "No records found" although data exists | **VERIFIED (live)** | All **37 registers** are built from the real tables. On the production-data copy each register was checked against separate SQL: rows with no filter, rows for 1-15 Nov, and rows in the export. On production 36 of 37 return rows (e.g. PO Register 2,426, GRN Register 7,993, Stock Ledger 11,196, MLN Stock 7,990, Annexure-II 1,110). FIFO Consumption is honestly empty: only 6 ERP issues exist. |
| 4 | Inventory: "make a complete inventory database in the separate Google Sheet, same format as the existing inventory sheets" | **VERIFIED (live)** | Activated 16:13. At 16:22, 74,116 rows had been written to 24 tabs in the five workbooks' format, and every tab read back identical. Updated every 10 minutes from then on. See §2. |
| 5 | Login-time loading: "load the whole system's data once at login" | **VERIFIED (production-data copy) / deployed** | After sign-in a background preload fills the data of every screen the user may open (61 requests for a Super Admin, 2 at a time). A header chip shows "Preparing data n/61" and then "Ready" (2.6 s on the copy). Tabs stay usable while it runs. Returning to a tab no longer starts empty. Everything is cleared at sign-out. |
| 6 | Inventory data fetched from the sheets "with 100% accuracy" | **VERIFIED (item level)** | Closing stock per item was recalculated independently from the raw sheets and agrees with each workbook: **RM 857/857, FG 4,301/4,301, Trading 204/204, WIP 242/242, General 2,879/2,879 unique codes**. The ERP's inventory sync reports the same matches. Problems that sit in the sheets themselves are listed, not hidden: **General has 64 duplicate stock rows**; about 60 movement rows use item codes that are not on the stock tab; Trading **ZBT12N** has 4 typed month cells that disagree with its rows. |
| 7 | Production stalls | **PARTIAL** | Fixed: one export page took 8 s or more; it now takes **47 ms**. Found but NOT yet fixed: the 15-minute business-sheet import holds the database for 60-90 s each run, so the app freezes about every 15 minutes (cause: one database transaction per sheet tab, `google-sync/engine.ts` line 2860). See decision 4. |

## 2. Inventory Database spreadsheet ("Inventory Database", 1lSviRt6L6ZmsnHo9x8IjoWZR5FHoL64tSsoTxcBHHw8)

**VERIFIED (live), 29-Nov 16:22 IST.** First full export: **74,116 rows written to 24 tabs, then read back cell by cell: every tab matched** (123 write + 46 read API calls, 525 s). The empty "Sheet1" was removed; 25 tabs remain.

| Tab (same name as in the workbooks) | ERP rows | Sheet rows | Read-back |
|---|---:|---:|---|
| RM Stock Live | 857 | 857 | identical |
| GRN Inward | 658 | 658 | identical |
| RM Outward | 5,315 | 5,315 | identical |
| Production Inward | 721 | 721 | identical |
| RM Stock Adjustment | 29 | 29 | identical |
| FG Stock Live | 4,301 | 4,301 | identical |
| Inward FG | 7,095 | 7,095 | identical |
| Outward FG | 5,298 | 5,298 | identical |
| FG Stock Adjustment | 0 | 0 | identical |
| Trading Live Stock | 204 | 204 | identical |
| Inward Trading | 233 | 233 | identical |
| Outward Trading | 314 | 314 | identical |
| Trading Stock Adjustment | 0 | 0 | identical |
| WIP Stock Live | 242 | 242 | identical |
| Inward WIP | 289 | 289 | identical |
| Outward WIP | 781 | 781 | identical |
| WIP Stock Adjustment | 0 | 0 | identical |
| General Item Live Stock | 2,880 | 2,880 | identical |
| GRN Register (Store Inward Entry) | 5,932 | 5,932 | identical |
| Issue Register (Store Outward Entry) | 14,498 | 14,498 | identical |
| General Stock Adjustment | 0 | 0 | identical |
| MLN Stock (ERP) | 7,990 | 7,990 | identical |
| ERP Stock Ledger | 11,197 | 11,197 | identical |
| Stock Reconciliation (flags sheet problems) | 5,282 | 5,282 | identical |
| ERP Export Status | per-tab counts | | |

On the production-data copy, closing stock on the five "Stock Live" tabs equals the live workbooks item for item (FG 4,301/4,301, Trading 204/204, WIP 242/242, General 2,880/2,880, RM 857/857 against the 11:00 reading).

How it works:
- **The ERP owns it.** The ERP writes it and reads it back only to check what it wrote. It is never read back into stock, because that would post stock a third time.
- **Same format as the five workbooks.** Header blocks of all 21 tabs: 4,522 header cells identical to the live workbooks. Same column order, widths, frozen panes and dropdowns. The five "Stock Adjustment" tabs are named "<Category> Stock Adjustment", because one spreadsheet cannot hold five tabs with the same name.
- **Extra tabs:** MLN Stock, ERP Stock Ledger, Stock Reconciliation (flags the sheet problems listed in §1-6) and ERP Export Status.
- **Kept current:** every 10 minutes. A typical change costs 6-8 Google API calls. No row is ever written twice.
- **To stop it:** set `GOOGLE_INV_DB_SYNC_ENABLED=false` in backend/.env and restart, or switch Live Sync OFF. Nothing in the ERP depends on the sheet.

## 3. Incidents today

| Time (IST) | What happened | What was done |
|---|---|---|
| 28-Nov 18:03 → 29-Nov 09:20 | Old source compiled over the release. It added a "bulk password reset" endpoint with a hardcoded admin password, which **ran 3 times (17:53-18:09) and reset all 492 active accounts**. | Restored the release 10:09. The private temporary-password sheet was re-written at 18:25, so it should hold the current passwords: **please confirm before handing passwords out**. |
| 26-Nov → 29-Nov 10:30 | Requisition / replica export loop (job #68) | Fixed (commit `edc15c8`), hotfix at 10:26 |
| 29-Nov 13:17-13:30 | The other tool compiled the old source again **and ran tests on live data** with account 10221 (see §4) | Its source is kept on branch `snapshot/prod-src-20261129-1319`. Its builds are kept in `backend\dist-prev-20261129-145912` and `frontend\dist-prev-20261129-145953`. Restored 14:59 / 15:00. |
| 16:02 | The **Sales app (4100)** was redeployed by someone else and was not answering on 4100 at 16:12 | Not touched (outside Purchase & Store). Please check it. |

## 4. Decisions only you can make

1. **Stop the other tool** from building or restarting the Purchase app.
2. **Its test records on live data:** 21 test indents ZI/SS/1105-1125 (submitted and approved), about 25 test POs Z/SS/01245-01269 (5 issued), and 2 **posted** test GRNs ZG/SS/1570-1571, which added stock and MLNs. Shall they be cancelled or reversed with the audited void tool? Nothing has been touched without your OK.
3. **Its "waterfall reallocation"** re-linked POs to indents across **208 indents and closed 61 indent lines**. It recorded no before/after data. Keep or revert? The exact before/after list can be produced from the 10:24 database copy.
4. **The 15-minute import freeze.** The proper fix (smaller transactions, proven identical on real data) is planned. Interim option: set the import interval from 15 to 60 minutes. That gives fewer freezes, but sheet entries appear up to an hour later.
5. **Indent HOD approval for sheet indents.** The sheet's "Indent Approval" and "Status" columns are empty on all 6,899 rows, and "Approved Date" just copies the indent date. ERP-created indents need HOD approval. Should sheet-imported indents also wait for HOD approval in the ERP? That would hold their POs.
6. **Report groups** came out as 9 Purchase / 12 Store / 16 Job Work (37 in total), not 12/14/11. Confirm or give the grouping you want.
7. **Inventory Database:** rows are written as values, not the workbooks' per-row formulas (only the header formulas are live). 404 rows waiting for verification in the inventory sync are shown on Stock Reconciliation, not in the register tabs. Is that acceptable?
8. **GRN double path:** receipts reach stock both from the Purchase sheet's GRN tab and from the inventory sheets (`google_sync.grn_mode`).
9. **DNS on this PC is slow and unreliable:** Ethernet DNS 192.168.1.250 takes about 1 s per lookup and sometimes times out. It caused Google errors today and stopped two engineering runs. IT should fix it, or put 8.8.8.8 first.
10. **535 rows the business-sheet import rejects or flags** (missing quantities, unknown departments, duplicate item codes, …). They are listed with sheet and row in `ZolexERP\reports\sheet-sync-exceptions-2026-11-29.csv` and must be corrected in the sheet.

## 5. Not done today (honest)

| Area | Status | Why / next step |
|---|---|---|
| Item Master + Indent Type from the sheet (replace the guessed types) | **PARTIAL (not deployed)** | Reconciliation, audited dry-run backfill and exact indent-type search are written on branch `p3/items`, but unreviewed. It also changes what the live import writes (89 GST rates, 1,702 rack IDs), so it must be reviewed before deploy. |
| Job Work: 4 sections, record-level accuracy | **NOT DONE** | No capacity today (account usage limit). Next package. |
| Indent → HOD → PO enforcement checks; sweep of other missing endpoints | **NOT DONE** | Document search is fixed. The rest is the next package. |
| GRN / MLN / issue-by-MLN verification | **NOT DONE** | Next package |
| Inventory screens: drill-down from each number to the sheet rows | **NOT DONE** | The data is accurate per item (§1-6). The drill-down screen is next. |
| Business-sheet import field-by-field accuracy and the freeze fix | **PARTIAL** | Exceptions are listed (535) and the freeze cause is found. The fix needs an old-vs-new proof on real data. |
| Google Sheets sync matrix (every sheet, tab, key, direction, schedule) | **NOT DONE** | The writer was stopped by the usage limit |
| End-to-end business test with controlled test records on production | **NOT DONE** | Only bench smoke tests and the tests below |

## 6. Test evidence

| Check | Result |
|---|---|
| Backend full test suite (integrated build) | **78/78 files, 1,350 passed**, 1 skipped |
| Frontend tests | 446/447. The one failure (`healthModel` '/admin/notifications') also fails on the previous release; not new. |
| Typecheck backend / frontend | clean / clean |
| Replica export tests | 58/58, including 3 regression tests that fail on the old code |
| Bench smoke on today's production copy | migrations 063+064 applied, document search ×5, 37 reports, prefetch "Ready" in 2.6 s |
| Production smoke after deploy | health, document search ×5, 37 registers (36 with rows), replica 12/12 tabs = ERP, inventory export running |

## 7. Rollback

- **Backend:** `backend\dist-prev-20261129-161151`, the build that ran before the deploy (`deploy\windows\rollback-backend.ps1`).
- **Frontend:** copy `frontend\dist-prev-20261129-161308\index.html` back over `frontend\dist\index.html`.
- **Data, full copies:** `ZolexERP\backups\data-copy-20261129-161151` (just before the deploy), `-145912`, `-102421`, `-100909`.
- **Inventory Database export:** `.env` backup at `ZolexERP\secure\backend-env-before-inventory-db-20261129T104139.env`.
- Migrations 063 and 064 are additive and can stay in place after a code rollback.

## 8. Update 16:25-16:45 IST, after the owner's "Master Execution Authorization"

| Item | Status | Evidence |
|---|---|---|
| Production protected from in-place overwrites | **DONE** | `npm run build` (backend, frontend) and `npm run dev` (backend) in the production folder now refuse (tested: exit 1), via `deploy\windows\refuse-in-place-build.cjs`; owner override `ZOLEX_ALLOW_INPLACE_BUILD=1`. All 420 backend and 289 frontend build files are read-only (a write test was refused). `DEPLOYMENT_OWNERSHIP.md` names the one procedure, and a STOP banner sits at the top of Antigravity's handover file. A production watch runs. The other tool: **Google Antigravity** (`Antigravity.exe`, started 09:19 at boot, and `Antigravity IDE.exe`, opened on `Sales_Module` at 12:49). It was not closed, because you may have unsaved work in it. **Please stop its agent from deploying.** |
| 15-minute freeze: temporary mitigation | **APPLIED** | `google_sync.interval_minutes` 15 → **60** at 16:30:53 IST (audit #13032). TEMPORARY: it is restored to 15 when the batched-transaction fix is deployed and measured (in progress, branch `p3/bizsync`). |
| Sales (4100), READ-ONLY diagnosis | **DOWN ON 4100, HEALTHY ON 1602** | pm2 `sales-module` (PID 10212) was restarted at 16:02 IST with **PORT=1602** in its pm2 environment. Health on 1602: HTTP 200 (build 16:01, commit 3498dd1, uncommitted changes). Nothing listens on 4100. Recovery = restart `sales-module` with PORT=4100 using the Sales procedure. **Needs your separate authorization;** nothing was changed. |
| Login prefetch on LIVE production | **VERIFIED (partly)** | Headless sign-in as 10221 at 172.16.18.22:8080: signed in in 0.9 s, "Preparing data n/61" → "Ready" in **2.6 s**, no 5xx errors. Sidebar navigation without reload: Reports 436 ms (1 API call), Home 435 ms. The other modules' navigation was verified on the production-data copy (11 pages). |
| Other tool's test records, 61 re-links, freeze fix | **IN PROGRESS** | Investigation and dry runs on copies of the 16:11 data (nothing is written to production until the evidence is reviewed). |

## 9. Update 17:00-17:15 IST: the other tool's test records, the re-links, the freeze fix

### 9.1 Test records: REVERSED (VERIFIED, live)
- **Evidence:** 48 documents (21 indents ZI/SS/1105-1125, 25 POs Z/SS/01245-01269, 2 GRNs ZG/SS/1570-1571).
  - All were for the single item ZT001.
  - All were created 13:23:38-13:30:17 IST, each by one API call as 10221 from `::1` with user-agent `node`.
  - Remarks such as "E2E Scenario 1 Split Test". GRN challan "CH-VALID-01".
  - No real user acted on any of them: 0 audit rows, 0 prints, 0 issues from their MLNs.
  - Their POs link only to their own test indents: 0 real indent quantity was consumed.
- **Before:** ZT001 live stock had already been reset to its sheet figure 2,286 by the 13:54 inventory sync. Still wrong were: 400 MLN stock active, 2,100 pending GRN quantity, 13 test indents "APPROVED".
- **Done (17:08 IST):**
  - A verified application backup was taken first (#2055, 111 MB, checksum OK).
  - A precheck confirmed all 48 records were untouched.
  - Then the app's own workflow ran: 2 GRN cancels (stock and ledger reversal entries), a General inventory sync (2,880/2,880 items matched; ZT001 back to 2,286), 25 PO cancels, 21 indent cancels.
  - **49/49 calls answered 200. All 48 documents are CANCELLED.** ZT001: live 2,286, MLN stock 0, pending GRN 0.
  - 48 CANCEL audit rows carry the reason. Nothing was deleted.
- The ledger-only "void test documents" tool was NOT used. Its dry run refused (it would have left the ledger 400 short).
- **Open (your decision):** the test used up the next real document numbers. The import refuses any sheet document whose number the ERP has already issued. **Real sheet documents numbered ZI/SS/1105-1125, Z/SS/01245-01269 or ZG/SS/1570-1571 would be rejected** (none yet as of 16:11). Options:
  - (a) Rename the cancelled test documents (e.g. "…-E2E-VOID", audited) so the numbers are free.
  - (b) Let the import take a number held only by a cancelled test document.

### 9.2 The 208-indent "waterfall" re-linking: AUDITED, correction READY (not yet applied)
- **The tool's claim:** "closed 61+1 dangling lines". It never wrote any closures. Those are 62 indent lines that now look fully ordered because links were moved onto them.
- **The tool changed 182 links** (97 added, 63 removed, 22 quantities changed) plus 706 identical re-inserts. No indent or PO status changed.
- **Each link was checked against the exact PO line, the indent line and the business sheet's PO row:**
  - **36 KEEP:** proven.
  - **96 REVERT:** unsupported or wrong; restore the previous mapping.
  - **50 UNCERTAIN:** 48 move whole PO lines between two identical same-item, same-quantity indent lines that the sheet cannot tell apart; 2 use an item code that is not in the item master.
  - Per-link evidence: `scratchpad\work\relinks\links.csv`.
- **The correction** is an audited Super Admin action: dry run first, then a confirmation phrase plus a hash of the dry run. It refuses if anything moved since. It writes one audit row per link. On a copy of 16:11 production data: 96 applied, then a re-run showed 96 already done.
- **To apply on production:**
  - Deploy branch `p3/store` (merged into `p3/base` at `fcaf54c`), then dry run and apply. This is authorised by your rule (keep proven, revert unsupported).
  - The 50 UNCERTAIN links stay as they are until you decide.
  - Effect: 20 of the 62 lines regain their pre-incident pending quantity (44,094).

### 9.3 15-minute freeze: FIXED on the copy, deploy NEXT (tomorrow morning, with a measured live run)
- **Change:** each tab is imported in short transactions (at most about 250 ms or 200 rows), yielding between batches. A batch that fails is rolled back alone and retried. A new document is never shown half imported. Branch `p3/bizsync`, merged into `p3/base` at `fcaf54c`.
- **Measured on a copy, old → new engine:**
  - Worst health-check wait during the import: **60,013 ms → 255 ms** (50 of 265 checks timed out → 0 of 300).
  - Longest transaction: 23.8 s → 0.25 s.
  - Import time: +13% (66.8 → 75.8 s).
  - **Old vs new import results identical in 6 of 6 real-data scenarios.**
- **Not deployed tonight on purpose.** The machine shuts down at about 17:30. A fresh import engine should be watched through its first live run. The full test suite is running on the merged branch now.
- **Next:** deploy, run one import while measuring the health latency, then set `google_sync.interval_minutes` back from 60 to 15.

### 9.4 Sales (4100)
Still running on port 1602 instead of 4100 (see §8). Needs your authorization to restart it with PORT=4100.

### 9.5 Tests of the merged build (`p3/base` `fcaf54c`: production + freeze fix + relink correction)
- Backend typecheck: 0 errors.
- Full backend suite (two workers): 79/80 files passed, 1,275 tests passed.
  - The one file that failed, `gstin-provider.test.ts`, hit a duplicate key (`uq_lookups_category_name`) during setup because two test files shared one scratch database at the same time.
  - **Rerun on its own: 82/82 passed.** Neither merged package touches GSTIN, and the file passed in the 16:00 integration run.
- Verdict: ready to deploy tomorrow with a measured live import (§9.3).

## 10. Update 30-Nov 09:30-09:45 IST

| Item | Status | Evidence |
|---|---|---|
| 15-minute freeze fix deployed | **VERIFIED (live)** | Backend `p3/base` `fcaf54c` deployed 09:36. Data copy `data-copy-20261130-093554`; previous build `backend\dist-prev-20261130-093554`. **Measured live import (84 s): 300 health checks, 0 errors/timeouts, worst 269 ms, p95 35 ms** (before: 10-12 s timeouts and a freeze of about 90 s). Import result unchanged (11 new rows; 259 rejected / 244 conflicts as usual). |
| Import interval restored to 15 minutes | **DONE** | 09:38 (audit #13131). The temporary 60-minute mitigation is over. |
| 96 unsupported PO↔indent links reverted | **VERIFIED (live)** | Verified backup #2121 first. Dry run: 96 to apply, 0 drifted, 0 invalid. Applied as run `RELINK-2026-11-30-9d0d19b8`: 96 audited changes (54 removed, 20 restored, 22 quantities restored). A re-check reports 96 already done. Pending quantity on the affected lines is back to 44,114. The 36 proven links were kept. **The 50 uncertain links are unchanged (your decision).** |
| Production integrity | **OK** | Unchanged overnight. Antigravity was not running this morning. Build files re-set to read-only. |
