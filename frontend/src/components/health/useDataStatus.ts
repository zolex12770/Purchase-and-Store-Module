/**
 * The data status every signed-in user polls, and the administrator check, as hooks
 * (the rules themselves are in healthModel.ts).
 */
import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { DATA_STATUS_KEY, isDataAdmin, type DataStatus } from './healthModel';

/**
 * GET /system-health/status, asked again every minute. The top bar and the
 * inventory screens share the one query, so a page that shows "Stock as of"
 * adds no request of its own.
 */
export function useDataStatus() {
  return useQuery({
    queryKey: DATA_STATUS_KEY,
    queryFn: () => api.get<DataStatus>('/system-health/status'),
    refetchInterval: 60_000,
  });
}

/** Whether the signed-in user sees System Health and the technical sheet details (sync.admin or system.admin). */
export function useIsDataAdmin(): boolean {
  const { can } = useAuth();
  return isDataAdmin(can);
}
