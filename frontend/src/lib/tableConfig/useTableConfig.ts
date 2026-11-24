/**
 * useTableConfig(tableKey, specs) — a table's columns in the signed-in user's layout (WP-COLS).
 *
 * Reads the user's saved layout from the prefs store (one GET per user and page load; a local
 * copy paints first), resolves it against the table's ColumnSpecs (model.ts), and returns the
 * edits as functions that save straight away (optimistic; the store debounces the PUT).
 *
 * The first time a table opens for a user who has no saved layout for it, a layout this browser
 * kept under the old per-PC keys (zx.cols / zx.widths / zx.density) is imported into the user's
 * account and the old keys are removed: one import per browser and table.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import {
  exportKeys, fromLegacy, isCustomised, move, reset, resolveColumns, setDensity, setWidth, showAll, toggle,
  visibleColumns,
  type ColumnSpec, type Density, type ResolvedColumn, type TablePrefs,
} from './model';
import { currentUserId, tablePrefsStore, type PrefsStore } from './store';

export interface TableConfig {
  tableKey: string;
  specs: ColumnSpec[];
  /** Every column, in the user's order, with its visibility and width. */
  columns: ResolvedColumn[];
  visible: ResolvedColumn[];
  prefs: TablePrefs | null;
  density: Density;
  customised: boolean;
  /** "Visible columns" export keys in the user's order; null when none is exportable. */
  exportKeys: string[] | null;
  toggle(key: string): void;
  move(key: string, toIndex: number): void;
  setWidth(key: string, width: number): void;
  setDensity(density: Density): void;
  showAll(): void;
  reset(): void;
}

export interface UseTableConfigOptions {
  /** Tests inject a store and a user. */
  store?: PrefsStore;
  userId?: number;
}

/** A signature of the specs, so a table that rebuilds its column array each render resolves once. */
const specSignature = (specs: ColumnSpec[]) => specs.map((s) =>
  [s.key, s.header, s.required ? 'r' : '', s.defaultHidden ? 'h' : '', s.locked ? 'l' : '', s.defaultWidth ?? '',
    s.minWidth ?? '', s.resizable === false ? 'n' : '', s.exportKey ?? ''].join('~')).join('|');

export function useTableConfig(tableKey: string, specs: ColumnSpec[], options: UseTableConfigOptions = {}): TableConfig {
  const store = options.store ?? tablePrefsStore;
  const userId = options.userId ?? currentUserId();
  const sig = specSignature(specs);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableSpecs = useMemo(() => specs, [sig]);

  const getSnapshot = () => store.get(userId, tableKey);
  const stored = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
  const loadState = useSyncExternalStore(store.subscribe, () => store.loadState(userId), () => store.loadState(userId));

  // The old per-browser layout, read once per table: shown until the user's own layout arrives.
  const legacy = useMemo(() => (userId > 0 ? store.readLegacy(tableKey) : null), [store, tableKey, userId]);
  const legacyPrefs = useMemo(() => (legacy ? fromLegacy(stableSpecs, legacy) : null), [legacy, stableSpecs]);

  useEffect(() => { store.ensure(userId, tableKey); }, [store, userId, tableKey]);

  useEffect(() => {
    if (!legacy || userId <= 0 || loadState !== 'ready') return;
    if (store.get(userId, tableKey) === null && legacyPrefs) store.set(userId, tableKey, legacyPrefs);
    store.clearLegacy(tableKey);
  }, [legacy, legacyPrefs, loadState, store, tableKey, userId]);

  const prefs = stored ?? (loadState === 'ready' ? null : legacyPrefs);

  return useMemo<TableConfig>(() => {
    const columns = resolveColumns(stableSpecs, prefs);
    const save = (next: TablePrefs) => store.set(userId, tableKey, next);
    return {
      tableKey,
      specs: stableSpecs,
      columns,
      visible: visibleColumns(columns),
      prefs,
      density: prefs?.density ?? 'compact',
      customised: isCustomised(stableSpecs, prefs),
      exportKeys: exportKeys(columns),
      toggle: (key) => save(toggle(stableSpecs, prefs, key)),
      move: (key, toIndex) => save(move(stableSpecs, prefs, key, toIndex)),
      setWidth: (key, width) => save(setWidth(stableSpecs, prefs, key, width)),
      setDensity: (density) => save(setDensity(stableSpecs, prefs, density)),
      showAll: () => save(showAll(stableSpecs, prefs)),
      reset: () => { store.reset(userId, tableKey); void reset; },
    };
  }, [stableSpecs, prefs, store, userId, tableKey]);
}
