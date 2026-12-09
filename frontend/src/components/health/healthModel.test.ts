import { describe, it, expect } from 'vitest';
import {
  DATA_STATE_LOOK, blockedTabsOf, dataStatusLook, dataStatusTip, formatIst, inventoryRunHeadline, isDataAdmin,
  noteProblem, stockAsOf, type DataState, type DataStatus, type InventoryRunResult,
} from './healthModel';
import { NAV, SCREEN_ACCESS, isGroup, navAllowed } from '../../layout/navModel';

const can = (held: string[]) => (p: string) => held.includes(p);
const status = (state: DataState | string, lastUpdatedAt: string | null = '2026-11-22T04:30:00.000Z'): DataStatus => ({
  state: state as DataState, label: 'whatever the server says', checkedAt: '2026-11-22T04:31:00.000Z', lastUpdatedAt, canViewDetails: false,
});

describe('the data status badge: state → words and colour', () => {
  it('gives each state its own words and tone (green, blue, amber, grey)', () => {
    const shown = (s: DataState) => {
      const l = dataStatusLook(status(s), false);
      return [l.label, l.tone];
    };
    expect(shown('UP_TO_DATE')).toEqual(['Data up to date', 'success']);
    expect(shown('UPDATING')).toEqual(['Updating', 'info']);
    expect(shown('DELAYED')).toEqual(['Data update delayed', 'warning']);
    expect(shown('ERROR')).toEqual(['Data update failed', 'danger']);
    expect(shown('ATTENTION')).toEqual(['Needs administrator attention', 'warning']); // servers before p7/live
    expect(shown('NOT_CONFIGURED')).toEqual(['Automatic updates are off', 'neutral']);
  });

  it('colours the dot from the tone tokens; amber is the pending set', () => {
    expect(DATA_STATE_LOOK.UP_TO_DATE.dot.background).toBe('var(--tone-success-solid)');
    expect(DATA_STATE_LOOK.UPDATING.dot.background).toBe('var(--tone-info-solid)');
    expect(DATA_STATE_LOOK.ATTENTION.dot).toEqual({ background: 'var(--tone-pending-solid)', boxShadow: '0 0 0 3px var(--tone-pending-bg)' });
    expect(DATA_STATE_LOOK.NOT_CONFIGURED.dot.background).toBe('var(--tone-neutral-solid)');
    expect(DATA_STATE_LOOK.ERROR.dot.background).toBe('var(--tone-danger-solid)');
    expect(DATA_STATE_LOOK.DELAYED.dot.background).toBe('var(--tone-pending-solid)');
  });

  it('never shows the server\'s own text, nor a number', () => {
    for (const s of Object.keys(DATA_STATE_LOOK) as DataState[]) {
      const l = dataStatusLook({ ...status(s), label: 'Sync: 3 rejected, 812 conflicts' }, false);
      expect(l.label).not.toMatch(/\d|sync|sheet|conflict|reject/i);
    }
  });

  it('says it is checking before the first answer, and unavailable when there is none, never a state it does not know', () => {
    expect(dataStatusLook(undefined, false).label).toBe('Checking data status…');
    expect(dataStatusLook(undefined, true)).toMatchObject({ label: 'Data status unavailable', tone: 'neutral' });
    expect(dataStatusLook(status('SOMETHING_NEW'), false).label).toBe('Data status unavailable');
  });

  it('keeps the last answer when a later poll fails', () => {
    expect(dataStatusLook(status('ATTENTION'), true).label).toBe('Needs administrator attention');
  });

  it('tooltip: "Last updated <IST time>", and says so when a check did not get through', () => {
    expect(dataStatusTip(status('UP_TO_DATE'), false)).toBe('Last updated 22 Nov 2026, 10:00 IST');
    expect(dataStatusTip(status('NOT_CONFIGURED', null), false)).toBe('No update has finished yet');
    expect(dataStatusTip(status('UP_TO_DATE'), true)).toMatch(/^Last updated 22 Nov 2026, 10:00 IST\. The latest check did not get through; .* 22 Nov 2026, 10:01 IST\.$/);
    expect(dataStatusTip(undefined, true)).toMatch(/could not be checked/);
  });

  it('tooltip (p7/live): the newest good read of the sheet, and the plain reason of a non-green state', () => {
    const checked = { ...status('UP_TO_DATE'), lastCheckedAt: '2026-11-22T05:00:00.000Z' };
    expect(dataStatusTip(checked, false)).toBe('Last updated 22 Nov 2026, 10:00 IST. Sheet last checked 22 Nov 2026, 10:30 IST');
    const delayed = { ...status('DELAYED'), lastCheckedAt: null, reason: 'The sheet was last read 47 minutes ago.' };
    expect(dataStatusTip(delayed, false)).toBe('Last updated 22 Nov 2026, 10:00 IST. The sheet was last read 47 minutes ago');
    // A reason on a green state is not shown.
    expect(dataStatusTip({ ...status('UP_TO_DATE'), reason: 'stray' }, false)).toBe('Last updated 22 Nov 2026, 10:00 IST');
  });
});

describe('who is an administrator of the data feeds', () => {
  it('is a holder of sync.admin or system.admin, and no one else', () => {
    expect(isDataAdmin(can(['sync.admin']))).toBe(true);
    expect(isDataAdmin(can(['system.admin']))).toBe(true);
    for (const p of ['sync.view', 'inventory.adjust', 'inventory.view', 'po.view', 'backup.view']) {
      expect(isDataAdmin(can([p])), p).toBe(false);
    }
    expect(isDataAdmin(can([]))).toBe(false);
  });

  it('opens System Health, in the menu and on its route, to the same rights', () => {
    const rule = SCREEN_ACCESS['/admin/system-health'];
    expect(navAllowed(rule, can(['sync.admin']))).toBe(true);
    expect(navAllowed(rule, can(['system.admin']))).toBe(true);
    expect(navAllowed(rule, can(['sync.view']))).toBe(false);
    for (const held of [['sync.admin'], ['system.admin'], ['sync.view'], ['inventory.adjust']]) {
      expect(navAllowed(rule, can(held)), held.join()).toBe(isDataAdmin(can(held)));
    }
  });
});

describe('the Admin group', () => {
  const admin = NAV.find((n) => isGroup(n) && n.base === '/admin');
  const shown = (held: string[]) => (admin && isGroup(admin) ? admin.items.filter((i) => navAllowed(i, can(held))).map((i) => i.to) : []);

  it('is not offered to a role that only views items, POs or stock', () => {
    expect(shown(['item.view', 'po.view', 'indent.view', 'grn.view', 'inventory.view', 'supplier.view'])).toEqual([]);
  });

  it('offers Import / export to whoever maintains a master, or a system administrator', () => {
    for (const p of ['item.create', 'item.edit', 'supplier.create', 'supplier.edit', 'user.create', 'user.edit', 'system.admin']) {
      expect(shown([p]), p).toContain('/admin/import-export');
    }
    expect(shown(['item.view'])).not.toContain('/admin/import-export');
  });
});

describe('IST', () => {
  it('writes a time in IST, whatever the viewer\'s clock', () => {
    expect(formatIst('2026-11-22T04:30:00.000Z')).toBe('22 Nov 2026, 10:00 IST');
    expect(formatIst('2026-11-22T10:00:00+05:30')).toBe('22 Nov 2026, 10:00 IST');
  });

  it('rolls the day, month and year over at IST midnight, not UTC midnight', () => {
    expect(formatIst('2026-11-21T20:00:00Z')).toBe('22 Nov 2026, 01:30 IST');
    expect(formatIst('2026-12-31T18:30:00Z')).toBe('1 Jan 2027, 00:00 IST');
    expect(formatIst('2026-11-22T18:29:00Z')).toBe('22 Nov 2026, 23:59 IST');
  });

  it('shows a dash, not a made-up time, for no time or an unreadable one', () => {
    expect(formatIst(null)).toBe('—');
    expect(formatIst(undefined)).toBe('—');
    expect(formatIst('')).toBe('—');
    expect(formatIst('not a date')).toBe('—');
  });

  it('"Stock as of" comes from lastUpdatedAt, and is left out when there is none', () => {
    expect(stockAsOf('2026-11-22T04:30:00.000Z')).toBe('Stock as of 22 Nov 2026, 10:00 IST');
    expect(stockAsOf(null)).toBeNull();
    expect(stockAsOf('garbage')).toBeNull();
  });
});

describe('the note an audited change needs', () => {
  it('is 3 to 500 characters, not counting spaces around it', () => {
    expect(noteProblem('  ab  ')).toMatch(/at least 3/);
    expect(noteProblem('abc')).toBeNull();
    expect(noteProblem('x'.repeat(500))).toBeNull();
    expect(noteProblem('x'.repeat(501))).toMatch(/500/);
  });
});

describe('an inventory refresh\'s headline', () => {
  const result = (category: string, status: InventoryRunResult['status'], blocked = false): InventoryRunResult => ({
    category, status, durationMs: 10, transactionsImported: 0, quarantinedRecords: 0,
    reconciliation: { checked: 0, matched: 0, mismatched: 0 },
    tabs: [{ tab: 'RM Outward ', status: blocked ? 'BLOCKED' : 'SUCCESS', reversed: 0, message: blocked ? '40% of the rows would be removed.' : undefined }],
  });

  it('never calls a run with a blocked tab or a failure a success', () => {
    expect(inventoryRunHeadline([result('RM', 'PARTIAL', true)], false)).toEqual({ tone: 'attention', title: 'RM refresh left a tab unapplied.' });
    expect(inventoryRunHeadline([result('RM', 'SUCCESS'), result('FG', 'FAILED')], false))
      .toEqual({ tone: 'danger', title: 'Refresh of every category: 1 of 2 did not finish.' });
    expect(inventoryRunHeadline([result('RM', 'SUCCESS')], false)).toEqual({ tone: 'success', title: 'RM refresh finished.' });
  });

  it('says a dry run changed nothing', () => {
    expect(inventoryRunHeadline([result('RM', 'PARTIAL', true), result('FG', 'SUCCESS')], true))
      .toEqual({ tone: 'attention', title: 'Dry run of every category: 1 of 2 would leave a tab unapplied. Nothing was changed.' });
  });

  it('lists each blocked tab with its reason', () => {
    expect(blockedTabsOf(result('RM', 'PARTIAL', true))).toEqual([{ tab: 'RM Outward', message: '40% of the rows would be removed.' }]);
    expect(blockedTabsOf(result('RM', 'SUCCESS'))).toEqual([]);
  });
});
