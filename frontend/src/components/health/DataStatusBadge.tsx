/**
 * The top bar's data status, for every signed-in user: one of four states in plain
 * words and colour, with "Last updated <IST time>" on hover or focus. It carries no
 * counts, sheet names or technical words. An administrator's badge opens Admin ›
 * System Health, where the detail is.
 *
 * It replaces the Google Sheets sync chip, which showed the connection mode, rows
 * added / updated / rejected and conflict counts to every holder of sync.view
 * (Purchase Head and Management among them).
 */
import type { CSSProperties } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { Tooltip } from '../ui';
import { dataStatusLook, dataStatusTip, stockAsOf } from './healthModel';
import { useDataStatus, useIsDataAdmin } from './useDataStatus';

export function DataStatusBadge() {
  const admin = useIsDataAdmin();
  const { data, isError } = useDataStatus();
  const look = dataStatusLook(data, isError);
  const tip = dataStatusTip(data, isError);

  const body = (
    <>
      <span className="sync-dot" style={look.dot} aria-hidden />
      <span>{look.label}</span>
      {admin && <ChevronRight size={13} aria-hidden style={{ color: 'var(--text-3)' }} />}
    </>
  );

  // Named in full: on a phone the badge folds to its dot (TopBar, .topbar.is-compact .sync-chip).
  return (
    <Tooltip content={tip} placement="bottom">
      {admin ? (
        <Link to="/admin/system-health" className="sync-chip" aria-label={`${look.label}. ${tip}. Open System Health.`}>
          {body}
        </Link>
      ) : (
        <span className="sync-chip" tabIndex={0} role="img" aria-label={`${look.label}. ${tip}.`}>
          {body}
        </span>
      )}
    </Tooltip>
  );
}

/**
 * "Stock as of <IST time>" for the inventory screens' users who do not see the
 * sheet details. Nothing at all while the time is unknown: no time is guessed.
 */
export function StockAsOf({ style }: { style?: CSSProperties }) {
  const { data } = useDataStatus();
  const line = stockAsOf(data?.lastUpdatedAt);
  if (!line) return null;
  return (
    <span style={{ fontSize: 'var(--fs-12)', color: 'var(--text-3)', ...style }}>
      {line}
    </span>
  );
}
