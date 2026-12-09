/**
 * The posted GRNs of an indent's or a PO's purchase orders, with their QC status, for the
 * workflow tracker's Quality Control and Stock Inward stages (lib/workflowStages.ts): neither
 * document's own payload carries them. One request to the GRN list the GRN screens already use
 * (GET /grn?poId=…&status=POSTED), sent only for purchase orders that have received something
 * (indentReceiptPoIds / poReceiptPoIds pick them) and only for a user who may view GRNs.
 *
 *   ReceiptQc[]  the answer;
 *   null         on its way;
 *   undefined    not asked (nothing received, no right to view GRNs), or it failed.
 */
import { useQuery } from '@tanstack/react-query';
import { api, qs } from './api';
import { useAuth } from './auth';
import type { ReceiptQc, Receipts } from './workflowStages';

export function useWorkflowReceipts(poIds: readonly number[]): Receipts {
  const { can } = useAuth();
  const ids = [...new Set(poIds.filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b).join(',');
  const enabled = ids !== '' && can('grn.view');
  const { data, isError } = useQuery({
    // Under ['grn']: a GRN post, cancel or QC decision refreshes it with the lists (lib/grnRefresh.ts).
    queryKey: ['grn', 'workflow-receipts', ids],
    queryFn: ({ signal }) => api.get<ReceiptQc[]>(`/grn${qs({ poId: ids, status: 'POSTED', pageSize: 200 })}`, signal),
    enabled,
    refetchOnWindowFocus: false,
  });
  if (!enabled) return undefined;
  if (data) return data;
  return isError ? undefined : null;
}
