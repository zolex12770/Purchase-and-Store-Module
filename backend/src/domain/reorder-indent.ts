/**
 * Automatic Reorder Level Indent Generation Engine (with Indent Type-wise Merging).
 *
 * Business rules:
 *  - Evaluates active, non-deleted items where `reorder_level > 0`.
 *  - Condition: Available Live Stock (`live_stock_qty - requisition_allocated`) <= `reorder_level`.
 *  - `reorder_level = 0` or `NULL` or `is_active = FALSE` NEVER generates an indent.
 *  - Pipeline subtraction: counts open non-auto / already-approved Indent pending qty +
 *    open receivable PO pending qty (`pending_grn_qty`) so incoming stock is never double-ordered.
 *  - Suggested Indent Qty:
 *      1) `max_stock - effectiveAvailable` when `max_stock > 0`
 *      2) `reorder_qty` when `max_stock` not configured and `reorder_qty > 0`
 *      3) `min_stock - effectiveAvailable` when `min_stock > 0`
 *      4) Otherwise flags item in `auto_indents` as `NEEDS_CONFIG` (never invents an arbitrary qty).
 *  - Items missing `indent_type_id` are also flagged as `NEEDS_CONFIG` (never untyped).
 *  - Merges all eligible items of the same `indent_type_id` into ONE common
 *    `purchase_indent_headers` row with `indent_source = 'AUTO_REORDER'`, `status = 'PENDING_APPROVAL'`
 *    (or updates an existing modifiable open `AUTO_REORDER` indent of that `indent_type_id`).
 *  - Preserves all MANUAL indents untouched and serializes concurrent runs via Postgres advisory lock.
 */
import { env } from '../config/env.js';
import { logger } from '../core/logger.js';
import { query, txQuery, txQueryOne, withTransaction, type Queryable } from '../db/index.js';
import { nextDocumentNumber, dateStamp, timeStamp } from './numbering.js';
import { dec, toQty, toRate, parseNumericInput } from './money.js';
import { isIntegerUom } from './uom.js';
import { auditIn, SYSTEM_ACTOR } from '../core/audit.js';
import { kickWriteback } from '../modules/sheet-writeback/worker.js';
import {
  classifyAndUpdateImportedItems,
  fetchImportedMasterCodesFromSheet,
  syncImportedItemsColXToSheet,
} from './imported-items-classifier.js';
import { invalidateItemCache } from '../core/cache.js';

export type ReorderTriggerEvent =
  | 'GRN_COMPLETE'
  | 'GRN_CANCEL'
  | 'MATERIAL_ISSUE'
  | 'MATERIAL_ISSUE_REVERSAL'
  | 'LOSS_DESTROY'
  | 'LOSS_DESTROY_REVERSAL'
  | 'STOCK_ADJUSTMENT'
  | 'REORDER_LEVEL_CHANGE'
  | 'SHEET_SYNC'
  | 'SCHEDULED_RECON'
  | 'MANUAL_SCAN'
  | 'MANUAL_RECONCILIATION';

interface CandidateItemRow {
  item_id: number;
  item_code: string;
  item_name: string | null;
  item_description: string;
  item_specification: string | null;
  uom_id: number | null;
  uom_code: string | null;
  indent_type_id: number | null;
  indent_type_name: string | null;
  department_id: number | null;
  department_name: string | null;
  cost_centre_id: number | null;
  cost_centre_name: string | null;
  standard_rate: string | null;
  live_stock_qty: string;
  allocated_stock: string;
  min_stock: string | null;
  max_stock: string | null;
  reorder_level: string;
  reorder_qty: string | null;
  external_indent_qty: string;
  pending_po_qty: string;
}

export interface EligibleReorderItem {
  itemId: number;
  itemCode: string;
  itemDescription: string;
  indentTypeId: number;
  indentTypeName: string;
  availableStock: number;
  reorderLevel: number;
  maxStock: number | null;
  pipelineQty: number;
  suggestedQty: string;
  uomId: number | null;
  uomCode: string | null;
  departmentId: number | null;
  costCentreId: number | null;
  standardRate: string | null;
  itemSpecification: string;
}

export interface FlaggedReorderItem {
  itemId: number;
  itemCode: string;
  availableStock: number;
  reorderLevel: number;
  configIssue: string;
}

export interface CreatedAutoIndentSummary {
  indentId: number;
  indentNo: string;
  indentTypeId: number;
  indentTypeName: string;
  itemCount: number;
  itemCodes: string[];
  action: 'CREATED' | 'MERGED_INTO_EXISTING';
}

export interface ReorderCheckResult {
  triggerEvent: ReorderTriggerEvent;
  evaluatedCount: number;
  eligibleCount: number;
  flaggedCount: number;
  createdIndents: CreatedAutoIndentSummary[];
  updatedLinesCount: number;
  flaggedItems: FlaggedReorderItem[];
}

function formatReplenishQty(raw: number, uomCode: string | null): string {
  if (raw <= 0) return '0';
  if (isIntegerUom(uomCode)) {
    return String(Math.ceil(raw));
  }
  return toQty(dec(raw));
}

async function upsertConfigFlag(
  tx: Queryable,
  item: CandidateItemRow,
  availableStock: number,
  configIssue: string,
): Promise<void> {
  const existing = await txQueryOne<{ id: number }>(
    tx,
    `SELECT id FROM auto_indents WHERE item_id = $1 AND status = 'NEEDS_CONFIG' ORDER BY id DESC LIMIT 1`,
    [item.item_id],
  );
  if (existing) {
    await tx.query(
      `UPDATE auto_indents
          SET eligible_stock = $2,
              reorder_level = $3,
              min_stock = $4,
              max_stock = $5,
              indent_type_id = $6,
              indent_type_name = $7,
              config_issue = $8,
              reason = $8,
              updated_at = now()
        WHERE id = $1`,
      [
        existing.id,
        toQty(availableStock),
        toQty(item.reorder_level),
        toQty(item.min_stock ?? 0),
        item.max_stock != null ? toQty(item.max_stock) : null,
        item.indent_type_id,
        item.indent_type_name ?? '',
        configIssue,
      ],
    );
    return;
  }

  await tx.query(
    `INSERT INTO auto_indents
       (item_id, item_code, item_name, eligible_stock, min_stock, max_stock,
        reorder_level, suggested_qty, uom_id, uom_code, department_id, department_name,
        cost_centre_id, cost_centre_name, indent_type_id, indent_type_name,
        reason, config_issue, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16,'NEEDS_CONFIG')`,
    [
      item.item_id,
      item.item_code,
      item.item_name || item.item_description,
      toQty(availableStock),
      toQty(item.min_stock ?? 0),
      item.max_stock != null ? toQty(item.max_stock) : null,
      toQty(item.reorder_level),
      item.uom_id,
      item.uom_code ?? '',
      item.department_id,
      item.department_name ?? '',
      item.cost_centre_id,
      item.cost_centre_name ?? '',
      item.indent_type_id,
      item.indent_type_name ?? '',
      configIssue,
    ],
  );
}

/**
 * Evaluates active items with `reorder_level > 0`, flags missing configuration cleanly,
 * computes net replenishment quantity, and merges eligible items per `indent_type_id` into
 * common `AUTO REORDER INDENT` records (updating existing modifiable auto-reorder indents
 * rather than creating duplicates).
 */
export async function runReorderIndentCheck(opts: {
  itemIds?: number[];
  triggerEvent?: ReorderTriggerEvent;
  triggeredByUserId?: number | null;
} = {}): Promise<ReorderCheckResult> {
  const triggerEvent = opts.triggerEvent ?? 'MANUAL_SCAN';
  const itemFilterIds = opts.itemIds?.filter((n) => Number.isInteger(n) && n > 0);
  const when = new Date();
  const indentDate = dateStamp(when);
  const indentTime = timeStamp(when);

  const result = await withTransaction(async (tx) => {
    // Serialize all concurrent reorder checks cleanly across transactions.
    await tx.query('SELECT pg_advisory_xact_lock(918273645)');

    const filterClause = itemFilterIds && itemFilterIds.length > 0 ? 'AND i.id = ANY($1::bigint[])' : '';
    const filterParams = itemFilterIds && itemFilterIds.length > 0 ? [itemFilterIds] : [];

    // Lock candidate item rows deterministically first so concurrent GRN/issue commits settle cleanly.
    await txQuery(
      tx,
      `SELECT id FROM items i
        WHERE i.deleted_at IS NULL AND i.is_active = TRUE AND COALESCE(i.reorder_level, 0) > 0
          ${filterClause}
        ORDER BY i.id FOR UPDATE`,
      filterParams,
    );

    const candidates = await txQuery<CandidateItemRow>(
      tx,
      `SELECT i.id AS item_id,
              i.item_code,
              i.item_name,
              i.item_description,
              i.item_specification,
              i.uom_id,
              u.code AS uom_code,
              i.indent_type_id,
              it.name AS indent_type_name,
              i.department_id,
              d.name AS department_name,
              i.cost_centre_id,
              cc.name AS cost_centre_name,
              i.standard_rate,
              COALESCE(i.live_stock_qty, 0) AS live_stock_qty,
              COALESCE(req.allocated_qty, 0) AS allocated_stock,
              i.min_stock,
              i.max_stock,
              i.reorder_level,
              i.reorder_qty,
              COALESCE(ind.external_indent_qty, 0) AS external_indent_qty,
              COALESCE(po.pending_po_qty, 0) AS pending_po_qty
         FROM items i
         LEFT JOIN lookups u  ON u.id  = i.uom_id
         LEFT JOIN lookups it ON it.id = i.indent_type_id
         LEFT JOIN lookups d  ON d.id  = i.department_id
         LEFT JOIN lookups cc ON cc.id = i.cost_centre_id
         LEFT JOIN (
           SELECT rl.item_id,
                  SUM(CASE WHEN rl.short_closed_at IS NOT NULL THEN 0
                           ELSE GREATEST(0, rl.requested_qty - COALESCE(vb.issued_qty, 0)) END) AS allocated_qty
             FROM requisition_lines rl
             JOIN requisition_headers rh ON rh.id = rl.requisition_id
             JOIN v_requisition_line_balance vb ON vb.requisition_line_id = rl.id
            WHERE rh.status IN ('PENDING_APPROVAL', 'APPROVED', 'PARTIALLY_ISSUED')
            GROUP BY rl.item_id
         ) req ON req.item_id = i.id
         LEFT JOIN (
           -- Open manual indents, approved auto-indents, or any indent lines already carrying PO demand.
           -- Unapproved modifiable AUTO_REORDER indents are inspected separately below for in-place updates.
           SELECT vl.item_id,
                  SUM(vl.open_pending_qty) AS external_indent_qty
             FROM v_indent_line_balance vl
             JOIN purchase_indent_headers ph ON ph.id = vl.indent_id
             JOIN purchase_indent_lines pl ON pl.id = vl.indent_line_id
            WHERE ph.status IN ('PENDING_APPROVAL', 'APPROVED')
              AND vl.open_pending_qty > 0
              AND NOT (
                ph.indent_source = 'AUTO_REORDER'
                AND ph.status = 'PENDING_APPROVAL'
                AND pl.approval_status IS NULL
                AND vl.ordered_qty = 0
              )
            GROUP BY vl.item_id
         ) ind ON ind.item_id = i.id
         LEFT JOIN (
           SELECT item_id, SUM(pending_grn_qty) AS pending_po_qty
             FROM v_po_line_balance
            WHERE is_receivable = TRUE
            GROUP BY item_id
         ) po ON po.item_id = i.id
        WHERE i.deleted_at IS NULL
          AND i.is_active = TRUE
          AND COALESCE(i.reorder_level, 0) > 0
          ${filterClause}
        ORDER BY i.indent_type_id NULLS LAST, i.item_code ASC`,
      filterParams,
    );

    const eligibleByType = new Map<number, EligibleReorderItem[]>();
    const flaggedItems: FlaggedReorderItem[] = [];
    const clearedItemIds: number[] = [];

    for (const item of candidates) {
      const available = Math.max(0, Number(item.live_stock_qty) - Number(item.allocated_stock));
      const reorderLevel = Number(item.reorder_level);
      if (available > reorderLevel) {
        clearedItemIds.push(Number(item.item_id));
        continue;
      }

      const pipeline = Number(item.external_indent_qty) + Number(item.pending_po_qty);
      const effectiveAvailable = available + pipeline;

      // Do not generate an Indent when open manual/approved indents or incoming POs already cover Reorder Level
      if (effectiveAvailable > reorderLevel) {
        clearedItemIds.push(Number(item.item_id));
        continue;
      }

      if (!item.indent_type_id) {
        const issue = 'Missing Indent Type configuration';
        await upsertConfigFlag(tx, item, available, issue);
        flaggedItems.push({
          itemId: Number(item.item_id),
          itemCode: item.item_code,
          availableStock: available,
          reorderLevel,
          configIssue: issue,
        });
        continue;
      }

      const maxStock = item.max_stock != null && Number(item.max_stock) > 0 ? Number(item.max_stock) : null;
      const reorderQty = item.reorder_qty != null && Number(item.reorder_qty) > 0 ? Number(item.reorder_qty) : null;
      const minStock = item.min_stock != null && Number(item.min_stock) > 0 ? Number(item.min_stock) : null;

      let rawNeeded = 0;
      if (maxStock != null) {
        rawNeeded = maxStock - effectiveAvailable;
      } else if (reorderQty != null) {
        rawNeeded = reorderQty;
      } else if (minStock != null) {
        rawNeeded = Math.max(minStock, reorderLevel) - effectiveAvailable;
      } else {
        const issue = 'Missing Max Stock / Replenishment Qty configuration';
        await upsertConfigFlag(tx, item, available, issue);
        flaggedItems.push({
          itemId: Number(item.item_id),
          itemCode: item.item_code,
          availableStock: available,
          reorderLevel,
          configIssue: issue,
        });
        continue;
      }

      const qtyStr = formatReplenishQty(rawNeeded, item.uom_code);
      if (Number(qtyStr) <= 0) {
        clearedItemIds.push(Number(item.item_id));
        continue;
      }

      clearedItemIds.push(Number(item.item_id));
      const tId = Number(item.indent_type_id);
      const bucket = eligibleByType.get(tId) ?? [];
      bucket.push({
        itemId: Number(item.item_id),
        itemCode: item.item_code,
        itemDescription: item.item_description || item.item_name || item.item_code,
        indentTypeId: tId,
        indentTypeName: item.indent_type_name || `Type #${tId}`,
        availableStock: available,
        reorderLevel,
        maxStock,
        pipelineQty: pipeline,
        suggestedQty: qtyStr,
        uomId: item.uom_id,
        uomCode: item.uom_code,
        departmentId: item.department_id,
        costCentreId: item.cost_centre_id,
        standardRate: item.standard_rate,
        itemSpecification: item.item_specification ?? '',
      });
      eligibleByType.set(tId, bucket);
    }

    if (clearedItemIds.length > 0) {
      await tx.query(
        `UPDATE auto_indents
            SET status = 'REJECTED',
                rejection_reason = 'Resolved automatically (covered or configured)',
                updated_at = now()
          WHERE item_id = ANY($1::bigint[]) AND status = 'NEEDS_CONFIG'`,
        [clearedItemIds],
      );
    }

    const createdIndents: CreatedAutoIndentSummary[] = [];
    let updatedLinesCount = 0;

    for (const [indentTypeId, groupItems] of eligibleByType.entries()) {
      // Find existing open unapproved AUTO_REORDER indent of the exact same Indent Type (no POs/line decisions yet)
      const existingAuto = await txQueryOne<{ id: number; indent_no: string; status: string }>(
        tx,
        `SELECT h.id, h.indent_no, h.status
           FROM purchase_indent_headers h
          WHERE h.indent_source = 'AUTO_REORDER'
            AND h.indent_type_id = $1
            AND h.status IN ('DRAFT', 'PENDING_APPROVAL')
            AND NOT EXISTS (
              SELECT 1 FROM purchase_indent_lines l
              LEFT JOIN v_indent_line_balance v ON v.indent_line_id = l.id
              WHERE l.indent_id = h.id
                AND (COALESCE(v.ordered_qty, 0) > 0 OR l.approval_status IS NOT NULL)
            )
          ORDER BY h.id DESC
          LIMIT 1
          FOR UPDATE OF h`,
        [indentTypeId],
      );

      const indentTypeName = groupItems[0]!.indentTypeName;

      if (existingAuto) {
        const existingLines = await txQuery<{ id: number; line_no: number; item_id: number; indent_qty: string }>(
          tx,
          `SELECT id, line_no, item_id, indent_qty FROM purchase_indent_lines WHERE indent_id = $1 ORDER BY line_no`,
          [existingAuto.id],
        );
        const lineByItem = new Map(existingLines.map((l) => [Number(l.item_id), l]));
        let nextLineNo = existingLines.reduce((m, l) => Math.max(m, Number(l.line_no)), 0) + 1;
        let touchedThisHeader = false;
        const mergedCodes: string[] = [];

        for (const gi of groupItems) {
          const curLine = lineByItem.get(gi.itemId);
          if (curLine) {
            if (!dec(curLine.indent_qty).eq(dec(gi.suggestedQty))) {
              await tx.query(
                `UPDATE purchase_indent_lines
                    SET indent_qty = $2,
                        trigger_available_stock = $3,
                        trigger_reorder_level = $4,
                        trigger_max_stock = $5,
                        trigger_pipeline_qty = $6,
                        trigger_reason = $7,
                        auto_generated_at = now(),
                        updated_at = now()
                  WHERE id = $1`,
                [
                  curLine.id,
                  gi.suggestedQty,
                  toQty(gi.availableStock),
                  toQty(gi.reorderLevel),
                  gi.maxStock != null ? toQty(gi.maxStock) : null,
                  toQty(gi.pipelineQty),
                  triggerEvent,
                ],
              );
              updatedLinesCount += 1;
              touchedThisHeader = true;
              mergedCodes.push(gi.itemCode);
            }
          } else {
            await tx.query(
              `INSERT INTO purchase_indent_lines
                 (indent_id, line_no, item_id, item_code, item_description, indent_qty,
                  uom_id, item_specification, department_id, cost_centre_id, estimated_rate,
                  remarks, line_source, trigger_available_stock, trigger_reorder_level,
                  trigger_max_stock, trigger_pipeline_qty, trigger_reason, auto_generated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'AUTO_REORDER',$13,$14,$15,$16,$17,now())`,
              [
                existingAuto.id,
                nextLineNo++,
                gi.itemId,
                gi.itemCode,
                gi.itemDescription,
                gi.suggestedQty,
                gi.uomId,
                gi.itemSpecification,
                gi.departmentId,
                gi.costCentreId,
                gi.standardRate ? toRate(gi.standardRate) : null,
                `Auto Reorder (${triggerEvent})`,
                toQty(gi.availableStock),
                toQty(gi.reorderLevel),
                gi.maxStock != null ? toQty(gi.maxStock) : null,
                toQty(gi.pipelineQty),
                triggerEvent,
              ],
            );
            updatedLinesCount += 1;
            touchedThisHeader = true;
            mergedCodes.push(gi.itemCode);
          }
        }

        if (touchedThisHeader) {
          createdIndents.push({
            indentId: existingAuto.id,
            indentNo: existingAuto.indent_no,
            indentTypeId,
            indentTypeName,
            itemCount: groupItems.length,
            itemCodes: mergedCodes,
            action: 'MERGED_INTO_EXISTING',
          });
        }
        continue;
      }

      // Create ONE merged Indent for this Indent Type
      const indentNo = await nextDocumentNumber(tx, 'INDENT', when, { typeId: indentTypeId });
      const distinctDepts = [...new Set(groupItems.map((g) => g.departmentId).filter((d): d is number => d != null))];
      const headerDeptId = distinctDepts.length === 1 ? distinctDepts[0]! : (distinctDepts[0] ?? null);
      const headerCcId = groupItems.map((g) => g.costCentreId).find((c): c is number => c != null) ?? null;

      const header = await txQueryOne<{ id: number }>(
        tx,
        `INSERT INTO purchase_indent_headers
           (indent_no, indent_date, indent_time, indent_type_id, department_id, cost_centre_id,
            requested_by_user_id, requester_name, status, submitted_at, submitted_by,
            remarks, indent_source, auto_trigger_event, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING_APPROVAL',now(),$7,$9,'AUTO_REORDER',$10,$7)
         RETURNING id`,
        [
          indentNo,
          indentDate,
          indentTime,
          indentTypeId,
          headerDeptId,
          headerCcId,
          opts.triggeredByUserId ?? null,
          'System Auto Reorder',
          `Auto Reorder Indent (${indentTypeName}) — ${groupItems.length} item(s) at/below Reorder Level`,
          triggerEvent,
        ],
      );

      let lineNo = 1;
      for (const gi of groupItems) {
        await tx.query(
          `INSERT INTO purchase_indent_lines
             (indent_id, line_no, item_id, item_code, item_description, indent_qty,
              uom_id, item_specification, department_id, cost_centre_id, estimated_rate,
              remarks, line_source, trigger_available_stock, trigger_reorder_level,
              trigger_max_stock, trigger_pipeline_qty, trigger_reason, auto_generated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'AUTO_REORDER',$13,$14,$15,$16,$17,now())`,
          [
            header!.id,
            lineNo++,
            gi.itemId,
            gi.itemCode,
            gi.itemDescription,
            gi.suggestedQty,
            gi.uomId,
            gi.itemSpecification,
            gi.departmentId ?? headerDeptId,
            gi.costCentreId ?? headerCcId,
            gi.standardRate ? toRate(gi.standardRate) : null,
            `Avail: ${gi.availableStock} <= Reorder Level: ${gi.reorderLevel}`,
            toQty(gi.availableStock),
            toQty(gi.reorderLevel),
            gi.maxStock != null ? toQty(gi.maxStock) : null,
            toQty(gi.pipelineQty),
            triggerEvent,
          ],
        );
      }

      await tx.query(
        `INSERT INTO indent_approvals (indent_id, action, actor_user_id, reason, from_status, to_status)
         VALUES ($1, 'SUBMIT', $2, $3, 'DRAFT', 'PENDING_APPROVAL')`,
        [header!.id, opts.triggeredByUserId ?? null, `AUTO REORDER INDENT (${triggerEvent}) for ${indentTypeName}`],
      );

      await auditIn(tx, {
        actor: opts.triggeredByUserId ? { userId: opts.triggeredByUserId, employeeId: null } : SYSTEM_ACTOR,
        action: 'CREATE',
        entity: 'indent',
        entityId: header!.id,
        entityLabel: indentNo,
        after: {
          indentSource: 'AUTO_REORDER',
          triggerEvent,
          indentTypeId,
          indentTypeName,
          itemCount: groupItems.length,
          itemCodes: groupItems.map((g) => g.itemCode),
        },
        message: `Generated AUTO REORDER INDENT ${indentNo} (${indentTypeName}) with ${groupItems.length} merged line(s).`,
      });

      createdIndents.push({
        indentId: header!.id,
        indentNo,
        indentTypeId,
        indentTypeName,
        itemCount: groupItems.length,
        itemCodes: groupItems.map((g) => g.itemCode),
        action: 'CREATED',
      });
    }

    return {
      triggerEvent,
      evaluatedCount: candidates.length,
      eligibleCount: [...eligibleByType.values()].reduce((s, a) => s + a.length, 0),
      flaggedCount: flaggedItems.length,
      createdIndents,
      updatedLinesCount,
      flaggedItems,
    };
  });

  if (result.createdIndents.length > 0 || result.updatedLinesCount > 0) {
    kickWriteback();
  }
  return result;
}

const queuedItemIds = new Set<number>();
let pendingTrigger: ReorderTriggerEvent = 'MANUAL_SCAN';
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let inFlightCheck = false;
let schedulerInterval: ReturnType<typeof setInterval> | null = null;

/** Non-blocking coalesced trigger fired after stock / item master changes. */
export function kickReorderIndentCheck(triggerEvent: ReorderTriggerEvent, itemIds?: number[], userId?: number | null): void {
  if (env.NODE_ENV === 'test') return;
  pendingTrigger = triggerEvent;
  if (itemIds) {
    for (const id of itemIds) if (Number.isInteger(id) && id > 0) queuedItemIds.add(id);
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    if (inFlightCheck) return;
    inFlightCheck = true;
    const ids = queuedItemIds.size > 0 ? [...queuedItemIds] : undefined;
    const ev = pendingTrigger;
    queuedItemIds.clear();
    void runReorderIndentCheck({ itemIds: ids, triggerEvent: ev, triggeredByUserId: userId })
      .then((res) => {
        if (res.createdIndents.length > 0 || res.updatedLinesCount > 0) {
          logger.info('Auto Reorder Indent pass completed', {
            triggerEvent: res.triggerEvent,
            created: res.createdIndents.map((c) => `${c.indentNo} (${c.indentTypeName}: ${c.itemCount})`),
            updatedLines: res.updatedLinesCount,
          });
        }
      })
      .catch((err) => {
        logger.warn('Auto Reorder Indent pass failed', { error: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        inFlightCheck = false;
      });
  }, 600);
}

async function pullMissingReorderLevelsFromSheet(): Promise<number> {
  try {
    const { googleKeyFile } = await import('../config/google.js');
    const keyFile = googleKeyFile();
    if (!keyFile) return 0;
    const { google } = await import('googleapis');
    const { GoogleAuth } = await import('google-auth-library');
    const auth = new GoogleAuth({ keyFile, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
    const sheets = google.sheets({ version: 'v4', auth: auth as never });
    const sid = env.GOOGLE_SHEET_ID || '1Dyj3Ws9gyR2zOe6p6RafQrKUFyLKIFN5h-3XDe9KD9I';
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: sid,
      range: "'Item Master'!A1:X",
      valueRenderOption: 'UNFORMATTED_VALUE',
    });
    const grid = (res.data.values ?? []) as unknown[][];
    if (grid.length < 2) return 0;
    const hdr = (grid[0] ?? []).map((h) => String(h ?? '').trim().toLowerCase());
    const codeCol = hdr.indexOf('item code');
    const rolCol = hdr.indexOf('reorder level');
    if (codeCol < 0 || rolCol < 0) return 0;

    let updated = 0;
    await withTransaction(async (tx) => {
      await tx.query("SET LOCAL zolex.business_import = 'on'");
      for (let i = 1; i < grid.length; i++) {
        const row = grid[i] ?? [];
        const code = String(row[codeCol] ?? '').trim();
        const rawRol = String(row[rolCol] ?? '').trim();
        if (!code || !rawRol) continue;
        const rol = parseNumericInput(rawRol);
        if (rol == null || Number(rol) <= 0) continue;
        const r = await txQuery<{ id: number }>(
          tx,
          `UPDATE items
              SET reorder_level = $2, updated_at = now()
            WHERE deleted_at IS NULL
              AND upper(trim(item_code)) = upper(trim($1))
              AND COALESCE(reorder_level, 0) = 0
            RETURNING id`,
          [code, rol],
        );
        updated += r.length;
      }
    });
    if (updated > 0) invalidateItemCache();
    return updated;
  } catch (err) {
    logger.warn('Reorder Level boot pull from Item Master sheet skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

async function runStartupBootReconciliation(): Promise<void> {
  try {
    const missingRol = await query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM items WHERE deleted_at IS NULL AND COALESCE(reorder_level, 0) > 0`,
    );
    if (Number(missingRol[0]?.n ?? 0) === 0) {
      const pulled = await pullMissingReorderLevelsFromSheet();
      if (pulled > 0) {
        logger.info(`Boot Reorder Level pull: populated reorder_level for ${pulled} item(s) from Item Master Col W`);
      }
    }

    const marker = await query<{ value: unknown }>(
      `SELECT value FROM app_settings WHERE key = 'imported_items.col_x_v2_verified'`,
    );
    const unclassified = await query<{ n: string }>(
      `SELECT COUNT(*)::int AS n FROM items WHERE deleted_at IS NULL AND is_active = TRUE AND imported_source IS NULL`,
    );
    if (marker.length === 0 || Number(unclassified[0]?.n ?? 0) > 0) {
      const importedMap = await fetchImportedMasterCodesFromSheet();
      const cls = await classifyAndUpdateImportedItems({ importedCodesMap: importedMap, applyToDb: true });
      const colX = await syncImportedItemsColXToSheet();
      await query(
        `INSERT INTO app_settings (key, value, description)
         VALUES ('imported_items.col_x_v2_verified', $1::jsonb, 'Imported Items classification and Col X sheet sync marker')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify({ at: new Date().toISOString(), yes: cls.yesCount, no: cls.noCount, verify: cls.ambiguousCount })],
      );
      invalidateItemCache();
      logger.info('Boot Imported Items classification + Col X sync completed', {
        checked: cls.totalActiveChecked,
        importedSheetCodes: importedMap.size,
        yes: cls.yesCount,
        no: cls.noCount,
        verificationRequired: cls.ambiguousCount,
        updatedDb: cls.updatedDbCount,
        colXSync: colX,
      });
    }

    const res = await runReorderIndentCheck({ triggerEvent: 'SCHEDULED_RECON' });
    logger.info('Boot Auto Reorder Indent check completed', {
      evaluated: res.evaluatedCount,
      eligible: res.eligibleCount,
      flaggedNeedsConfig: res.flaggedCount,
      createdGroups: res.createdIndents.map((c) => `${c.indentNo} (${c.indentTypeName}: ${c.itemCount})`),
      updatedLines: res.updatedLinesCount,
    });
  } catch (err) {
    logger.warn('Boot Auto Reorder / Imported reconciliation error', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function startReorderIndentScheduler(): void {
  if (env.NODE_ENV === 'test' || schedulerInterval) return;
  // Boot reconciliation 8s after startup + scheduled safety check every 15 minutes
  setTimeout(() => {
    void runStartupBootReconciliation();
  }, 8_000);
  schedulerInterval = setInterval(() => {
    void runReorderIndentCheck({ triggerEvent: 'SCHEDULED_RECON' }).catch((err) => {
      logger.warn('Scheduled Auto Reorder Indent check failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }, 15 * 60_000);
}

export function stopReorderIndentScheduler(): void {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  if (schedulerInterval) { clearInterval(schedulerInterval); schedulerInterval = null; }
}
