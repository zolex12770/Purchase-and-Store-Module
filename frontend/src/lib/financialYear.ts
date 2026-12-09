/**
 * Financial year (p8, migration 120): the Indent / PO / GRN registers restart their numbers every
 * 1 April, so a document is (FY, number), never its number alone: Z/RM/00275 of 25-Feb-2026 is
 * FY 2025-26, Z/RM/00275 of 13-Nov-2026 is FY 2026-27. Lists show an FY column and take an FY
 * filter (`fy=2025-26`), search results carry an FY badge, detail headers read
 * "Z/RM/00275 · FY 2026-27", and every link to a document goes by its id.
 *
 * The pure rules live here so they are tested without a browser.
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { STALE } from './queryPolicy';

const LABEL_RE = /^(\d{4})-(\d{2})$/;

/** True for a well-formed label whose halves are consecutive years ('2026-27'). */
export function isFinancialYearLabel(value: unknown): value is string {
  const m = LABEL_RE.exec(String(value ?? ''));
  return Boolean(m) && (Number(m![1]) + 1) % 100 === Number(m![2]);
}

/** FY label of a calendar date 'YYYY-MM-DD' (1 April .. 31 March); null when it is not a date. */
export function financialYearOf(date: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date ?? ''));
  if (!m) return null;
  const start = Number(m[2]) >= 4 ? Number(m[1]) : Number(m[1]) - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** 'FY 2026-27' ('' when unknown). */
export function fyLabel(fy: string | null | undefined): string {
  return fy ? `FY ${fy}` : '';
}

/** 'Z/RM/00275 · FY 2026-27' for a detail header; the number alone when the FY is unknown. */
export function withFy(docNo: string | null | undefined, fy: string | null | undefined): string {
  const no = docNo ?? '';
  return fy ? `${no} · ${fyLabel(fy)}` : no;
}

/** The FY filter's options, newest first, labelled 'FY 2026-27'; malformed labels are dropped. */
export function fyOptions(years: readonly (string | null | undefined)[] | undefined): { value: string; label: string }[] {
  const valid = [...new Set((years ?? []).filter(isFinancialYearLabel))].sort().reverse();
  return valid.map((fy) => ({ value: fy, label: fyLabel(fy) }));
}

/** The indent page's "lines awaiting HOD" link: by the indent's id, never its number (one per FY). */
export function indentPendingLinesHref(indentId: number | string): string {
  return `/indents/pending-lines?view=PENDING_HOD&indentId=${encodeURIComponent(String(indentId))}`;
}

export type FinancialYearRegister = 'indent' | 'po' | 'grn' | 'all';

interface FinancialYearsResponse {
  indent: string[];
  po: string[];
  grn: string[];
  all: string[];
  current: string;
}

/** The FYs a register holds (GET /search/financial-years), as FY filter options. */
export function useFinancialYears(register: FinancialYearRegister = 'all') {
  const q = useQuery({
    queryKey: ['financial-years'],
    queryFn: () => api.get<FinancialYearsResponse>('/search/financial-years'),
    staleTime: STALE.master,
  });
  const years = q.data?.[register];
  const options = useMemo(() => fyOptions(years), [years]);
  return { options, current: q.data?.current };
}
