/**
 * Spreadsheet-like keyboard navigation for the ERP's forms and editable grids
 * (owner directive 8-Dec-2026: "as soon as we type something in a cell and press
 * the Down arrow, the cursor should come to the cell below").
 *
 * ONE mechanism. `installKeyboardNav()` (main.tsx) puts a single keydown listener
 * on the document. It runs after the React handlers, so a control that uses an
 * arrow key itself (a picker's list, a menu, the tabs) has already done so and
 * called preventDefault: the key is then left alone. The PO, Indent and GRN forms
 * also wire `onKeyDown={handleFormKeyDown}` (Enter moves to the next field there,
 * as before); their arrow keys run the same code, and each key press is handled
 * once, by whichever of the two sees it first.
 *
 * Editable grid (a control inside a table cell):
 * - Up / Down: the control in the SAME column of the previous / next row. Rows with
 *   nothing to fill in that column are skipped (a heading row, a text-only or a
 *   disabled cell); colSpan and rowSpan are respected; the move stays in the body of
 *   the same table (never into its header, another table, or out of a dialog) and
 *   steps over a line's expanded details panel.
 * - Left / Right: the previous / next control of the row once the caret is at the
 *   start / end of the text, or the whole text is selected (a cell just arrived at:
 *   one key press per cell, as in a spreadsheet); at once for number, date,
 *   drop-down, picker and tick-box cells.
 * - A number or date cell never changes its value on Up / Down.
 * Ordinary form (a labelled field, a dialog, a <form>; a details panel in a grid):
 * - Up / Down: the previous / next field.
 * The control moved to has its text selected, so typing replaces it.
 *
 * Left alone: typing; the caret inside text that is not at an edge; a textarea's
 * lines (it is left only from the very start of its text with Up, the very end with
 * Down); a drop-down list's own Up / Down (it still chooses its option); comboboxes,
 * autocomplete and suggestion boxes, listboxes, menus, tabs and radio groups;
 * anything inside [data-kbd-nav="off"] (the item picker dialog); Tab; Enter (as
 * before); Ctrl / Alt / Meta / Shift + arrow; IME composition.
 */
import type React from 'react';

/** The controls Enter moves between (handleFormKeyDown; unchanged). */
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

/* ═══════════════════════════ WHAT THE ARROWS MAY DO ═══════════════════ */

/** How the arrow keys treat a control; see navKind. */
export type NavKind = 'text' | 'textarea' | 'number' | 'date' | 'select' | 'checkbox' | 'picker';

const ARROW_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const TEXT_TYPES: ReadonlySet<string> = new Set(['text', 'search', 'tel', 'url', 'email', 'password']);
const DATE_TYPES: ReadonlySet<string> = new Set(['date', 'datetime-local', 'month', 'week', 'time']);

/** Widgets that use the arrow keys themselves: a key pressed inside one is theirs. */
const ARROW_OWNER_ROLES: ReadonlySet<string> = new Set([
  'combobox', 'listbox', 'option', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tablist', 'tab', 'radiogroup', 'radio', 'tree', 'treegrid', 'treeitem', 'grid', 'gridcell',
  'slider', 'spinbutton', 'toolbar',
]);

const tagOf = (el: Element | null | undefined): string =>
  (el && typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '');
const attr = (el: Element, name: string): string | null =>
  (typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
const hasClass = (el: Element, name: string): boolean => Boolean(el.classList?.contains(name));
const isCell = (el: Element): boolean => tagOf(el) === 'TD' || tagOf(el) === 'TH';
const isDialog = (el: Element): boolean => attr(el, 'role') === 'dialog' || attr(el, 'role') === 'alertdialog';

/** `el` or its nearest ancestor below `stop` (exclusive) that `test` accepts. */
function closestWhere(el: Element | null, test: (n: Element) => boolean, stop?: Element | null): Element | null {
  for (let n = el; n && n !== stop; n = n.parentElement) if (test(n)) return n;
  return null;
}

/**
 * What the arrows may do with `el`, or null for a control whose arrows are its own
 * (a radio, a range, a file box) and for anything that is not a control. A
 * picker's closed trigger (SearchSelect: item, supplier, machine, location...) is a
 * cell like any other.
 */
export function navKind(el: EventTarget | Element | null | undefined): NavKind | null {
  const e = el as Element | null | undefined;
  const tag = tagOf(e);
  if (!e || !tag) return null;
  if (tag === 'TEXTAREA') return 'textarea';
  if (tag === 'SELECT') return 'select';
  if (tag === 'BUTTON') return attr(e, 'aria-haspopup') === 'listbox' ? 'picker' : null;
  if (tag !== 'INPUT') return null;
  const type = String((e as HTMLInputElement).type || attr(e, 'type') || 'text').toLowerCase();
  if (TEXT_TYPES.has(type)) return 'text';
  if (type === 'number') return 'number';
  if (DATE_TYPES.has(type)) return 'date';
  if (type === 'checkbox') return 'checkbox';
  return null;
}

const isRendered = (el: Element): boolean =>
  typeof el.getClientRects !== 'function' || el.getClientRects().length > 0;

/** Hidden from the user (aria-hidden, inert) or kept out of the arrow keys on purpose. */
const outOfReach = (el: Element): boolean => closestWhere(el, (n) =>
  attr(n, 'aria-hidden') === 'true' || attr(n, 'inert') !== null || attr(n, 'data-kbd-nav') === 'off') !== null;

/** A control an arrow key may move to: on screen, enabled and editable. */
export function isNavTarget(el: Element): boolean {
  const kind = navKind(el);
  if (!kind) return false;
  const box = el as HTMLInputElement;
  if (box.disabled) return false;
  if (box.readOnly && (kind === 'text' || kind === 'number' || kind === 'date' || kind === 'textarea')) return false;
  return isRendered(el) && !outOfReach(el);
}

/** The arrows belong to the control or a widget around it: a combobox, a suggestion box, a list, a menu... */
function arrowsBelongToWidget(el: Element): boolean {
  const auto = attr(el, 'aria-autocomplete');
  if (auto && auto !== 'none') return true;
  if (tagOf(el) === 'INPUT' && attr(el, 'list') !== null) return true; // a <datalist> suggestion box
  if (attr(el, 'aria-expanded') === 'true') return true; // a trigger whose list is open
  return closestWhere(el, (n) => {
    const role = attr(n, 'role');
    return (role !== null && ARROW_OWNER_ROLES.has(role)) || attr(n, 'data-kbd-nav') === 'off';
  }) !== null;
}

/** A box for a number: Up / Down would step its value (components/ui.tsx Input already stops that). */
function isNumericBox(el: Element): boolean {
  const box = el as HTMLInputElement;
  const mode = String(box.inputMode || attr(el, 'inputmode') || '');
  return navKind(el) === 'number' || mode === 'numeric' || mode === 'decimal' || hasClass(el, 'input-num');
}

interface CaretLike {
  value?: string | null;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

/**
 * True when the caret sits at that edge of the text with nothing selected, or the
 * box has no caret to keep (a number or a date box reports none). With
 * `wholeSelectionCounts`, the whole text selected counts as both edges: the cell
 * was just arrived at (a move, Enter or Tab selects it), as in a spreadsheet.
 */
export function caretAtEdge(box: CaretLike, edge: 'start' | 'end', wholeSelectionCounts = false): boolean {
  let start: number | null | undefined;
  let end: number | null | undefined;
  try {
    start = box.selectionStart;
    end = box.selectionEnd;
  } catch {
    return true;
  }
  if (start == null || end == null) return true;
  const length = String(box.value ?? '').length;
  if (wholeSelectionCounts && start === 0 && end === length) return true;
  if (start !== end) return false;
  return edge === 'start' ? start === 0 : start === length;
}

/** The arrow may leave this text box: the caret is at that edge (a several-line text must really be at it). */
function mayLeaveText(box: HTMLElement, kind: NavKind, edge: 'start' | 'end'): boolean {
  const value = String((box as HTMLInputElement).value ?? '');
  return caretAtEdge(box as HTMLInputElement, edge, kind !== 'textarea' || !value.includes('\n'));
}

/* ═══════════════════════════ GRID GEOMETRY (pure) ═════════════════════ */

/**
 * The column each cell starts at, row by row, as the browser lays the table out:
 * colSpan widens a cell, rowSpan reserves its columns in the rows below.
 */
export function layoutColumns(rows: ReadonlyArray<ReadonlyArray<{ colSpan?: number; rowSpan?: number }>>): number[][] {
  const taken: Array<Set<number>> = rows.map(() => new Set<number>());
  return rows.map((cells, r) => {
    let col = 0;
    return cells.map((cell) => {
      while (taken[r]!.has(col)) col += 1;
      const start = col;
      const colSpan = Math.max(1, Math.trunc(Number(cell.colSpan) || 1));
      const rowSpan = Math.max(1, Math.trunc(Number(cell.rowSpan) || 1));
      for (let dr = 0; dr < rowSpan && r + dr < rows.length; dr += 1) {
        for (let dc = 0; dc < colSpan; dc += 1) taken[r + dr]!.add(start + dc);
      }
      col = start + colSpan;
      return start;
    });
  });
}

/**
 * The nearest row above (step -1) or below (step 1) `fromRow` whose cell covering
 * `column` is `usable`; rows with no such cell are skipped. Null at the edge.
 */
export function findVerticalCell(
  starts: ReadonlyArray<ReadonlyArray<number>>,
  spans: ReadonlyArray<ReadonlyArray<number>>,
  fromRow: number,
  column: number,
  step: 1 | -1,
  usable: (row: number, cell: number) => boolean,
): { row: number; cell: number } | null {
  for (let r = fromRow + step; r >= 0 && r < starts.length; r += step) {
    const i = starts[r]!.findIndex((s, j) => s <= column && column < s + Math.max(1, spans[r]?.[j] ?? 1));
    if (i >= 0 && usable(r, i)) return { row: r, cell: i };
  }
  return null;
}

/* ═══════════════════════════ THE MOVES ════════════════════════════════ */

/** An arrow key's move: focus, with the whole text selected so typing replaces it, as in a spreadsheet. */
function moveFocus(el: HTMLElement): void {
  if (typeof el.focus === 'function') el.focus();
  const kind = navKind(el);
  const box = el as HTMLInputElement;
  if ((kind === 'text' || kind === 'number' || kind === 'textarea') && typeof box.select === 'function') {
    try {
      box.select();
    } catch {
      // a box that cannot select its text keeps the caret where focus put it
    }
  }
  clearOfStickyRows(el);
}

/**
 * Focus scrolls a cell into its table's scroll box, but not clear of the header
 * and footer rows that stick to that box's edges: moving up a long grid (the label
 * quantities, PO lines) hid the cell under the header. This scrolls it out.
 */
function clearOfStickyRows(el: HTMLElement): void {
  if (typeof getComputedStyle !== 'function' || typeof el.getBoundingClientRect !== 'function') return;
  const table = tableOf(el);
  if (!table) return;
  let scroller: HTMLElement | null = table.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }
  if (!scroller) return;
  const stuck = (section: Element | null): number => {
    const first = section?.querySelector('th, td');
    return section && first && getComputedStyle(first).position === 'sticky' ? section.getBoundingClientRect().height : 0;
  };
  const view = scroller.getBoundingClientRect();
  const cell = el.getBoundingClientRect();
  const top = view.top + stuck(table.querySelector(':scope > thead'));
  const bottom = view.bottom - stuck(table.querySelector(':scope > tfoot'));
  if (cell.top < top) scroller.scrollTop -= top - cell.top;
  else if (cell.bottom > bottom) scroller.scrollTop += Math.min(cell.bottom - bottom, cell.top - top);
}

const controlsIn = (root: Element, keep: (c: HTMLElement) => boolean): HTMLElement[] =>
  Array.from(root.querySelectorAll<HTMLElement>('input, select, textarea, button')).filter(keep);

const tableOf = (el: Element): Element | null => closestWhere(el, (n) => tagOf(n) === 'TABLE');

/** The table a row belongs to (directly or through its thead / tbody / tfoot). */
function tableOfRow(tr: Element): Element | null {
  const parent = tr.parentElement;
  if (!parent) return null;
  const tag = tagOf(parent);
  if (tag === 'TABLE') return parent;
  if ((tag === 'TBODY' || tag === 'THEAD' || tag === 'TFOOT') && tagOf(parent.parentElement) === 'TABLE') return parent.parentElement;
  return null;
}

const childElements = (el: Element): Element[] => Array.from(el.children ?? []);
const rowsOf = (section: Element): Element[] => childElements(section).filter((r) => tagOf(r) === 'TR');
const cellsOf = (tr: Element): Element[] => childElements(tr).filter(isCell);

/** The rows a vertical move may visit: a header cell's header rows, else the body then the footer rows, as shown. */
function gridRows(table: Element, header: boolean): Element[] {
  const head: Element[] = [];
  const body: Element[] = [];
  const foot: Element[] = [];
  for (const child of childElements(table)) {
    const tag = tagOf(child);
    if (tag === 'TR') body.push(child);
    else if (tag === 'TBODY') body.push(...rowsOf(child));
    else if (tag === 'THEAD') head.push(...rowsOf(child));
    else if (tag === 'TFOOT') foot.push(...rowsOf(child));
  }
  return (header ? head : [...body, ...foot]).filter(isRendered);
}

/** The controls of a cell or a row that belong to `table` (not to a table nested in it). */
const gridControls = (root: Element, table: Element, source: Element): HTMLElement[] =>
  controlsIn(root, (c) => (c === source || isNavTarget(c)) && tableOf(c) === table);

/** A cell holding a small form: a line's expanded details (GRN batch, labels, location...). */
const isPanelCell = (cell: Element): boolean =>
  cell.querySelector('.form-grid, form') !== null || cell.querySelectorAll('.field').length > 1;

const spanOf = (cell: Element, name: 'colSpan' | 'rowSpan'): number =>
  Math.max(1, Math.trunc(Number((cell as HTMLTableCellElement)[name]) || 1));

/** The parts of a keydown event the navigation reads (a DOM KeyboardEvent is one). */
export interface ArrowKeyEvent {
  key: string;
  target: EventTarget | null;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
  preventDefault(): void;
}

function gridMove(ev: ArrowKeyEvent, target: HTMLElement, kind: NavKind, cell: Element, tr: Element, table: Element): boolean {
  const key = ev.key;
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    // A drop-down chooses its option with Up / Down, as it always has.
    if (kind === 'select') return false;
    if (kind === 'textarea' && !mayLeaveText(target, kind, key === 'ArrowUp' ? 'start' : 'end')) return false;
    const rows = gridRows(table, tagOf(tr.parentElement) === 'THEAD');
    const rowIndex = rows.indexOf(tr);
    const cellRows = rows.map(cellsOf);
    const cellIndex = rowIndex >= 0 ? cellRows[rowIndex]!.indexOf(cell) : -1;
    let dest: HTMLElement | undefined;
    if (cellIndex >= 0) {
      const starts = layoutColumns(cellRows.map((cells) => cells.map((c) => ({ colSpan: spanOf(c, 'colSpan'), rowSpan: spanOf(c, 'rowSpan') }))));
      const spans = cellRows.map((cells) => cells.map((c) => spanOf(c, 'colSpan')));
      const others = (c: Element) => gridControls(c, table, target).filter((b) => b !== target);
      const found = findVerticalCell(starts, spans, rowIndex, starts[rowIndex]![cellIndex]!, key === 'ArrowDown' ? 1 : -1,
        (r, i) => !isPanelCell(cellRows[r]![i]!) && others(cellRows[r]![i]!).length > 0);
      if (found) {
        // The k-th control of a cell goes to the k-th of the cell below (or its last).
        const slot = Math.max(0, gridControls(cell, table, target).indexOf(target));
        const boxes = others(cellRows[found.row]![found.cell]!);
        dest = boxes[Math.min(slot, boxes.length - 1)];
      }
    }
    if (dest) {
      ev.preventDefault();
      moveFocus(dest);
      return true;
    }
    // At the top or bottom of the grid a number or a date still never steps.
    if (kind === 'number' || kind === 'date') ev.preventDefault();
    return false;
  }

  // Left / Right: inside the text the caret moves as usual.
  if ((kind === 'text' || kind === 'textarea') && !mayLeaveText(target, kind, key === 'ArrowLeft' ? 'start' : 'end')) {
    return false;
  }
  const row = gridControls(tr, table, target);
  const index = row.indexOf(target);
  const dest = index >= 0 ? row[index + (key === 'ArrowRight' ? 1 : -1)] : undefined;
  if (dest) {
    ev.preventDefault();
    moveFocus(dest);
    return true;
  }
  // In a grid, Left / Right never change a drop-down's choice (Windows does that to a closed list).
  if (kind === 'select') ev.preventDefault();
  return false;
}

/** The first control of the nearest grid row above / below a details panel: the way out of it. */
function rowBeside(table: Element, tr: Element, step: 1 | -1, source: Element): HTMLElement | undefined {
  const rows = gridRows(table, false);
  for (let r = rows.indexOf(tr) + step; r >= 0 && r < rows.length; r += step) {
    for (const c of cellsOf(rows[r]!)) {
      if (isPanelCell(c)) continue;
      const first = gridControls(c, table, source).find((b) => b !== source);
      if (first) return first;
    }
  }
  return undefined;
}

function formMove(
  ev: ArrowKeyEvent, target: HTMLElement, kind: NavKind, scope: Element, fieldsOnly: boolean,
  panel: { table: Element; tr: Element } | null,
): boolean {
  const key = ev.key;
  // Left / Right are the caret's in a form; a drop-down keeps Up / Down for its options.
  if ((key !== 'ArrowUp' && key !== 'ArrowDown') || kind === 'select') return false;
  if (kind === 'textarea' && !mayLeaveText(target, kind, key === 'ArrowUp' ? 'start' : 'end')) return false;
  const step = key === 'ArrowDown' ? 1 : -1;
  const fields = controlsIn(scope, (c) => (c === target || isNavTarget(c))
    // a grid inside the form has its own moves
    && closestWhere(c, isCell, scope) === null
    && (!fieldsOnly || closestWhere(c, (n) => hasClass(n, 'field'), scope) !== null));
  const index = fields.indexOf(target);
  let dest = index >= 0 ? fields[index + step] : undefined;
  if (!dest && panel) dest = rowBeside(panel.table, panel.tr, step, target);
  if (dest) {
    ev.preventDefault();
    moveFocus(dest);
    return true;
  }
  if (kind === 'number') ev.preventDefault();
  return false;
}

/**
 * Moves focus for a plain arrow key pressed in a form control, as described at the
 * top of this file. Returns true when focus moved. It may also call preventDefault
 * without moving: a number in a grid never steps on Up / Down, a drop-down in a
 * grid never changes on Left / Right.
 */
export function navigateByArrow(ev: ArrowKeyEvent): boolean {
  if (!ARROW_KEYS.has(ev.key)) return false;
  if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return false;
  if (ev.isComposing || ev.keyCode === 229) return false;
  const target = ev.target as HTMLElement | null;
  const kind = navKind(target);
  if (!target || !kind) return false;
  const vertical = ev.key === 'ArrowUp' || ev.key === 'ArrowDown';
  // Used already by the control's own handler. A number box's own guard (components/ui.tsx
  // Input) only stops its value stepping: the move is still wanted there.
  if (ev.defaultPrevented && !(vertical && isNumericBox(target))) return false;
  if (arrowsBelongToWidget(target)) return false;

  const cell = closestWhere(target, isCell);
  const tr = cell?.parentElement ?? null;
  const table = tr && tagOf(tr) === 'TR' ? tableOfRow(tr) : null;
  if (cell && tr && table) {
    if (isPanelCell(cell)) return formMove(ev, target, kind, cell, false, { table, tr });
    return gridMove(ev, target, kind, cell, tr, table);
  }

  // An ordinary form: a dialog, a <form>, or a labelled field (components/ui.tsx Field).
  // A list's search box or page-size box outside all of them keeps its keys.
  const dialog = closestWhere(target, isDialog);
  const form = closestWhere(target, (n) => tagOf(n) === 'FORM');
  if (!dialog && !form && !closestWhere(target, (n) => hasClass(n, 'field'))) return false;
  let scope: Element | null = dialog ?? form
    ?? closestWhere(target, (n) => hasClass(n, 'card'))
    ?? closestWhere(target, (n) => hasClass(n, 'form-grid'));
  if (!scope) {
    scope = target;
    while (scope.parentElement) scope = scope.parentElement;
  }
  return formMove(ev, target, kind, scope, !dialog && !form, null);
}

/* ═══════════════════════════ WIRING ═══════════════════════════════════ */

/** Key presses already handled: the form's own handler and the document listener share one press. */
const handledPresses = new WeakSet<object>();

function claim(press: object): boolean {
  if (handledPresses.has(press)) return false;
  handledPresses.add(press);
  return true;
}

/** The listener installKeyboardNav puts on the document (exported for the tests). */
export function handleDocumentKeyDown(e: KeyboardEvent): void {
  if (!ARROW_KEYS.has(e.key) || !claim(e)) return;
  navigateByArrow(e);
}

const installedOn = new WeakSet<object>();

/**
 * Turns the arrow-key navigation on for the whole app (once, from main.tsx).
 * Returns a function that turns it off again.
 */
export function installKeyboardNav(doc: Document | undefined = typeof document !== 'undefined' ? document : undefined): () => void {
  if (!doc || installedOn.has(doc)) return () => {};
  installedOn.add(doc);
  doc.addEventListener('keydown', handleDocumentKeyDown);
  return () => {
    doc.removeEventListener('keydown', handleDocumentKeyDown);
    installedOn.delete(doc);
  };
}

/**
 * The PO, Indent and GRN forms' key handler. Enter moves to the next editable
 * field (it never submits; a textarea keeps its new line, a button its click),
 * as before. The arrow keys go to navigateByArrow, once per key press.
 */
export function handleFormKeyDown(
  e: React.KeyboardEvent<HTMLElement>,
  container?: HTMLElement | null,
) {
  const target = e.target as HTMLElement;
  if (!target || typeof target.closest !== 'function') return;
  const native = (e as { nativeEvent?: KeyboardEvent }).nativeEvent;
  const press: object = native ?? e;

  if (ARROW_KEYS.has(e.key)) {
    if (!claim(press)) return;
    navigateByArrow({
      key: e.key,
      target: e.target,
      ctrlKey: e.ctrlKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      isComposing: native?.isComposing,
      keyCode: native?.keyCode,
      defaultPrevented: Boolean(e.defaultPrevented || native?.defaultPrevented),
      preventDefault: () => e.preventDefault(),
    });
    return;
  }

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

  // Enter -> move to the next editable field; once per press, and not when a control
  // inside (a picker's list choosing an item) has used the Enter already.
  if (e.key === 'Enter') {
    if (e.defaultPrevented || !claim(press)) return;
    e.preventDefault();
    const editables = Array.from(root.querySelectorAll<HTMLElement>(EDITABLE_SELECTOR))
      .filter((el) => el.offsetParent !== null); // only visible elements

    const currentIndex = editables.indexOf(target);
    if (currentIndex >= 0 && currentIndex < editables.length - 1) {
      focusAndSelect(editables[currentIndex + 1]!);
    }
  }
}

const NON_ROW_INTERACTIVE = 'input, textarea, select, option, button, a, [contenteditable="true"], [role="button"], [role="textbox"]';

export function isEditableOrInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  return Boolean(el.closest(NON_ROW_INTERACTIVE));
}

/**
 * Keyboard handler for selectable/clickable table rows (`tr[tabIndex={0}]`):
 * - Space: toggles selection (`onToggle`) and calls `preventDefault()` so the page/scroll container
 *   never jumps, while leaving search boxes, quantity inputs, dropdowns, buttons, links, and
 *   direct checkbox inputs untouched.
 * - ArrowUp / ArrowDown: moves focus between sibling focusable `tr[tabindex="0"]` rows.
 * - Enter: triggers `onEnter` if provided.
 */
export function handleSelectableRowKeyDown(
  e: React.KeyboardEvent<HTMLTableRowElement>,
  opts: {
    onToggle?: () => void;
    onEnter?: () => void;
    disabled?: boolean;
  },
) {
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  const target = e.target as HTMLElement | null;

  if (target && target !== e.currentTarget && isEditableOrInteractiveTarget(target)) {
    return;
  }

  if (e.key === ' ' || e.code === 'Space') {
    if (opts.onToggle) {
      e.preventDefault();
      if (!opts.disabled) opts.onToggle();
    }
    return;
  }

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const tbody = e.currentTarget.closest('tbody');
    if (!tbody) return;
    const focusables = Array.from(tbody.querySelectorAll<HTMLTableRowElement>('tr[tabindex="0"]'))
      .filter((r) => r.offsetParent !== null);
    const idx = focusables.indexOf(e.currentTarget);
    if (idx < 0) return;
    const nextIdx = e.key === 'ArrowDown' ? idx + 1 : idx - 1;
    if (nextIdx >= 0 && nextIdx < focusables.length) {
      e.preventDefault();
      focusables[nextIdx]!.focus();
      focusables[nextIdx]!.scrollIntoView({ block: 'nearest' });
    }
    return;
  }

  if (e.key === 'Enter' && e.target === e.currentTarget) {
    if (opts.onEnter) {
      e.preventDefault();
      opts.onEnter();
    }
  }
}
