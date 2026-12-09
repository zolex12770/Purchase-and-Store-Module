# Purchase & Store ERP — Deployment Ownership (READ BEFORE BUILDING OR RESTARTING)

**Decision (owner, 29-Nov-2026):** there is ONE controlled deployment owner and ONE deployment procedure for
the Purchase & Store app (pm2 `zolex-purchase-backend` on port 4001, `zolex-purchase-frontend` on port 8080).
No other tool, IDE agent or script may build into, copy into, or restart these apps without the owner's explicit
authorization for that specific deployment.

## Why

The live server runs **directly from this folder's `backend\dist` and `frontend\dist`**. On 28-Nov 18:03 and
29-Nov 13:19 IST another tool built the old source of this folder "in place". Each time the live system lost
verified fixes: document search, 2FA, user-wise rights, the Requisition-sheet fix and the 37 reports. It also
ran test transactions on live data (indents ZI/SS/1105-1125, POs Z/SS/01245-01269, GRNs ZG/SS/1570-1571) and
re-linked POs to indents across 208 indents.

## Current known-good production (reference)

| | |
|---|---|
| Backend (live) | branch `p16/z01271` commit `1806038` (= 47cbbae + migration 149 only; compiled code identical to ac2243f), schema 149 (149_z_ss_01271_renumber applied at start-up 7-Dec 15:09 IST: owner decision 7-Dec, the Google Sheet's PO keeps Z/SS/01271 = ZI/SS/1125 / TRLY004 / AUTOMOTIVE MACHINERY MANUFACTURER; the ERP's PO #6291 (SHREE GANESH PRINTERS, GRN ZG/SS/1590) renumbered **Z/SS/01301**, remarks "Formerly Z/SS/01271", audit row by "migration 149", FMS write-back suppressed so the store GRN register keeps its rows), deployed by deploy-backend.ps1 after a CLI app backup (zolex-backup-2026-12-07T09-36-36-167Z.json, checksum-verified) and a verified data copy (`.claude\deploy-staged-20261207\verify-copy-149.mjs`: VERIFY OK, counts and quantity sums unchanged, sync rehearsal imports the sheet row, clean rollback to 148, re-apply, rollback refused after the import). `backend\dist` re-set read-only (647 files). Rollback: stop the backend, run `node .claude\worktrees\p10-integ\deploy\windows\run-sql-file.mjs C:\Users\Saurabh.kumar\ZolexERP\data .claude\worktrees\p10-integ\deploy\windows\rollback-149.sql` (REFUSES once the sheet's Z/SS/01271 has been imported, i.e. after the first sync: then restore the pre-149 data copy `ZolexERP\backups\data-copy-20261207-150702`), then `rollback-backend.ps1` to `backend\dist-prev-20261207-150702` (= ac2243f) |
| Previous (5-Dec 16:33) | Backend (was live) branch `p13/urs` commit `ac2243f` (= 9b8aee0 + URS / machine per line / URS register / item-edit fixes), schema 148 (148_urs_and_machine applied at start-up 5-Dec 16:33 IST), deployed by deploy-backend.ps1 after a CLI app backup (zolex-backup-2026-12-05T11-01-33-635Z.json, checksum-verified) and a verified data copy (`.claude\deploy-staged-20261205\verify-copy-148.mjs`: counts and quantity sums unchanged, urs_forms empty, rule ON, rollback refused while a URS / line machine exists, clean rollback to 147, re-apply). Rollback: stop the backend, run `node .claude\worktrees\p10-integ\deploy\windows\run-sql-file.mjs C:\Users\Saurabh.kumar\ZolexERP\data .claude\worktrees\p10-integ\deploy\windows\rollback-148.sql` (REFUSES once any URS, line machine or URS print exists: then restore the pre-148 data copy `ZolexERP\backups\data-copy-20261205-163158`), then `rollback-backend.ps1` to `backend\dist-prev-20261205-163158` (= 9b8aee0) |
| Frontend (live) | `p13/urs` `47cbbae` build (Edit PO: add / remove lines, merge pending indents), entry `assets/index-CZvpahTE.js`, deployed 5-Dec 17:26 IST additively; rollback `frontend\dist-prev-20261205-172622` (= 4a8f099, entry `index-BIFlH7xm.js`), earlier `frontend\dist-prev-20261205-164218` (= ac2243f, entry `index-DZ9YWQHi.js`) or `frontend\dist-prev-20261205-163406` (= 9b8aee0, entry `index-jbwS7Unw.js`) |
| Previous (5-Dec 14:38) | Backend (was live) branch `p12/acc` commit `9b8aee0` (= 295df30 + Part 2 "edit after approval"), schema 147 (migration 147_document_amend applied at start-up 5-Dec 14:38 IST), deployed 5-Dec 14:38 IST by deploy-backend.ps1 after a CLI app backup (zolex-backup-2026-12-05T08-58-32-614Z.json, checksum-verified) and a verified data copy (`.claude\deploy-staged-20261205\verify-copy-147.mjs`: 147 applied on that exact copy with counts and quantity sums unchanged, rights granted, rollback refused while a GRN line is voided, clean rollback to 146, re-apply). Rollback: stop the backend, run `node .claude\worktrees\p10-integ\deploy\windows\run-sql-file.mjs C:\Users\Saurabh.kumar\ZolexERP\data .claude\worktrees\p10-integ\deploy\windows\rollback-147.sql` (REFUSES once any GRN line has been removed by an amendment: then restore the pre-147 data copy instead), then `rollback-backend.ps1` to `backend\dist-prev-20261205-143808` (= 295df30). Pre-migration data copy `ZolexERP\backups\data-copy-20261205-143808` |
| Frontend (was live) | branch `p12/acc` `9b8aee0` build, entry `assets/index-jbwS7Unw.js`, deployed 5-Dec 14:39 IST additively; rollback `frontend\dist-prev-20261205-143858` (= 295df30, entry `index-dkFVPWSv.js`) |
| STAGED | nothing staged (7-Dec 15:10 IST). Note: JSON app backups (CLI or UI) do NOT restore on either build ("Indent ZI/TM/0132 line 1 would be ordered 6000 against an approved 3000"); the data-copy folders are the working recovery point |

5-Dec 14:38 deploy (owner "continue pending work", Part 2: edit after approval): migration 147 adds the rights
indent.adjust / po.adjust / grn.adjust (granted to SUPER_ADMIN, system.admin holders and holders of indent.approve /
po.edit / grn.approve) and voided GRN lines (grn_lines.voided_at / voided_by / void_reason). Approved indents are
amended with a reason (raised or new lines decided again, unchanged lines keep their decision, lines a PO draws on keep
item, unit and the PO quantity). Issued POs stay editable with po.edit; COMPLETED POs need po.adjust and a reason; a
value change on a received line asks for confirmation (409 RECEIVED_VALUE_CONFIRMATION_REQUIRED); received PO lines
cannot be removed (short-close them). A posted GRN line is removed only by voiding it (grn.adjust + confirmation +
reason): stock goes back through the ledger, PO pending is restored, its QC inspection is cancelled; a lot with issues
keeps what was issued. Every amendment writes an AMEND audit row with old and new values and a document_history reason.
Sync never re-links or re-imports a voided line; a sheet row for it is reported as GRN_LINE_REMOVED_IN_ERP (nothing
changed).

5-Dec 11:48 deploy (owner P0 "data recovery & 100% accuracy" + "continue pending work"): migration 146 gives indents, POs
and GRNs an Indent Type category from evidence only (number series, legacy alias, the PO's indents / the GRN's PO, every
item's Item Master type), logged per document in `indent_type_fill_log`; unlinks GRN ZG/SM/0005 from Z/SM/00039 (the
store register names a FY 2025-26 PO). The ERP's own indents and POs of FY 2026-27 are appended to the Sync sheet's
Purchase Indent / Purchase Order tabs (only rows the writer appended are ever written again; another document under
the same number, e.g. Z/SS/01271, is refused with NUMBER_COLLISION). Pending GRN = open pending qty everywhere (GRN
tiles from `/grn/po-items/totals`, Home card, GRN detail, export, overdue alert). Indent date: today in IST, no future
date. After the deploy every file of `backend\dist` and `frontend\dist` was made read-only again.

4-Dec 11:31 frontend deploy (owner directive "premium UI/UX transformation", frontend only): `deploy-frontend.ps1`
could not rename `frontend\dist` because the live preview (PID 17012) held `assets/inter-latin-ext-wght-normal-DO1Apj_S.woff2`
open; it stopped before changing anything. Deployed additively instead (step 4): full copy of the live build to
`dist-prev-20261204-113156`, 114 new files added, every file of the new build hash-checked, `index.html` switched last,
verified on 127.0.0.1:8080 and 172.16.18.22:8080, read-only re-applied. Tested on a bench copy of production data
(5 roles, every sidebar screen desktop + phone, popups, celebration after real approvals).

17:59 frontend hotfix (owner P0): line ids were time-based and collided for lines added together by the multi-item
picker, so a quantity typed into one line spread to others (reproduced on a bench with the 17:33 build; fixed build
passes 20-line save/reopen/edit test). Also fixed the picker's checkbox double-toggle. Candidates saved with the bug:
indent ZI/SS/1127 and PO Z/SS/01271 (ST0465/66/67 all qty 5) — owner to confirm.

17:33 deploy (`41c5821`, migration 076): Indent Type dropdown = Supporting Master list. SUPERSEDED by the owner the same
evening: Item Master column L is the authoritative Indent Type source (work in progress).

16:45 deploy (`c4aff11`, backup #2286, rollback `dist-prev-20261201-164507`): HOD/Admin/Super Admin may approve their own
requisition.

16:45 deploy (owner, second instruction of 1-Dec): an HOD (HOD role or designated department HOD), an Admin
(system.admin) or a Super Admin may approve / reject / return their OWN requisition; anyone else needs another
approver. Admins count as approvers. Self-decisions are audited with `selfDecision: true`.

16:16 deploy (`5fb1884`, rollback `dist-prev-20261201-161542`, backup #2253) added migration 074 (setting `requisition.restrict_zero_stock`, ON by default; DB triggers refuse
requisition lines/submits with Live Available Stock <= 0; Admin toggle under Settings -> Inventory Controls) and
075 (`requisition_approvals.actor_name/actor_employee_id/actor_basis`). Approval rule: any HOD (HOD role, designated
department HOD, Super Admin, or explicit user grant of requisition.approve) decides any department's requisition;
nobody decided their own (superseded at 16:45, see above). Production HOD role untouched (25 users / 14 permissions).

Earlier the same day: 11:42 IST = `098b3c9` (schema 073), rollback `backend\dist-prev-20261201-114223`, data copy
`data-copy-20261201-114223` (backup #2220). 10:24 IST = `cfc2732` (migration 072); rollback `backend\dist-prev-20261201-102214`
(= p3/base b8e113f, deployed by another tool 30-Nov 16:40), data copy `data-copy-20261201-102214`.

## The only deployment procedure

1. Build in the release worktree, never in this folder. Backend: `npx tsc -p tsconfig.json --outDir dist-deploy`,
   then copy `src\db\migrations` and `src\assets` into it. Frontend: `npm run build`.
2. Run the targeted and full test suites on a copy of production data. Never run against `ZolexERP\data`.
3. Backend: copy the build to `backend\dist-next`, then run `deploy\windows\deploy-backend.ps1 -Migration <newest>
   -VerifyCommand ...`. It waits for a quiet moment, stops only the Purchase backend, makes and checks a
   physical copy of the database, swaps the build, starts it, and rolls back automatically if it does not
   become healthy.
4. Frontend: additive copy (old hashed assets stay, new ones are added, `index.html` switches last), with
   automatic rollback if 8080 serves the wrong entry.
5. Smoke-test production. Re-apply the read-only protection (below). Re-arm the production watch.

## Guards installed (29-Nov 16:30 IST)

- `npm run build` in this folder's `backend` or `frontend`, and `npm run dev` in `backend`, are **refused** by
  `deploy\windows\refuse-in-place-build.cjs` (`prebuild` / `predev`). `npm run dev` here would also open the
  LIVE database next to production, which is what corrupted it on 25-Oct. Owner emergency override:
  `set ZOLEX_ALLOW_INPLACE_BUILD=1` for that one command.
- Every file in `backend\dist` and `frontend\dist` is **read-only**, so an in-place `tsc` / `vite build` fails
  instead of overwriting the live build. The deployment procedure swaps whole folders, so it is unaffected.
- A production watch alerts the deployment owner if `backend\dist`, `frontend\dist` or the pm2 process IDs change.

## Other services on this machine

Sales (4100), Planning (4200) and Production (5200) are **not** part of this procedure and must not be touched by it.
