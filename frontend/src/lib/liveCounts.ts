/**
 * p9: the live figures of the premium Dashboard and My Work.
 *
 * A card's figure is the total of the SAME list request its popup pages through
 * (lib/drillSources.tsx): `useSourceCount(source)` asks the source's endpoint, with the
 * source's own filters, for one row and reads `meta.total`. A fetch-all source (the PO
 * lines waiting for material) is counted from the very request the popup shows, under
 * the popup's own cache key (and, for the PO lines waiting for material, the Pending Receipt
 * list's), so the card and its popup share one request.
 *
 * Every figure refreshes every 2 minutes (LIVE_REFRESH_MS) while the page is open (react-query pauses the
 * interval while the browser tab is hidden).
 */
import { useQuery } from '@tanstack/react-query';
import { api, qs, type PageMeta } from './api';
import type { DrillSource } from './drillSources';

/**
 * How often an open Dashboard / My Work refreshes its figures. The backend allows each client
 * address 1000 API requests per 15 minutes (RATE_LIMIT_MAX); the Dashboard asks ~23 per refresh,
 * so every 2 minutes keeps one open page near a quarter of that, next to the shell's own polls.
 * Hidden tabs do not poll, and a stale figure refreshes as soon as the window gets focus again.
 */
export const LIVE_REFRESH_MS = 120_000;
/** F13: a figure younger than the poll interval is not fetched again when a page remounts. */
const FRESH_MS = LIVE_REFRESH_MS;

/** The URL the card counts: one row of the source's own request (paged), or the whole request (fetch-all). */
export function countUrl(source: DrillSource): string {
  if (source.kind === 'all') return `${source.path}${qs(source.params)}`;
  return `${source.path}${qs({ ...source.params, page: 1, [source.pageSizeParam ?? 'pageSize']: 1 })}`;
}

export interface SourceCount { total: number; capped: boolean }

/**
 * The number of records a source lists. `null` source or `enabled: false` asks nothing
 * (a card the user's rights cannot load is not requested at all).
 */
export function useSourceCount(source: DrillSource | null, enabled = true) {
  const url = source ? countUrl(source) : '';
  const fetchAll = source?.kind === 'all';
  const cap = source?.cap;
  return useQuery({
    // A fetch-all source is cached as its bare row array under the popup's own key
    // (DrillDialog: source.queryKey, else ['drill-all', path]), so both read one response.
    queryKey: fetchAll ? (source!.queryKey ?? ['drill-all', url]) : ['live-count', url],
    queryFn: async (): Promise<unknown> => {
      if (fetchAll) return (await api.get<unknown[]>(url)) ?? [];
      const r = await api.getWithMeta<unknown[], PageMeta>(url);
      return Number(r.meta?.total ?? 0);
    },
    select: (d: unknown): SourceCount => {
      const total = Array.isArray(d) ? d.length : Number(d ?? 0);
      return { total, capped: Boolean(cap && total >= cap) };
    },
    enabled: Boolean(source) && enabled,
    staleTime: FRESH_MS,
    refetchInterval: LIVE_REFRESH_MS,
  });
}

/** A list's meta (status counts, totals) under the given filters: one row of the list, read for its meta. */
export function useListMeta<M extends Record<string, unknown>>(path: string, params: Record<string, unknown>, enabled = true) {
  const url = `${path}${qs({ ...params, page: 1, pageSize: 1 })}`;
  return useQuery({
    queryKey: ['live-meta', url],
    queryFn: async () => (await api.getWithMeta<unknown[], PageMeta & M>(url)).meta,
    enabled,
    staleTime: FRESH_MS,
    refetchInterval: LIVE_REFRESH_MS,
  });
}

/** A figure as the card shows it: Indian digit grouping, "500+" when the endpoint capped the rows. */
export function countText(c: SourceCount | undefined): string | null {
  if (!c) return null;
  return `${c.total.toLocaleString('en-IN')}${c.capped ? '+' : ''}`;
}
