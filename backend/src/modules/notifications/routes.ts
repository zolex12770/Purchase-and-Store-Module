/**
 * Operational Notification System (Requirement 7.8).
 * Manages operational alerts across Purchase, Store, Job Work, QC, and Security.
 */
import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction } from '../../db/index.js';
import { asyncHandler, sendOk, sendPage, idParam } from '../../core/http.js';
import { requireAuth } from '../../auth/middleware.js';
import { NotFoundError } from '../../core/errors.js';

const router = Router();

/** Synchronize live operational threshold alerts into the notifications table */
async function syncOperationalAlerts(): Promise<void> {
  try {
    // 1. Low stock alerts
    const lowStock = await query<{ id: number; item_code: string; item_description: string; live_stock_qty: number; min_stock: number }>(`
      SELECT id, item_code, item_description, live_stock_qty, min_stock
        FROM items
       WHERE is_active = TRUE AND min_stock IS NOT NULL AND min_stock > 0 AND live_stock_qty <= min_stock
       LIMIT 10
    `);
    for (const item of lowStock) {
      await query(
        `INSERT INTO notifications (category, severity, title, message, link, entity_type, entity_id)
         VALUES ('STORE', 'WARNING', $1, $2, '/inventory', 'item', $3)
         ON CONFLICT DO NOTHING`,
        [
          `Low Stock: ${item.item_code}`,
          `Item "${item.item_description}" balance (${item.live_stock_qty}) has fallen below minimum threshold (${item.min_stock}).`,
          String(item.id),
        ],
      );
    }

    // 2. Pending Indent approvals (> 3 days)
    const pendingIndents = await query<{ id: number; indent_no: string; indent_date: string; elapsed: number }>(`
      SELECT id, indent_no, indent_date, (CURRENT_DATE - indent_date)::int AS elapsed
        FROM purchase_indent_headers
       WHERE status = 'PENDING_APPROVAL' AND (CURRENT_DATE - indent_date) >= 3
       LIMIT 10
    `);
    for (const ind of pendingIndents) {
      await query(
        `INSERT INTO notifications (category, severity, title, message, link, entity_type, entity_id, target_role)
         VALUES ('PURCHASE', 'URGENT', $1, $2, '/indents', 'indent', $3, 'PURCHASE_HEAD')
         ON CONFLICT DO NOTHING`,
        [
          `Pending Approval: ${ind.indent_no}`,
          `Indent ${ind.indent_no} has been awaiting approval for ${ind.elapsed} days.`,
          String(ind.id),
        ],
      );
    }

    // 3. Overdue PO deliveries (p12: issued = OPEN / PARTIALLY_RECEIVED open lines, open_pending_qty; there is no 'ISSUED' status)
    const overduePos = await query<{ po_id: number; po_no: string; supplier_name: string; pending_amount: number }>(`
      SELECT v.po_id, v.po_no, s.supplier_name, SUM(v.open_pending_amount) AS pending_amount
        FROM v_po_line_balance v
        JOIN suppliers s ON s.id = v.supplier_id
       WHERE v.open_pending_qty > 0
         AND v.delivery_date IS NOT NULL AND v.delivery_date < CURRENT_DATE
       GROUP BY v.po_id, v.po_no, s.supplier_name
       LIMIT 10
    `);
    for (const po of overduePos) {
      await query(
        `INSERT INTO notifications (category, severity, title, message, link, entity_type, entity_id)
         VALUES ('PURCHASE', 'URGENT', $1, $2, '/purchase-orders/pending?overdue=true', 'po', $3)
         ON CONFLICT DO NOTHING`,
        [
          `Overdue Delivery: ${po.po_no}`,
          `Purchase order ${po.po_no} from ${po.supplier_name} is overdue for delivery.`,
          String(po.po_id),
        ],
      );
    }

    // 4. Overdue Job Work (> 15 days)
    const overdueJw = await query<{ challan_no: string; vendor_name: string; elapsed_days: number; pending_qty: number }>(`
      SELECT challan_no, vendor_name, elapsed_days, pending_qty
        FROM v_jw_conversion_balance
       WHERE computed_status IN ('Open', 'Partially Received') AND elapsed_days > 15
       LIMIT 10
    `);
    for (const jw of overdueJw) {
      await query(
        `INSERT INTO notifications (category, severity, title, message, link, entity_type, entity_id)
         VALUES ('JOB_WORK', 'WARNING', $1, $2, '/job-work?tab=conversion', 'job_work', $3)
         ON CONFLICT DO NOTHING`,
        [
          `Overdue Job Work: ${jw.challan_no}`,
          `Challan ${jw.challan_no} (${jw.vendor_name}) has ${jw.pending_qty} Kg pending return for ${jw.elapsed_days} days.`,
          jw.challan_no,
        ],
      );
    }

    // 5. Statutory Annexure-II overdue (> 180 days)
    const overdueAnn = await query<{ challan_no: string; vendor_name: string; elapsed_days: number }>(`
      SELECT challan_no, vendor_name, elapsed_days
        FROM v_jw_conversion_balance
       WHERE pending_qty > 0 AND elapsed_days > 180
       LIMIT 5
    `);
    for (const ann of overdueAnn) {
      await query(
        `INSERT INTO notifications (category, severity, title, message, link, entity_type, entity_id)
         VALUES ('JOB_WORK', 'CRITICAL', $1, $2, '/job-work?tab=annexure-ii', 'annexure_ii', $3)
         ON CONFLICT DO NOTHING`,
        [
          `Statutory Rule 45/55 Overdue: ${ann.challan_no}`,
          `Challan ${ann.challan_no} (${ann.vendor_name}) has exceeded 180 days without complete material return.`,
          ann.challan_no,
        ],
      );
    }
  } catch {
    // Background alert sync is non-blocking
  }
}

/* ── GET /notifications — list with filtering and pagination ─────────────────── */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Run threshold alert sync periodically
    await syncOperationalAlerts();

    const q = req.query;
    const page = Math.max(1, Number(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['1=1'];
    const params: any[] = [];

    // Filter by specific user or public notifications
    params.push(req.user!.id);
    conditions.push(`(target_user_id IS NULL OR target_user_id = $${params.length})`);

    if (q.category && typeof q.category === 'string') {
      params.push(q.category.toUpperCase());
      conditions.push(`category = $${params.length}`);
    }

    if (q.severity && typeof q.severity === 'string') {
      params.push(q.severity.toUpperCase());
      conditions.push(`severity = $${params.length}`);
    }

    if (q.isRead !== undefined && q.isRead !== '') {
      params.push(q.isRead === 'true');
      conditions.push(`is_read = $${params.length}`);
    }

    if (q.dateFrom && typeof q.dateFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.dateFrom)) {
      params.push(q.dateFrom);
      conditions.push(`created_at >= ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    }

    if (q.dateTo && typeof q.dateTo === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.dateTo)) {
      params.push(q.dateTo);
      conditions.push(`created_at < (($${params.length}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
    }

    if (q.search && typeof q.search === 'string') {
      params.push(`%${q.search.toLowerCase()}%`);
      const pIdx = params.length;
      conditions.push(`(lower(title) LIKE $${pIdx} OR lower(message) LIKE $${pIdx})`);
    }

    const where = conditions.join(' AND ');

    const countRes = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM notifications WHERE ${where}`,
      params,
    );
    const total = countRes[0]?.count || 0;

    const NOTIF_SORT: Record<string, string> = {
      createdAt: 'created_at',
      severity: 'severity',
      category: 'category',
      isRead: 'is_read',
    };
    const sortCol = typeof q.sortBy === 'string' && NOTIF_SORT[q.sortBy] ? NOTIF_SORT[q.sortBy] : null;
    const sortDir = q.sortDir === 'asc' ? 'ASC' : 'DESC';
    const orderSql = sortCol ? `${sortCol} ${sortDir}, created_at DESC` : 'is_read ASC, created_at DESC';

    const rows = await query(
      `SELECT id, category, severity, title, message, link, entity_type, entity_id, is_read, read_at, created_at
         FROM notifications
        WHERE ${where}
        ORDER BY ${orderSql}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset],
    );

    sendPage(res, rows, total, page, pageSize);
  }),
);

/* ── GET /notifications/unread-count ────────────────────────────────────────── */
router.get(
  '/unread-count',
  requireAuth,
  asyncHandler(async (req, res) => {
    const userId = req.user!.id;
    const unread = await queryOne<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM notifications
        WHERE is_read = FALSE AND (target_user_id IS NULL OR target_user_id = $1)`,
      [userId],
    );

    const categories = await query<{ category: string; count: number }>(
      `SELECT category, COUNT(*)::int AS count
         FROM notifications
        WHERE is_read = FALSE AND (target_user_id IS NULL OR target_user_id = $1)
        GROUP BY category`,
      [userId],
    );

    const categoryMap: Record<string, number> = {};
    for (const c of categories) {
      categoryMap[c.category] = c.count;
    }

    sendOk(res, {
      unreadCount: unread?.count || 0,
      categories: categoryMap,
    });
  }),
);

/* ── POST /notifications/:id/read ───────────────────────────────────────────── */
router.post(
  '/:id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const id = idParam(req);
    const notif = await queryOne('SELECT id FROM notifications WHERE id = $1', [id]);
    if (!notif) throw NotFoundError('Notification');

    await query('UPDATE notifications SET is_read = TRUE, read_at = now() WHERE id = $1', [id]);
    sendOk(res, { success: true, message: 'Notification marked as read.' });
  }),
);

/* ── POST /notifications/read-all & /notifications/mark-all-read ─────────────── */
const markAllReadHandler = asyncHandler(async (req, res) => {
  const { category } = req.body || {};
  const userId = req.user!.id;

  if (category) {
    await query(
      `UPDATE notifications
          SET is_read = TRUE, read_at = now()
        WHERE is_read = FALSE AND category = $1 AND (target_user_id IS NULL OR target_user_id = $2)`,
      [String(category).toUpperCase(), userId],
    );
  } else {
    await query(
      `UPDATE notifications
          SET is_read = TRUE, read_at = now()
        WHERE is_read = FALSE AND (target_user_id IS NULL OR target_user_id = $1)`,
      [userId],
    );
  }

  sendOk(res, { success: true, message: 'All notifications marked as read.' });
});

router.post('/read-all', requireAuth, markAllReadHandler);
router.post('/mark-all-read', requireAuth, markAllReadHandler);

export default router;
