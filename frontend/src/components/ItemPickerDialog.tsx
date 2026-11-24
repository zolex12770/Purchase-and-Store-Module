/**
 * ItemPickerDialog — Enlarged, professional item search & selection dialog (WP-IND / WP-PO).
 *
 * Replaces cramped item dropdowns with a spacious, keyboard-navigable selection modal.
 * Features:
 *   - Search across Item Code, Description, and Specification simultaneously
 *   - Category / Type filtering
 *   - Full details visible: Code, Description, Specification, Category, UOM, HSN, Live Stock, Min/Max
 *   - Highlight search matches in real-time
 *   - Keyboard navigation (Arrow keys, Enter to select, Escape to close)
 *   - Mouse single-click or double-click selection
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search, X, Check, Package, AlertCircle } from 'lucide-react';
import { Modal, Button, Badge, SkeletonTable } from './ui';
import { api, qs } from '../lib/api';
import { useDebounced } from './simple';
import type { ItemOption } from '../lib/masters';

export interface ItemPickerDialogProps {
  open: boolean;
  onClose: () => void;
  onSelect: (item: ItemOption) => void;
  selectedId?: number | null;
  indentTypeId?: number | null;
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
  selectedId,
  indentTypeId,
  excludeIds,
  title = 'Select Item from Master',
}: ItemPickerDialogProps) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [selectedIndex, setSelectedIndex] = useState<number>(-1);
  const [page, setPage] = useState(1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const tableContainerRef = useRef<HTMLDivElement>(null);

  const PAGE_SIZE = 250;
  const debouncedSearch = useDebounced(search.trim(), 200);

  // Reset page when search, category, or indentTypeId changes
  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, category, indentTypeId, open]);

  const { data: items = [], isLoading, error } = useQuery({
    queryKey: ['items', 'picker-search', debouncedSearch, indentTypeId, category, page],
    queryFn: () =>
      api.get<ItemOption[]>(
        `/items/search${qs({
          q: debouncedSearch || undefined,
          indentTypeId: indentTypeId ?? undefined,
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

  // Focus search input when dialog opens
  useEffect(() => {
    if (open) {
      setSearch('');
      setCategory('');
      setSelectedIndex(-1);
      setTimeout(() => searchInputRef.current?.focus(), 50);
    }
  }, [open]);

  // Keep selectedIndex valid when results change
  useEffect(() => {
    if (availableItems.length === 0) {
      setSelectedIndex(-1);
    } else if (selectedId != null) {
      const idx = availableItems.findIndex((it) => it.id === selectedId);
      setSelectedIndex(idx >= 0 ? idx : 0);
    } else if (selectedIndex === -1 || selectedIndex >= availableItems.length) {
      setSelectedIndex(0);
    }
  }, [availableItems, selectedId]);

  // Scroll active row into view
  useEffect(() => {
    if (selectedIndex >= 0 && tableContainerRef.current) {
      const rows = tableContainerRef.current.querySelectorAll('tbody tr');
      const targetRow = rows[selectedIndex] as HTMLElement | undefined;
      if (targetRow) {
        targetRow.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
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
          onSelect(item);
          onClose();
        }
      }
    }
  };

  const handleRowClick = (_item: ItemOption, idx: number) => {
    setSelectedIndex(idx);
  };

  const handleRowDoubleClick = (item: ItemOption) => {
    onSelect(item);
    onClose();
  };

  const activeItem = selectedIndex >= 0 && selectedIndex < availableItems.length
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
        </div>
      }
      subtitle="Search by item code, description, or specification. Use arrow keys to navigate and Enter to select."
      footer={
        <div className="row justify-between items-center w-full" style={{ width: '100%' }}>
          <div className="row items-center" style={{ gap: 12, fontSize: 'var(--text-sm)', color: 'var(--text-muted)', minWidth: 0, flex: 1 }}>
            {activeItem ? (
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
            <Button
              variant="primary"
              disabled={!activeItem}
              icon={<Check size={14} />}
              onClick={() => {
                if (activeItem) {
                  onSelect(activeItem);
                  onClose();
                }
              }}
            >
              Select Item
            </Button>
          </div>
        </div>
      }
    >
      <div className="stack" style={{ gap: 12 }}>
        {/* Search & Filter Bar */}
        <div className="row items-center" style={{ gap: 12 }}>
          <div className="grow row items-center search-box" style={{ position: 'relative' }}>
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

          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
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
                  ? 'No items available for this Indent Type.'
                  : 'No matching items found'}
              </div>
              <div style={{ fontSize: 'var(--text-sm)', marginTop: 4 }}>
                {search || category
                  ? 'Try adjusting your search terms or filters.'
                  : indentTypeId != null
                  ? 'No items in the Item Master are mapped to this Indent Type.'
                  : 'Item Master contains no items matching the current criteria.'}
              </div>
            </div>
          ) : (
            <table className="table w-full" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ background: 'var(--surface-sunken, #f8fafc)', borderBottom: '1px solid var(--border-subtle, #e2e8f0)', position: 'sticky', top: 0, zIndex: 1 }}>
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
                  const isSelected = idx === selectedIndex;
                  const isDbSelected = item.id === selectedId;
                  const stockNum = Number(item.live_stock_qty ?? 0);

                  return (
                    <tr
                      key={item.id}
                      onClick={() => handleRowClick(item, idx)}
                      onDoubleClick={() => handleRowDoubleClick(item)}
                      style={{
                        cursor: 'pointer',
                        background: isSelected
                          ? 'var(--primary-50, #fef3c7)'
                          : isDbSelected
                          ? 'var(--surface-hover, #f1f5f9)'
                          : idx % 2 === 1
                          ? 'var(--surface-zebra, #fafafa)'
                          : 'transparent',
                        outline: isSelected ? '1px solid var(--primary-400, #f59e0b)' : 'none',
                        transition: 'background 0.1s ease',
                      }}
                    >
                      <td style={{ padding: '8px 12px', fontWeight: 600, fontFamily: 'monospace', fontSize: 'var(--text-sm)' }}>
                        <HighlightText text={item.item_code} query={search} />
                      </td>
                      <td style={{ padding: '8px 12px', fontSize: 'var(--text-sm)' }}>
                        <HighlightText text={item.item_description} query={search} />
                      </td>
                      <td style={{ padding: '8px 12px', fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                        <HighlightText text={item.item_specification} query={search} />
                      </td>
                      <td style={{ padding: '8px 12px', fontSize: 'var(--text-xs)' }}>
                        {(item as { item_type_name?: string }).item_type_name || (item as { main_group_name?: string }).main_group_name || '—'}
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
