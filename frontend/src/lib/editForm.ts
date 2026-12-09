/**
 * How an edit form fills itself from its record, and keeps what the user typed (owner P0,
 * 2026-12-01; lines F5/F6).
 *
 * The Indent edit form filled itself from whatever copy of the indent the browser had cached (up
 * to five minutes old) and ignored the fresh one; the PO, Requisition and GRN forms filled
 * themselves again on every refetch, wiping what the user had typed. Either way a save could put
 * back quantities someone else had changed in between. Now a form:
 *   - fills itself once per record, from a copy fetched after the form opened;
 *   - never refills itself afterwards: when the server's copy changes, it says so ("changed
 *     elsewhere — reload") and keeps the user's unsaved edits;
 *   - sends the version it was filled from (the record's updated_at) with the save as
 *     expectedUpdatedAt; the server refuses a stale save with 409 (backend domain/edit-version.ts),
 *     and the form then shows the same notice.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { ApiError } from './api';

/** The version an edit form is filled from: the record's updated_at, as the server sent it. */
export function recordVersion(data: unknown): string | null {
  const v = (data as { updated_at?: unknown } | null | undefined)?.updated_at;
  return v == null || v === '' ? null : String(v);
}

export type EditLoadStep = 'wait' | 'fill' | 'keep' | 'changed';

/**
 * What the form does with the copy of its record it has now:
 *   wait     not filled yet, and this copy is not one fetched since the form opened (or the
 *            Reload asked for) — a cached copy may be minutes old;
 *   fill     not filled yet, and the copy is fresh: fill the form, once;
 *   keep     filled, and the server still has the version the form was filled from;
 *   changed  filled, and the server now has another version: someone saved in between.
 */
export function editLoadStep(s: {
  filled: boolean;
  /** The version the form was filled from (when filled). */
  filledVersion: string | null;
  /** The version of the copy the browser has now. */
  version: string | null;
  /** The copy was fetched after the form opened (or after Reload) and no fetch is running. */
  fresh: boolean;
}): EditLoadStep {
  if (!s.filled) return s.fresh ? 'fill' : 'wait';
  return s.version === s.filledVersion ? 'keep' : 'changed';
}

/** A save refused because the record changed after the form loaded it (backend STALE_EDIT). */
export const isStaleEdit = (err: unknown): boolean =>
  err instanceof ApiError && err.status === 409 && (err.details as { rule?: unknown } | undefined)?.rule === 'STALE_EDIT';

export interface EditLoad {
  /** The form has been filled from a fresh copy of this record. */
  filled: boolean;
  /** The updated_at the form was filled from: send it with the save as expectedUpdatedAt. */
  version: string | null;
  /** The record was saved by someone else after the form was filled. */
  changedElsewhere: boolean;
  /** For a save refused as stale (isStaleEdit): show the notice. */
  markChanged: () => void;
  /** Drops the unsaved edits and fills the form again from the server's current copy. */
  reload: () => void;
}

/**
 * Fills an edit form once per record id (see the module comment). The query must be created with
 * refetchOnMount: 'always', so a cached copy is fetched again when the form opens.
 */
export function useEditLoad<T>(query: UseQueryResult<T>, id: string | undefined, fill: (data: T) => void): EditLoad {
  const fillRef = useRef(fill);
  fillRef.current = fill;
  const [loaded, setLoaded] = useState<{ id: string; version: string | null } | null>(null);
  const [changed, setChanged] = useState(false);
  // Reload fills only from a copy fetched after it was pressed.
  const notBefore = useRef(0);
  const filled = id != null && loaded?.id === id;

  const { data, isFetchedAfterMount, isFetching, dataUpdatedAt } = query;
  useEffect(() => {
    if (id == null || data === undefined) return;
    const version = recordVersion(data);
    const step = editLoadStep({
      filled,
      filledVersion: filled ? loaded!.version : null,
      version,
      fresh: isFetchedAfterMount && !isFetching && dataUpdatedAt > notBefore.current,
    });
    if (step === 'fill') {
      fillRef.current(data);
      setLoaded({ id, version });
      setChanged(false);
    } else if (step === 'changed') {
      setChanged(true);
    }
  }, [id, data, isFetchedAfterMount, isFetching, dataUpdatedAt, filled, loaded]);

  const { refetch } = query;
  const reload = useCallback(() => {
    notBefore.current = Date.now();
    setLoaded(null);
    setChanged(false);
    void refetch();
  }, [refetch]);
  const markChanged = useCallback(() => setChanged(true), []);

  return { filled, version: filled ? loaded!.version : null, changedElsewhere: filled && changed, markChanged, reload };
}
