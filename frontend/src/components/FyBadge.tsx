/**
 * A small "FY 2026-27" badge next to an Indent / PO / GRN number (p8: numbers restart every
 * 1 April, so the FY tells two documents with one number apart). Nothing when the FY is unknown.
 */
import { Badge } from './ui';
import { fyLabel } from '../lib/financialYear';

export function FyBadge({ fy, title }: { fy: string | null | undefined; title?: string }) {
  if (!fy) return null;
  return (
    <Badge tone="neutral" plain dot={false} title={title ?? `Financial year ${fy}`}>
      {fyLabel(fy)}
    </Badge>
  );
}
