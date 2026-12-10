/**
 * ItemPickerDialog — Enlarged, professional item search & multi-selection dialog (Phase 3 & 4).
 *
 * Replaces cramped item dropdowns with a spacious, keyboard-navigable selection modal.
 * Features:
 *   - Search across Item Code, Description, and Specification simultaneously
 *   - Dependent Indent Type and Category / Type filtering
 *   - Full details visible: Code, Description, Specification, Category, UOM, HSN, Live Stock, Min/Max
 *   - Single-select and Multi-select support with visible checkboxes
 *   - Selection persistence across paging and searching
 *   - Select All Filtered and Clear Selection actions with item counter badge
 *   - Comprehensive pagination removing the hardcoded 100-item limit
 *   - Real-time search match highlighting
 *   - Keyboard navigation (Arrow keys, Enter to select, Escape to close)
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search, X, Check, Package, AlertCircle, ListChecks } from 'lucide-react';
import { Modal, Button, Badge, SkeletonTable } from './ui';
import { api, qs } from '../lib/api';
import { useDebounced } from './simple';
import { isUnclassifiedUnder, type ItemOption } from '../lib/masters';
import { handleSelectableRowKeyDown, isEditableOrInteractiveTarget } from '../lib/keyboardNav';

export interface ItemPickerDialogProps {
  open: boolean;
  onClose: () => void;
  onSelect?: (item: ItemOption) => void;
  onSelectMultiple?: (items: ItemOption[]) => void;
  multiSelect?: boolean;
  selectedId?: number | null;
  selectedIds?: number[];
  /** Only the items Item Master column L files under this Indent Type. */
  indentTypeId?: number | null;
  /**
   * indent.item_type_rule allows items column L does not classify (MAPPED_ONLY_WARN): a clearly
   * labelled "Unclassified items" toggle adds them, badged; picking one is saved with a warning.
   */
  allowUnclassified?: boolean;
  /** The toggle's state when the dialog opens. */
  initialUnclassified?: boolean;
  excludeIds?: ReadonlySet<number>;
  title?: string;
}

/** Highlights matching substrings safely without dangerouslySetInnerHTML */
function HighlightText({ text, query }: { text: string | null | undefined; query: string }) {
  if (!text) return <span className="cell-muted">—</span>;
  const q = query.trim().toLowerCase();
  if (!q) return <span>{text}</span>;

  const parts: ReactNode[] = [];
  const lower = text.toLowerCase();
  let start = 0;
  let idx = lower.indexOf(q, start);

  while (idx !== -1) {
    if (idx > start) {
      parts.push(text.slice(start, idx));
    }
    parts.push(
      <mark
        key={idx}
        style={{
          background: 'var(--amber-200, #fde68a)',
          color: 'var(--amber-900, #78350f)',
          padding: '0 2px',
          borderRadius: 2,
          fontWeight: 600,
        }}
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    start = idx + q.length;
    idx = lower.indexOf(q, start);
  }
  if (start < text.length) {
    parts.push(text.slice(start));
  }

  return <span>{parts}</span>;
}

export function ItemPickerDialog({
  open,
  onClose,
  onSelect,
  onSelectMultiple,
  multiSelect = false,
  selectedId,
  selectedIds,
  indentTypeId,
  allowUnclassified = false,
  initialUnclassified = false,
  excludeIds,
  title = 'Select Item from Master',
}: ItemPickerDialogProps) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [withUnclassified, setWithUnclassified] = useState(initialUnclassified);
  // The toggle exists only under a chosen type and when the rule allows unclassified items.
  const unclassifiedOffered = allowUnclassified && indentTypeId != null;
  const includeUnclassified = unclassifiedOffered && withUnclassified;
  const [selectedIndex, setSelectedIndex] = useState<number>(-1);
  const [page, setPage] = useState(1);
  const [multiPicked, setMultiPicked] = useState<Map<number, ItemOption>>(new Map());

  const searchInputRef = useRef<HTMLInputElement>(null);
  const tableContainerRef = useRef<HTMLDivElement>(null);

  const PAGE_SIZE = 250;
  const debouncedSearch = useDebounced(search.trim(), 200);

  // Initialize multi-selection when the dialog OPENS, and only then: the forms pass selectedIds as
  // a new array on every render, so any re-render of the form while the dialog was open (a stock
  // refresh, a profile arriving) wiped the ticks and the search (owner P0 2026-12-01, lines F16).
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setSearch('');
      setCategory('');
      setWithUnclassified(initialUnclassified);
      setSelectedIndex(-1);
      setPage(1);
      const initialMap = new Map<number, ItemOption>();
      if (selectedIds && selectedIds.length > 0) {
        for (const id of selectedIds) {
          initialMap.set(id, { id } as ItemOption);
        }
      }
      setMultiPicked(initialMap);
      setTimeout(() => searchInputRef.current?.focus(), 50);
    }
    wasOpen.current = open;
  }, [open, selectedIds]);

  // Reset page when search or filters change
  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, category, indentTypeId, includeUnclassified]);

  const { data: items = [], isLoading, error } = useQuery({
    queryKey: ['items', 'picker-search', debouncedSearch, indentTypeId, category, page, includeUnclassified],
    queryFn: () =>
      api.get<ItemOption[]>(
        `/items/search${qs({
          q: debouncedSearch || undefined,
          indentTypeId: indentTypeId ?? undefined,
          includeUnclassified: includeUnclassified ? 'true' : undefined,
          category: category || undefined,
          limit: PAGE_SIZE,
          offset: (page - 1) * PAGE_SIZE,
        })}`,
      ),
    enabled: open,
    staleTime: 30 * 1000,
  });

  const totalCount = items[0]?.total_count ?? (items.length < PAGE_SIZE && page === 1 ? items.length : 0);
  const totalPages = Math.max(1, Math.ceil((totalCount || items.length) / PAGE_SIZE));

  // Filter out excluded items if any (e.g. items already present on lines)
  const availableItems = useMemo(
    () => items.filter((it) => !excludeIds?.has(it.id) || it.id === selectedId),
    [items, excludeIds, selectedId],
  );

  // Keep selectedIndex valid in single-select mode
  useEffect(() => {
    if (multiSelect) return;
    if (availableItems.length === 0) {
      setSelectedIndex(-1);
    } else if (selectedId != null) {
      const idx = availableItems.findIndex((it) => it.id === selectedId);
      setSelectedIndex(idx >= 0 ? idx : 0);
    } else if (selectedIndex === -1 || selectedIndex >= availableItems.length) {
      setSelectedIndex(0);
    }
  }, [availableItems, selectedId, multiSelect]);

  // Scroll active row into view
  useEffect(() => {
    if (!multiSelect && selectedIndex >= 0 && tableContainerRef.current) {
      const rows = tableContainerRef.current.querySelectorAll('tbody tr');
      const targetRow = rows[selectedIndex] as HTMLElement | undefined;
      if (targetRow) {
        targetRow.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex, multiSelect]);

  const toggleMultiItem = (item: ItemOption) => {
    setMultiPicked((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) {
        next.delete(item.id);
      } else {
        next.set(item.id, item);
      }
      return next;
    });
  };

  // "Toggle select all": selects the page, or clears it when the whole page is already selected.
  const selectAllCurrentPage = () => {
    setMultiPicked((prev) => {
      const next = new Map(prev);
      const allPicked = availableItems.length > 0 && availableItems.every((it) => prev.has(it.id));
      for (const item of availableItems) {
        if (allPicked) next.delete(item.id);
        else next.set(item.id, item);
      }
      return next;
    });
  };

  const clearMultiSelection = () => {
    setMultiPicked(new Map());
  };

  const isAllCurrentPageSelected =
    availableItems.length > 0 && availableItems.every((it) => multiPicked.has(it.id));

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented) return;
    if (multiSelect) {
      if (e.key === 'ArrowDown' && tableContainerRef.current) {
        const firstRow = tableContainerRef.current.querySelector<HTMLTableRowElement>('tbody tr[tabindex="0"]');
        if (firstRow) {
          e.preventDefault();
          setSelectedIndex(0);
          firstRow.focus();
        }
      }
      return;
    }
    if ((e.key === ' ' || e.code === 'Space') && isEditableOrInteractiveTarget(e.target)) {
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev < availableItems.length - 1 ? prev + 1 : prev));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (prev > 0 ? prev - 1 : 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (selectedIndex >= 0 && selectedIndex < availableItems.length) {
        const item = availableItems[selectedIndex];
        if (item) {
          onSelect?.(item);
          onClose();
        }
      }
    }
  };

  const handleRowClick = (item: ItemOption, idx: number) => {
    if (multiSelect) {
      toggleMultiItem(item);
    } else {
      setSelectedIndex(idx);
    }
  };

  const handleRowDoubleClick = (item: ItemOption) => {
    if (multiSelect) {
      toggleMultiItem(item);
    } else {
      onSelect?.(item);
      onClose();
    }
  };

  const handleConfirmMulti = () => {
    if (onSelectMultiple) {
      onSelectMultiple(Array.from(multiPicked.values()));
    } else if (multiPicked.size > 0) {
      const first = Array.from(multiPicked.values())[0];
      if (first) onSelect?.(first);
    }
    onClose();
  };

  const activeItem =
    !multiSelect && selectedIndex >= 0 && selectedIndex < availableItems.length
      ? availableItems[selectedIndex]
      : null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title={
        <div className="row items-center" style={{ gap: 8 }}>
          <Package size={20} style={{ color: 'var(--primary-600, #d97706)' }} />
          <span>{title}</span>
          {multiSelect && (
            <span style={{ marginLeft: 8 }}>
              <Badge tone="info">Multi-Select Mode</Badge>
            </span>
          )}
        </div>
      }
      subtitle={
        multiSelect
          ? 'Check the items you want to add to your document. Selections persist across searches and pages.'
          : 'Search by item code, description, or specification. Use arrow keys to navigate and Enter to select.'
      }
      footer={
        <div className="row justify-between items-center w-full" style={{ width: '100%' }}>
          <div className="row items-center" style={{ gap: 12, fontSize: 'var(--text-sm)', color: 'var(--text-muted)', minWidth: 0, flex: 1 }}>
            {multiSelect ? (
              <div className="row items-center" style={{ gap: 8 }}>
                <span style={{ fontWeight: 600, color: 'var(--text-normal)' }}>
                  {multiPicked.size} item(s) selected
                </span>
                {multiPicked.size > 0 && (
                  <Button type="button" variant="ghost" size="sm" onClick={clearMultiSelection}>
                    Clear
                  </Button>
                )}
              </div>
            ) : activeItem ? (
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                Selected: <strong style={{ color: 'var(--text-normal)' }}>{activeItem.item_code}</strong> — {activeItem.item_description} ({activeItem.uom_code || '—'})
              </span>
            ) : (
              <span>No item selected</span>
            )}
          </div>
          <div className="row items-center" style={{ gap: 8 }}>
            {totalPages > 1 && (
              <div className="row items-center" style={{ gap: 6, marginRight: 8 }}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={page <= 1 || isLoading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </Button>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', minWidth: 70, textAlign: 'center' }}>
                  Page {page} of {totalPages}
                </span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={page >= totalPages || isLoading}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Next
                </Button>
              </div>
            )}
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            {multiSelect ? (
              <Button
                variant="primary"
                disabled={multiPicked.size === 0}
                icon={<Check size={14} />}
                onClick={handleConfirmMulti}
              >
                Confirm Selection ({multiPicked.size})
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={!activeItem}
                icon={<Check size={14} />}
                onClick={() => {
                  if (activeItem) {
                    onSelect?.(activeItem);
                    onClose();
                  }
                }}
              >
                Select Item
              </Button>
            )}
          </div>
        </div>
      }
    >
      {/* The picker keeps its own arrow keys (the result list): no form / grid moves in here (lib/keyboardNav.ts). */}
      <div className="stack" style={{ gap: 12 }} data-kbd-nav="off">
        {/* Search & Filter Bar */}
        <div className="row items-center" style={{ gap: 12, flexWrap: 'wrap' }}>
          <div className="grow row items-center search-box" style={{ position: 'relative', minWidth: 260 }}>
            <Search
              size={16}
              style={{
                position: 'absolute',
                left: 10,
                color: 'var(--text-muted)',
                pointerEvents: 'none',
              }}
            />
            <input
              ref={searchInputRef}
              type="text"
              className="input"
              style={{ paddingLeft: 34, paddingRight: search ? 34 : 10, width: '100%' }}
              placeholder="Search by code, description, specification…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={handleKeyDown}
            />
            {search && (
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  searchInputRef.current?.focus();
                }}
                style={{
                  position: 'absolute',
                  right: 8,
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: 'var(--text-muted)',
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <X size={15} />
              </button>
            )}
          </div>

          <div style={{ minWidth: 160 }}>
            <input
              type="text"
              className="input"
              placeholder="Filter category…"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              onKeyDown={handleKeyDown}
            />
          </div>

          {unclassifiedOffered && (
            <label
              className="check-row"
              title="Items with no Indent Type in Item Master column L. They may be indented, with a warning, until column L classifies them."
            >
              <input
                type="checkbox" className="checkbox" checked={withUnclassified}
                onChange={(e) => setWithUnclassified(e.target.checked)}
              />
              <span>Unclassified items (no Indent Type in column L)</span>
            </label>
          )}

          {multiSelect && (
            <div className="row items-center" style={{ gap: 8 }}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<ListChecks size={14} />}
                disabled={availableItems.length === 0}
                onClick={selectAllCurrentPage}
              >
                Select Current Page ({availableItems.length})
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<X size={14} />}
                disabled={multiPicked.size === 0}
                onClick={clearMultiSelection}
              >
                Clear Selection
              </Button>
            </div>
          )}

          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', whiteSpace: 'nowrap', marginLeft: 'auto' }}>
            {isLoading
              ? 'Searching…'
              : totalCount > 0
              ? `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(page * PAGE_SIZE, totalCount)} of ${totalCount} items`
              : `${availableItems.length} found`}
          </div>
        </div>

        {/* Results Table */}
        <div
          ref={tableContainerRef}
          style={{
            maxHeight: '52vh',
            minHeight: '320px',
            overflowY: 'auto',
            border: '1px solid var(--border-subtle, #e2e8f0)',
            borderRadius: 'var(--radius-md, 6px)',
          }}
        >
          {isLoading && availableItems.length === 0 ? (
            <SkeletonTable rows={8} />
          ) : error ? (
            <div style={{ padding: 32, textAlign: 'center', color: 'var(--danger-600)' }}>
              <AlertCircle size={28} style={{ margin: '0 auto 8px' }} />
              <div>Failed to load items from Item Master.</div>
            </div>
          ) : availableItems.length === 0 ? (
            <div style={{ padding: 48, textAlign: 'center', color: 'var(--text-muted)' }}>
              <Package size={32} style={{ margin: '0 auto 8px', opacity: 0.5 }} />
              <div style={{ fontWeight: 600 }}>
                {indentTypeId != null && !search && !category
                  ? 'No item is classified under this Indent Type.'
                  : 'No matching items found'}
              </div>
              <div style={{ fontSize: 'var(--text-sm)', marginTop: 4 }}>
                {search || category
                  ? 'Try adjusting your search terms or filters.'
                  : indentTypeId != null
                  ? 'Item Master column L files no item under this Indent Type.'
                  : 'Item Master contains no items matching the current criteria.'}
              </div>
            </div>
          ) : (
            <table className="table w-full" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: 'var(--surface-sunken, #f8fafc)', borderBottom: '1px solid var(--border-subtle, #e2e8f0)', position: 'sticky', top: 0, zIndex: 1 }}>
                  {multiSelect && (
                    <th style={{ width: 44, padding: '8px 12px', textAlign: 'center' }}>
                      <input
                        type="checkbox"
                        checked={isAllCurrentPageSelected}
                        onChange={selectAllCurrentPage}
                        title="Toggle select all on current page"
                        aria-label="Toggle select all on current page"
                      />
                    </th>
                  )}
                  <th style={{ width: 130, padding: '8px 12px', textAlign: 'left', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Item Code</th>
                  <th style={{ minWidth: 220, padding: '8px 12px', textAlign: 'left', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Description</th>
                  <th style={{ minWidth: 160, padding: '8px 12px', textAlign: 'left', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Specification</th>
                  <th style={{ width: 110, padding: '8px 12px', textAlign: 'left', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Category</th>
                  <th style={{ width: 70, padding: '8px 12px', textAlign: 'center', fontSize: 'var(--text-xs)', fontWeight: 600 }}>UOM</th>
                  <th style={{ width: 90, padding: '8px 12px', textAlign: 'left', fontSize: 'var(--text-xs)', fontWeight: 600 }}>HSN</th>
                  <th style={{ width: 100, padding: '8px 12px', textAlign: 'right', fontSize: 'var(--text-xs)', fontWeight: 600 }}>Live Stock</th>
                </tr>
              </thead>
              <tbody>
                {availableItems.map((item, idx) => {
                  const isMultiSelected = multiPicked.has(item.id);
                  const isSelected = !multiSelect && idx === selectedIndex;
                  const isDbSelected = !multiSelect && item.id === selectedId;
                  const stockNum = Number(item.live_stock_qty ?? 0);

                  return (
                    <tr
                      key={item.id}
                      tabIndex={0}
                      className={multiSelect ? `pick-line ${isMultiSelected ? 'is-picked' : ''}` : undefined}
                      onClick={() => handleRowClick(item, idx)}
                      onDoubleClick={() => handleRowDoubleClick(item)}
                      onKeyDown={(e) => handleSelectableRowKeyDown(e, {
                        onToggle: multiSelect ? () => toggleMultiItem(item) : undefined,
                        onEnter: () => {
                          if (multiSelect) {
                            handleConfirmMulti();
                          } else {
                            onSelect?.(item);
                            onClose();
                          }
                        },
                      })}
                      style={{
                        cursor: 'pointer',
                        background: isMultiSelected
                          ? 'var(--primary-50, #fef3c7)'
                          : isSelected
                          ? 'var(--primary-50, #fef3c7)'
                          : isDbSelected
                          ? 'var(--surface-hover, #f1f5f9)'
                          : idx % 2 === 1
                          ? 'var(--surface-zebra, #fafafa)'
                          : 'transparent',
                        outline: isMultiSelected
                          ? '1px solid var(--primary-300, #fcd34d)'
                          : isSelected
                          ? '1px solid var(--primary-400, #f59e0b)'
                          : 'none',
                        transition: 'background 0.1s ease',
                      }}
                    >
                      {multiSelect && (
                        <td
                          style={{ padding: '8px 12px', textAlign: 'center' }}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleMultiItem(item);
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={isMultiSelected}
                            onChange={() => toggleMultiItem(item)}
                            // The cell around it toggles too: without this a click on the box itself
                            // toggled twice and selected nothing (owner P0, 2026-12-01).
                            onClick={(e) => e.stopPropagation()}
                            aria-label={`Select ${item.item_code}`}
                          />
                        </td>
                      )}
                      <td style={{ padding: '8px 12px', fontWeight: 600, fontFamily: 'monospace', fontSize: 'var(--text-sm)' }}>
                        <HighlightText text={item.item_code} query={search} />
                      </td>
                      <td style={{ padding: '8px 12px', fontSize: 'var(--text-sm)' }}>
                        {item.item_name && item.item_name.trim() && item.item_name.trim().toLowerCase() !== item.item_description.trim().toLowerCase() && (
                          <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-muted)', fontWeight: 500 }}>
                            <HighlightText text={item.item_name} query={search} />
                          </div>
                        )}
                        <HighlightText text={item.item_description} query={search} />
                      </td>
                      <td style={{ padding: '8px 12px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                        <HighlightText text={item.item_specification} query={search} />
                      </td>
                      <td style={{ padding: '8px 12px', fontSize: 'var(--text-xs)' }}>
                        {isUnclassifiedUnder(item, indentTypeId) ? (
                          <Badge tone="warning" title="No Indent Type in Item Master column L: saved with a warning">Unclassified</Badge>
                        ) : (
                          (item as { item_type_name?: string }).item_type_name || (item as { main_group_name?: string }).main_group_name || '—'
                        )}
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'center', fontSize: 'var(--text-xs)' }}>
                        {item.uom_code || '—'}
                      </td>
                      <td style={{ padding: '8px 12px', fontFamily: 'monospace', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                        {item.hsn_code || '—'}
                      </td>
                      <td style={{ padding: '8px 12px', textAlign: 'right' }}>
                        <Badge tone={stockNum > 0 ? 'success' : 'neutral'}>
                          {stockNum.toFixed(1)}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Modal>
  );
}
