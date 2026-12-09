/**
 * Typed filters the document lists share (owner, 2-Dec: "comprehensive filters throughout all tabs
 * and subtabs"; the frontend FilterBar's text pills: document number, item code / description).
 *
 * Each is a case-insensitive "contains" over the list's own column(s). What the user types is
 * matched literally (LIKE wildcards escaped), and each combines with the list's other filters (AND).
 * A list's export parses the list's own schema and builder, so the file holds the same rows.
 */
import { z } from 'zod';
import type { SqlBuilder } from '../db/index.js';
import { isFinancialYearLabel } from './financial-year.js';

/** A typed filter value: trimmed, at most 100 characters; blank is "not set". */
export const containsText = z.string().trim().max(100).optional()
  .transform((v) => (v ? v : undefined));

/** `%text%` for LIKE, lower-cased, with `%`, `_` and `\` matched as typed. */
export const likeContains = (text: string): string =>
  `%${text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Adds "one of `columns` contains `text`" (lower-cased) when `text` is set. */
export function addContains(b: SqlBuilder, columns: string | string[], text: string | undefined): void {
  if (!text) return;
  const p = b.push(likeContains(text));
  const cols = Array.isArray(columns) ? columns : [columns];
  b.addRaw(`(${cols.map((c) => `lower(COALESCE(${c}::text, '')) LIKE ${p}`).join(' OR ')})`);
}

/**
 * Financial-year filter (p8, migration 120): numbers restart every 1 April, so the Indent / PO /
 * GRN lists take `fy=2025-26` (or several, "2025-26,2026-27") to show one year's documents. A
 * label that is not 'YYYY-YY' with consecutive years is a 422, never silently ignored.
 */
export const fyFilter = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const list = (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter((s) => s.length > 0);
    return list.length > 0 ? list : undefined;
  })
  .refine((v) => v === undefined || v.every(isFinancialYearLabel), {
    message: 'Financial year must be YYYY-YY, e.g. 2026-27.',
  });

/** Adds `column = ANY(fy)` when the FY filter is set (`column` is a header's financial_year). */
export function addFyFilter(b: SqlBuilder, column: string, fy: string[] | undefined): void {
  if (fy && fy.length > 0) b.addIn(column, fy);
}
