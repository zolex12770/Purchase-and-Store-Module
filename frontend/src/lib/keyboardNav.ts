/**
 * Keyboard navigation for data entry forms and grids.
 *
 * Implements:
 * - Enter advances focus to next editable field (prevents accidental form submission).
 * - Arrow Up / Down moves to adjacent editable field / same column in table rows.
 * - Arrow Left / Right moves between adjacent editable grid cells when cursor is at edge.
 * - Preserves native multiline textarea, select/dropdown navigation, text selection.
 * - Tab / Shift+Tab unaffected.
 */
import type React from 'react';

export const EDITABLE_SELECTOR = [
  'input:not([disabled]):not([readonly]):not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"])',
  'select:not([disabled])',
  'textarea:not([disabled]):not([readonly])',
  '[contenteditable="true"]',
].join(', ');

export function isCursorAtStart(input: HTMLInputElement): boolean {
  if (input.type === 'number' || input.type === 'date' || input.type === 'checkbox' || input.type === 'radio') {
    return true;
  }
  try {
    return input.selectionStart === 0 && input.selectionEnd === 0;
  } catch {
    return true;
  }
}

export function isCursorAtEnd(input: HTMLInputElement): boolean {
  if (input.type === 'number' || input.type === 'date' || input.type === 'checkbox' || input.type === 'radio') {
    return true;
  }
  try {
    return input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
  } catch {
    return true;
  }
}

export function focusAndSelect(el: HTMLElement) {
  if (typeof el.focus === 'function') {
    el.focus();
  }
  const inputEl = el as HTMLInputElement;
  if (typeof inputEl.select === 'function' && (inputEl.type === 'text' || inputEl.type === 'number' || inputEl.type === 'search' || !inputEl.type)) {
    try {
      inputEl.select();
    } catch {
      // Some inputs don't support select()
    }
  }
}

/**
 * Handles keyboard navigation inside a form or table container.
 */
export function handleFormKeyDown(
  e: React.KeyboardEvent<HTMLElement>,
  container?: HTMLElement | null,
) {
  const target = e.target as HTMLElement;
  if (!target || typeof target.closest !== 'function') return;

  const root = container
    || (target.closest('form') as HTMLElement)
    || (target.closest('.card') as HTMLElement)
    || (typeof document !== 'undefined' ? document.body : null);
  if (!root) return;

  // Ignore Tab, modifiers (Ctrl, Alt, Meta)
  if (e.key === 'Tab' || e.ctrlKey || e.altKey || e.metaKey) {
    return;
  }

  // Textarea Enter creates newlines
  if (e.key === 'Enter' && target.tagName === 'TEXTAREA') {
    return;
  }

  // Buttons handle their own Enter
  if (e.key === 'Enter' && target.tagName === 'BUTTON') {
    return;
  }

  // 1. Enter Key -> move to next editable field
  if (e.key === 'Enter') {
    e.preventDefault();
    const editables = Array.from(root.querySelectorAll<HTMLElement>(EDITABLE_SELECTOR))
      .filter((el) => el.offsetParent !== null); // only visible elements

    const currentIndex = editables.indexOf(target);
    if (currentIndex >= 0 && currentIndex < editables.length - 1) {
      focusAndSelect(editables[currentIndex + 1]!);
    }
    return;
  }

  // 2. Table row navigation (Arrow Up / Down / Left / Right)
  const td = target.closest('td');
  const tr = target.closest('tr');
  const tbody = tr?.parentElement;

  if (tr && tbody) {
    const rows = Array.from(tbody.querySelectorAll('tr')).filter((r) => r.offsetParent !== null && !r.classList.contains('grn-line-details'));
    const rowIndex = rows.indexOf(tr);

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      // Don't intercept inside open <select>
      if (target.tagName === 'SELECT') return;

      const targetRowIndex = e.key === 'ArrowDown' ? rowIndex + 1 : rowIndex - 1;
      if (targetRowIndex >= 0 && targetRowIndex < rows.length) {
        const targetRow = rows[targetRowIndex]!;
        // Try to find editable in the same column index or matching data-label
        const cellIndex = td ? Array.from(tr.children).indexOf(td) : -1;
        let nextTarget: HTMLElement | null = null;

        if (cellIndex >= 0 && targetRow.children[cellIndex]) {
          const targetCell = targetRow.children[cellIndex] as HTMLElement;
          nextTarget = targetCell.querySelector<HTMLElement>(EDITABLE_SELECTOR);
        }

        // If not found in same column, find first editable in that row
        if (!nextTarget) {
          nextTarget = targetRow.querySelector<HTMLElement>(EDITABLE_SELECTOR);
        }

        if (nextTarget) {
          e.preventDefault();
          focusAndSelect(nextTarget);
          return;
        }
      }
    }

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (target.tagName === 'SELECT') return;
      if (target instanceof HTMLInputElement) {
        const isStart = isCursorAtStart(target);
        const isEnd = isCursorAtEnd(target);

        if (e.key === 'ArrowLeft' && !isStart) return; // let native cursor move
        if (e.key === 'ArrowRight' && !isEnd) return; // let native cursor move
      }

      // Find adjacent editable in the same row
      const rowEditables = Array.from(tr.querySelectorAll<HTMLElement>(EDITABLE_SELECTOR))
        .filter((el) => el.offsetParent !== null);
      const idx = rowEditables.indexOf(target);

      if (e.key === 'ArrowLeft' && idx > 0) {
        e.preventDefault();
        focusAndSelect(rowEditables[idx - 1]!);
        return;
      }
      if (e.key === 'ArrowRight' && idx >= 0 && idx < rowEditables.length - 1) {
        e.preventDefault();
        focusAndSelect(rowEditables[idx + 1]!);
        return;
      }
    }
  }

  // Prevent ArrowUp/ArrowDown from mutating number inputs when not handled by table navigation
  // (e.g. inputs outside tables, or at table boundary where no adjacent row was found)
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && target instanceof HTMLInputElement && (target.type === 'number' || target.inputMode === 'numeric' || target.inputMode === 'decimal')) {
    e.preventDefault();
  }
}
