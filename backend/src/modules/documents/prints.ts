/**
 * The print register (migration 060): how many copies of a document were
 * printed or downloaded as PDF, and who printed the first and the latest.
 *
 * Reading it never changes it: a preview or a download only reads the count to
 * mark a copy after the first as a REPRINT. A print is recorded by its own POST
 * (routes.ts), after the copy was produced, the way the GRN label prints are
 * (a GET must not change data, and an abandoned download is not a print).
 */
import { queryOne, txQueryOne, type Queryable } from '../../db/index.js';
import type { PrintDocType, PrintStatus } from './model.js';

interface PrintRow {
  print_count: number | string;
  first_printed_at: unknown;
  first_printed_by_name: string | null;
  last_printed_at: unknown;
  last_printed_by_name: string | null;
}

const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

function toStatus(r: PrintRow | null): PrintStatus {
  return {
    printCount: r ? Number(r.print_count) : 0,
    firstPrintedAt: r ? iso(r.first_printed_at) : null,
    firstPrintedBy: r?.first_printed_by_name ?? null,
    lastPrintedAt: r ? iso(r.last_printed_at) : null,
    lastPrintedBy: r?.last_printed_by_name ?? null,
  };
}

export async function getPrintStatus(docType: PrintDocType, docId: number, q?: Queryable): Promise<PrintStatus> {
  const sql = `SELECT print_count, first_printed_at, first_printed_by_name, last_printed_at, last_printed_by_name
                 FROM document_prints WHERE doc_type = $1 AND doc_id = $2`;
  const row = q ? await txQueryOne<PrintRow>(q, sql, [docType, docId]) : await queryOne<PrintRow>(sql, [docType, docId]);
  return toStatus(row);
}

/** Counts one more copy of the document, inside the caller's transaction, and returns the new state. */
export async function recordPrint(
  tx: Queryable,
  p: { docType: PrintDocType; docId: number; docNo: string; userId: number | null; userName: string | null; channel: 'PRINT' | 'PDF' },
): Promise<PrintStatus> {
  const row = await txQueryOne<PrintRow>(
    tx,
    `INSERT INTO document_prints
       (doc_type, doc_id, doc_no, print_count, first_printed_at, first_printed_by, first_printed_by_name,
        last_printed_at, last_printed_by, last_printed_by_name, last_channel)
     VALUES ($1, $2, $3, 1, now(), $4, $5, now(), $4, $5, $6)
     ON CONFLICT (doc_type, doc_id) DO UPDATE SET
       print_count = document_prints.print_count + 1,
       doc_no = EXCLUDED.doc_no,
       first_printed_at = COALESCE(document_prints.first_printed_at, EXCLUDED.first_printed_at),
       first_printed_by = CASE WHEN document_prints.first_printed_at IS NULL THEN EXCLUDED.first_printed_by ELSE document_prints.first_printed_by END,
       first_printed_by_name = COALESCE(document_prints.first_printed_by_name, EXCLUDED.first_printed_by_name),
       last_printed_at = EXCLUDED.last_printed_at,
       last_printed_by = EXCLUDED.last_printed_by,
       last_printed_by_name = EXCLUDED.last_printed_by_name,
       last_channel = EXCLUDED.last_channel,
       updated_at = now()
     RETURNING print_count, first_printed_at, first_printed_by_name, last_printed_at, last_printed_by_name`,
    [p.docType, p.docId, p.docNo, p.userId, p.userName, p.channel],
  );
  return toStatus(row);
}
