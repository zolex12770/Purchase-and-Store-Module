/**
 * Reconciles historical indents imported from legacy sheets that already have
 * corresponding purchase orders created in po_indent_sources, advancing their status
 * from PENDING_APPROVAL to APPROVED and recording an audit trail in indent_approvals.
 */
import { withTransaction } from '../db/index.js';

export async function reconcileIndentsWithPo(): Promise<{ reconciledCount: number; remainingPendingCount: number }> {
  console.log('=== Reconciling Historical Indents with Linked Purchase Orders ===');

  return await withTransaction(async (tx) => {
    // 1. Identify indents in PENDING_APPROVAL that have active lines in po_indent_sources
    const eligible = await tx.query<{ id: number; indent_no: string }>(`
      SELECT DISTINCT pih.id, pih.indent_no
        FROM purchase_indent_headers pih
        JOIN po_indent_sources pis ON pis.indent_id = pih.id
       WHERE pih.status = 'PENDING_APPROVAL'
    `);

    console.log(`Found ${eligible.rows.length} indents in PENDING_APPROVAL with active PO lines in po_indent_sources.`);

    if (eligible.rows.length === 0) {
      const remaining = await tx.query<{ count: number }>(`
        SELECT COUNT(*)::int AS count FROM purchase_indent_headers WHERE status = 'PENDING_APPROVAL'
      `);
      return { reconciledCount: 0, remainingPendingCount: remaining.rows[0]?.count ?? 0 };
    }

    // 2. Update their status to APPROVED with historical timestamp
    const updateRes = await tx.query(`
      UPDATE purchase_indent_headers pih
         SET status = 'APPROVED',
             approved_at = COALESCE(
               (SELECT MIN(poh.po_date)::timestamptz
                  FROM po_indent_sources pis
                  JOIN purchase_order_lines pol ON pol.id = pis.po_line_id
                  JOIN purchase_order_headers poh ON poh.id = pol.po_id
                 WHERE pis.indent_id = pih.id),
               pih.submitted_at,
               pih.indent_date::timestamptz,
               now()
             ),
             approved_by = COALESCE(
               pih.submitted_by,
               (SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.code = 'SUPER_ADMIN' LIMIT 1),
               1
             ),
             updated_at = now()
       WHERE pih.id IN (
         SELECT DISTINCT pis.indent_id
           FROM po_indent_sources pis
           JOIN purchase_indent_headers h ON h.id = pis.indent_id
          WHERE h.status = 'PENDING_APPROVAL'
       )
    `);

    console.log(`Updated ${updateRes.rowCount} indents to APPROVED.`);

    // 3. Record audit history in indent_approvals
    await tx.query(`
      INSERT INTO indent_approvals (indent_id, action, actor_user_id, reason, from_status, to_status)
      SELECT DISTINCT pis.indent_id, 'APPROVE',
             COALESCE(
               h.submitted_by,
               (SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.code = 'SUPER_ADMIN' LIMIT 1),
               1
             ),
             'Historical reconciliation: Indent has active purchase orders in po_indent_sources.',
             'PENDING_APPROVAL', 'APPROVED'
        FROM po_indent_sources pis
        JOIN purchase_indent_headers h ON h.id = pis.indent_id
       WHERE h.status = 'APPROVED'
         AND NOT EXISTS (
           SELECT 1 FROM indent_approvals ia
            WHERE ia.indent_id = pis.indent_id AND ia.action = 'APPROVE'
         )
    `);

    const remaining = await tx.query<{ count: number }>(`
      SELECT COUNT(*)::int AS count FROM purchase_indent_headers WHERE status = 'PENDING_APPROVAL'
    `);
    const remainingCount = remaining.rows[0]?.count ?? 0;
    console.log(`Remaining genuinely pending indents (no PO placed yet): ${remainingCount}`);

    return { reconciledCount: updateRes.rowCount ?? 0, remainingPendingCount: remainingCount };
  });
}

if (process.argv[1] && process.argv[1].endsWith('reconcile_indents_with_po.ts')) {
  reconcileIndentsWithPo()
    .then((res) => {
      console.log('Reconciliation result:', res);
      process.exit(0);
    })
    .catch((err) => {
      console.error('Reconciliation failed:', err);
      process.exit(1);
    });
}
