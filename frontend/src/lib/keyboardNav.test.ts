import { describe, it, expect, beforeEach } from 'vitest';
import {
  isCursorAtStart, isCursorAtEnd, handleFormKeyDown, navigateByArrow, handleDocumentKeyDown, installKeyboardNav,
  layoutColumns, findVerticalCell, caretAtEdge, navKind, handleSelectableRowKeyDown,
} from './keyboardNav';

describe('keyboardNav', () => {
  describe('cursor boundary helpers', () => {
    it('detects cursor at start of text input', () => {
      const input = {
        type: 'text',
        value: 'hello',
        selectionStart: 0,
        selectionEnd: 0,
      } as unknown as HTMLInputElement;

      expect(isCursorAtStart(input)).toBe(true);
      expect(isCursorAtEnd(input)).toBe(false);
    });

    it('detects cursor at end of text input', () => {
      const input = {
        type: 'text',
        value: 'hello',
        selectionStart: 5,
        selectionEnd: 5,
      } as unknown as HTMLInputElement;

      expect(isCursorAtStart(input)).toBe(false);
      expect(isCursorAtEnd(input)).toBe(true);
    });

    it('detects cursor in middle of text input', () => {
      const input = {
        type: 'text',
        value: 'hello',
        selectionStart: 2,
        selectionEnd: 2,
      } as unknown as HTMLInputElement;

      expect(isCursorAtStart(input)).toBe(false);
      expect(isCursorAtEnd(input)).toBe(false);
    });

    it('treats number input as always at boundary for grid navigation', () => {
      const input = {
        type: 'number',
        value: '100',
      } as unknown as HTMLInputElement;

      expect(isCursorAtStart(input)).toBe(true);
      expect(isCursorAtEnd(input)).toBe(true);
    });
  });

  describe('handleFormKeyDown event logic', () => {
    it('ignores Tab, Ctrl, Alt, Meta modifiers', () => {
      let defaultPrevented = false;
      const event = {
        key: 'Tab',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        target: { closest: () => null },
        preventDefault: () => { defaultPrevented = true; },
      } as unknown as React.KeyboardEvent<HTMLElement>;

      handleFormKeyDown(event);
      expect(defaultPrevented).toBe(false);
    });

    it('does not prevent default on Enter inside TEXTAREA', () => {
      let defaultPrevented = false;
      const event = {
        key: 'Enter',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        target: { closest: () => null, tagName: 'TEXTAREA' },
        preventDefault: () => { defaultPrevented = true; },
      } as unknown as React.KeyboardEvent<HTMLElement>;

      handleFormKeyDown(event);
      expect(defaultPrevented).toBe(false);
    });

    it('does not prevent default on Enter inside BUTTON', () => {
      let defaultPrevented = false;
      const event = {
        key: 'Enter',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        target: { closest: () => null, tagName: 'BUTTON' },
        preventDefault: () => { defaultPrevented = true; },
      } as unknown as React.KeyboardEvent<HTMLElement>;

      handleFormKeyDown(event);
      expect(defaultPrevented).toBe(false);
    });

    it('advances focus to next editable on Enter', () => {
      let focused = false;
      let defaultPrevented = false;

      const el2 = {
        offsetParent: {},
        focus: () => { focused = true; },
        tagName: 'INPUT',
      };
      const el1 = {
        offsetParent: {},
        matches: () => true,
        tagName: 'INPUT',
        closest: () => ({
          querySelectorAll: () => [el1, el2],
        }),
      };

      const event = {
        key: 'Enter',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        target: el1,
        preventDefault: () => { defaultPrevented = true; },
      } as unknown as React.KeyboardEvent<HTMLElement>;

      handleFormKeyDown(event);
      expect(defaultPrevented).toBe(true);
      expect(focused).toBe(true);
    });

    it('leaves an Enter a control inside has already used (a picker choosing its item)', () => {
      let defaultPrevented = false;
      const el1 = { offsetParent: {}, tagName: 'INPUT', closest: () => ({ querySelectorAll: () => [el1] }) };
      const event = {
        key: 'Enter', ctrlKey: false, altKey: false, metaKey: false, defaultPrevented: true, target: el1,
        preventDefault: () => { defaultPrevented = true; },
      } as unknown as React.KeyboardEvent<HTMLElement>;
      handleFormKeyDown(event);
      expect(defaultPrevented).toBe(false);
    });
  });
});

/* ═══════════════ A tiny DOM: what keyboardNav reads (jsdom is not installed here) ═══════════════ */

let focused: FakeEl | null = null;

const PROPS = new Set(['value', 'type', 'disabled', 'readOnly', 'inputMode', 'colSpan', 'rowSpan', 'hidden', 'selectionStart', 'selectionEnd']);

class FakeEl {
  readonly tagName: string;
  parentElement: FakeEl | null = null;
  readonly children: FakeEl[] = [];
  private readonly attrs = new Map<string, string>();
  type = '';
  value = '';
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  disabled = false;
  readOnly = false;
  inputMode = '';
  colSpan = 1;
  rowSpan = 1;
  hidden = false;

  constructor(tag: string, props: Record<string, unknown> = {}, kids: FakeEl[] = []) {
    this.tagName = tag.toUpperCase();
    for (const [k, v] of Object.entries(props)) {
      if (PROPS.has(k)) (this as unknown as Record<string, unknown>)[k] = v;
      else this.attrs.set(k, String(v));
    }
    if (this.tagName === 'INPUT') {
      if (!this.type) this.type = 'text';
      this.attrs.set('type', this.type);
    }
    // The caret after typing: at the end of the text.
    if (!('selectionStart' in props)) {
      this.selectionStart = this.value.length;
      this.selectionEnd = this.value.length;
    }
    for (const kid of kids) {
      kid.parentElement = this;
      this.children.push(kid);
    }
  }

  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null; }
  hasAttribute(name: string): boolean { return this.attrs.has(name); }
  get classList() {
    const names = new Set((this.attrs.get('class') ?? '').split(/\s+/).filter(Boolean));
    return { contains: (c: string) => names.has(c) };
  }
  getClientRects(): unknown[] {
    for (let n: FakeEl | null = this; n; n = n.parentElement) if (n.hidden) return [];
    return [{}];
  }
  get offsetParent(): FakeEl | null { return this.getClientRects().length ? this.parentElement : null; }
  matches(selector: string): boolean {
    return selector.split(',').map((s) => s.trim()).some((s) => (s.startsWith('.') ? this.classList.contains(s.slice(1)) : this.tagName === s.toUpperCase()));
  }
  querySelectorAll(selector: string): FakeEl[] {
    const found: FakeEl[] = [];
    const walk = (n: FakeEl) => { for (const k of n.children) { if (k.matches(selector)) found.push(k); walk(k); } };
    walk(this);
    return found;
  }
  querySelector(selector: string): FakeEl | null { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): FakeEl | null {
    for (let n: FakeEl | null = this; n; n = n.parentElement) if (n.matches(selector)) return n;
    return null;
  }
  focus(): void { focused = this; }
  select(): void { this.selectionStart = 0; this.selectionEnd = this.value.length; }
}

const h = (tag: string, props: Record<string, unknown> = {}, ...kids: FakeEl[]) => new FakeEl(tag, props, kids);
const txt = (value = '', props: Record<string, unknown> = {}) => h('input', { type: 'text', value, ...props });
/** components/ui.tsx QtyInput: a text box for a number. */
const qtyBox = (value = '', props: Record<string, unknown> = {}) => h('input', { type: 'text', inputMode: 'decimal', class: 'input input-num', value, ...props });
/** A number box: the browser reports no caret for it. */
const num = (value = '', props: Record<string, unknown> = {}) => h('input', { type: 'number', value, selectionStart: null, selectionEnd: null, ...props });
const date = (value = '') => h('input', { type: 'date', value, selectionStart: null, selectionEnd: null });
const sel = () => h('select', { value: 'NOS', selectionStart: null, selectionEnd: null });
const area = (value = '', props: Record<string, unknown> = {}) => h('textarea', { value, ...props });
const tick = () => h('input', { type: 'checkbox', selectionStart: null, selectionEnd: null });
/** components/ui.tsx SearchSelect's closed trigger (item, supplier, machine...). */
const picker = (props: Record<string, unknown> = {}) => h('button', { 'aria-haspopup': 'listbox', 'aria-expanded': 'false', ...props });
const button = () => h('button', {});
const td = (...kids: FakeEl[]) => h('td', {}, ...kids);
const wide = (colSpan: number, ...kids: FakeEl[]) => h('td', { colSpan }, ...kids);
const tr = (...cells: FakeEl[]) => h('tr', {}, ...cells);

interface Press { moved: boolean; prevented: boolean }

function press(target: FakeEl, key: string, extra: Record<string, unknown> = {}): Press {
  focused = target;
  const ev = {
    key, target: target as unknown as EventTarget, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
    isComposing: false, keyCode: 0, defaultPrevented: false, ...extra,
    preventDefault() { ev.defaultPrevented = true; },
  };
  const moved = navigateByArrow(ev);
  return { moved, prevented: ev.defaultPrevented };
}

/** Pressing `key` in `from` moves focus to `to` (and takes the key from the browser). */
function expectMove(from: FakeEl, key: string, to: FakeEl, extra: Record<string, unknown> = {}) {
  const r = press(from, key, extra);
  expect(r.moved).toBe(true);
  expect(r.prevented).toBe(true);
  expect(focused).toBe(to);
}

/** Pressing `key` in `from` leaves focus there; `prevented` says if the browser's own action was stopped. */
function expectStay(from: FakeEl, key: string, prevented: boolean, extra: Record<string, unknown> = {}) {
  const r = press(from, key, extra);
  expect(r.moved).toBe(false);
  expect(r.prevented).toBe(prevented);
  expect(focused).toBe(from);
}

/* A PO-like line grid: # | Item | HSN | Qty | UOM | Rate | Remarks | Date | QC | (remove). */
function poGrid() {
  const c = {
    allTick: tick(),
    pick0: picker(), hsn0: txt('8501'), qty0: qtyBox('10'), uom0: sel(), rate0: num('12.5'), rem0: area('first line'), date0: date('2026-12-08'), qc0: tick(),
    pick1: picker(), qty1: qtyBox('5'), uom1: sel(), rate1: num('3'), rem1: area('a\nb'), date1: date(), qc1: tick(),
    pick3: picker(), hsn3: txt('7307'), qty3: qtyBox('1', { disabled: true }), rate3: num('1'),
    batch4: txt('B-1'), labels4: num('4'), loc4: picker(),
    pick5: picker(), hsn5: txt('8536'), qty5: qtyBox('7'), uom5: sel(), rate5: num('9'),
    wide6: txt('spans HSN and Qty'), rate6: num('2'),
    foot: txt('', { readOnly: true }),
    other: txt('another table'),
  };
  const grid = h('table', { class: 'table' },
    h('thead', {}, tr(h('th', {}, c.allTick), h('th'), h('th'), h('th'), h('th'), h('th'), h('th'), h('th'), h('th'), h('th'))),
    h('tbody', {},
      tr(td(), td(c.pick0, button()), td(c.hsn0), td(c.qty0), td(c.uom0), td(c.rate0), td(c.rem0), td(c.date0), td(c.qc0), td(button())),
      tr(td(), td(c.pick1), td(), td(c.qty1), td(c.uom1), td(c.rate1), td(c.rem1), td(c.date1), td(c.qc1), td(button())),
      tr(wide(10)), // a heading row: nothing to fill
      tr(td(), td(c.pick3), td(c.hsn3), td(c.qty3), td(), td(c.rate3), td(), td(), td(), td(button())),
      // a line's expanded details: a small form across the whole row
      tr(wide(10, h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, c.batch4), h('div', { class: 'field' }, c.labels4), h('div', { class: 'field' }, c.loc4), h('div', {}, button())))),
      tr(td(), td(c.pick5), td(c.hsn5), td(c.qty5), td(c.uom5), td(c.rate5), td(), td(), td(), td(button())),
      tr(td(), td(), wide(2, c.wide6), td(), td(c.rate6), td(), td(), td(), td()),
    ),
    h('tfoot', {}, tr(wide(3), td(c.foot), td(), td(), td(), td(), td(), td())),
  );
  const page = h('div', {}, grid, h('table', {}, h('tbody', {}, tr(td(), td(), td(c.other)))));
  return { ...c, grid, page };
}

describe('grid navigation (spreadsheet-like)', () => {
  let g: ReturnType<typeof poGrid>;
  beforeEach(() => { g = poGrid(); focused = null; });

  it('Down / Up go to the same column of the next / previous row and select its text', () => {
    expectMove(g.qty0, 'ArrowDown', g.qty1);
    expect([g.qty1.selectionStart, g.qty1.selectionEnd]).toEqual([0, 1]);
    expectMove(g.qty1, 'ArrowUp', g.qty0);
    expectMove(g.pick0, 'ArrowDown', g.pick1);
    expectMove(g.date0, 'ArrowDown', g.date1);
    expectMove(g.qc0, 'ArrowDown', g.qc1);
  });

  it('skips rows with nothing to fill in that column: a text-only cell, a heading row, a disabled box, a details panel', () => {
    expectMove(g.hsn0, 'ArrowDown', g.hsn3); // row 2 has no HSN box, row 3 is a heading
    expectMove(g.qty1, 'ArrowDown', g.qty5); // heading, disabled qty, details panel
    expectMove(g.qty5, 'ArrowUp', g.qty1);
    expectMove(g.rate3, 'ArrowDown', g.rate5); // steps over the details panel
  });

  it('respects colSpan in both directions', () => {
    expectMove(g.qty5, 'ArrowDown', g.wide6); // the cell spanning HSN and Qty covers the Qty column
    expectMove(g.hsn5, 'ArrowDown', g.wide6);
    expectMove(g.wide6, 'ArrowUp', g.hsn5); // it starts in the HSN column
    expectMove(g.rate5, 'ArrowDown', g.rate6); // the columns after it line up again
  });

  it('stays in the body of the same table: not into the header, the footer read-only box, or another table', () => {
    expectStay(g.qc0, 'ArrowUp', false); // the header's select-all box is not a row
    expectStay(g.wide6, 'ArrowDown', false); // the footer box is read-only, the next table is another grid
    expectStay(g.hsn0, 'ArrowUp', false);
  });

  it('number and date boxes never step their value on Up / Down, even at the edge', () => {
    expectMove(g.rate0, 'ArrowDown', g.rate1);
    expectStay(g.rate6, 'ArrowDown', true);
    expectStay(g.date0, 'ArrowUp', true);
  });

  it('moves from a number box whose own guard already stopped the stepping (components/ui.tsx Input)', () => {
    expectMove(g.qty0, 'ArrowDown', g.qty1, { defaultPrevented: true });
    expectMove(g.rate0, 'ArrowDown', g.rate1, { defaultPrevented: true });
  });

  it('leaves a key another handler has already used', () => {
    expectStay(g.hsn0, 'ArrowDown', true, { defaultPrevented: true });
    expect(focused).toBe(g.hsn0);
  });

  it('Left / Right move the caret inside text and leave the cell only from its edge', () => {
    g.hsn0.selectionStart = 2; g.hsn0.selectionEnd = 2;
    expectStay(g.hsn0, 'ArrowLeft', false);
    expectStay(g.hsn0, 'ArrowRight', false);
    g.hsn0.selectionStart = 0; g.hsn0.selectionEnd = 0;
    expectMove(g.hsn0, 'ArrowLeft', g.pick0); // a picker is a cell; the plain button beside it is not
    g.hsn0.selectionStart = 4; g.hsn0.selectionEnd = 4;
    expectMove(g.hsn0, 'ArrowRight', g.qty0);
    g.hsn0.selectionStart = 1; g.hsn0.selectionEnd = 3; // part of the text selected
    expectStay(g.hsn0, 'ArrowRight', false);
  });

  it('a cell just arrived at (whole text selected) is left with one key press', () => {
    g.hsn0.selectionStart = 0; g.hsn0.selectionEnd = 4;
    expectMove(g.hsn0, 'ArrowRight', g.qty0);
    expectMove(g.qty0, 'ArrowRight', g.uom0); // the move selected qty0's text
  });

  it('number, date, drop-down, picker and tick-box cells move Left / Right at once', () => {
    expectMove(g.rate0, 'ArrowLeft', g.uom0);
    expectMove(g.rate0, 'ArrowRight', g.rem0);
    expectMove(g.date0, 'ArrowRight', g.qc0);
    expectMove(g.qc0, 'ArrowLeft', g.date0);
    expectMove(g.pick0, 'ArrowRight', g.hsn0);
    expectStay(g.qc0, 'ArrowRight', false); // the last box of the row
  });

  it('a drop-down keeps Up / Down for its options; Left / Right never change it in a grid', () => {
    expectStay(g.uom0, 'ArrowDown', false);
    expectStay(g.uom0, 'ArrowUp', false);
    expectMove(g.uom0, 'ArrowRight', g.rate0);
    expectMove(g.uom0, 'ArrowLeft', g.qty0);
  });

  it('a textarea is left only from the very start (Up) or the very end (Down) of its text', () => {
    g.rem1.selectionStart = 1; g.rem1.selectionEnd = 1; // inside "a\nb"
    expectStay(g.rem1, 'ArrowUp', false);
    expectStay(g.rem1, 'ArrowDown', false);
    g.rem1.selectionStart = 0; g.rem1.selectionEnd = 0;
    expectMove(g.rem1, 'ArrowUp', g.rem0);
    g.rem0.selectionStart = 10; g.rem0.selectionEnd = 10;
    expectMove(g.rem0, 'ArrowDown', g.rem1);
    g.rem1.selectionStart = 0; g.rem1.selectionEnd = 3; // a several-line text wholly selected: its lines first
    expectStay(g.rem1, 'ArrowUp', false);
    g.rem0.selectionStart = 0; g.rem0.selectionEnd = 10; // one line wholly selected: a cell just arrived at
    expectMove(g.rem0, 'ArrowDown', g.rem1);
  });

  it('leaves comboboxes, suggestion boxes, lists, menus and opted-out areas alone', () => {
    const combo = txt('pump', { role: 'combobox', 'aria-expanded': 'true' });
    const auto = txt('pu', { 'aria-autocomplete': 'list' });
    const listed = txt('27', { list: 'types' });
    const inList = txt('x');
    const open = picker({ 'aria-expanded': 'true' });
    const inOff = txt('y');
    const below = [txt(), txt(), txt(), txt(), picker(), txt()];
    h('table', {}, h('tbody', {},
      tr(td(combo), td(auto), td(listed), td(h('div', { role: 'listbox' }, inList)), td(open), td(h('div', { 'data-kbd-nav': 'off' }, inOff))),
      tr(...below.map((b) => td(b))),
    ));
    for (const box of [combo, auto, listed, inList, open, inOff]) {
      expectStay(box, 'ArrowDown', false);
      expectStay(box, 'ArrowUp', false);
    }
  });

  it('never touches Ctrl / Alt / Meta / Shift + arrow, or a key during IME composition', () => {
    for (const mod of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) {
      expectStay(g.qty0, 'ArrowDown', false, { [mod]: true });
      expectStay(g.rate0, 'ArrowRight', false, { [mod]: true });
    }
    expectStay(g.qty0, 'ArrowDown', false, { isComposing: true });
    expectStay(g.qty0, 'ArrowDown', false, { keyCode: 229 });
  });

  it('only arrow keys, only from form controls', () => {
    expectStay(g.qty0, 'Enter', false);
    expectStay(g.qty0, 'Tab', false);
    const plain = button();
    h('table', {}, h('tbody', {}, tr(td(plain)), tr(td(txt()))));
    expectStay(plain, 'ArrowDown', false);
  });

  it('in a details panel Up / Down go field by field, and out to the rows around it at its ends', () => {
    expectMove(g.batch4, 'ArrowDown', g.labels4);
    expectMove(g.labels4, 'ArrowDown', g.loc4);
    expectMove(g.loc4, 'ArrowDown', g.pick5); // past the last field: the next line's first box
    expectMove(g.batch4, 'ArrowUp', g.pick3); // before the first: the line above
    expectStay(g.batch4, 'ArrowRight', false); // Left / Right are the caret's there
  });

  it('a hidden row is not a stop', () => {
    const a = txt('1');
    const hiddenBox = txt('2');
    const c = txt('3');
    h('table', {}, h('tbody', {}, tr(td(a)), h('tr', { hidden: true }, td(hiddenBox)), tr(td(c))));
    expectMove(a, 'ArrowDown', c);
  });
});

describe('form navigation (outside grids)', () => {
  beforeEach(() => { focused = null; });

  function headerCard() {
    const f = {
      supplier: picker(), poDate: date('2026-12-08'), qty: num('5'), currency: sel(), remarks: area('one\ntwo'), ref: txt('REF-1'),
      search: txt('', { 'aria-label': 'Search this list' }), lineQty: qtyBox('3'),
    };
    const card = h('div', { class: 'card' },
      h('div', { class: 'table-toolbar' }, f.search),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, f.supplier), h('div', { class: 'field' }, f.poDate), h('div', { class: 'field' }, f.qty),
        h('div', { class: 'field' }, f.currency), h('div', { class: 'field' }, f.remarks), h('div', { class: 'field' }, f.ref)),
      h('table', {}, h('tbody', {}, tr(td(f.lineQty)))),
    );
    return { ...f, card };
  }

  it('Up / Down go to the previous / next field', () => {
    const f = headerCard();
    expectMove(f.supplier, 'ArrowDown', f.poDate);
    expectMove(f.poDate, 'ArrowDown', f.qty);
    expectMove(f.qty, 'ArrowDown', f.currency);
    expectMove(f.ref, 'ArrowUp', f.remarks);
    expectStay(f.ref, 'ArrowDown', false); // the last field: the grid below has its own moves
    expectStay(f.supplier, 'ArrowUp', false); // the toolbar's search box is not a field
  });

  it('keeps Left / Right for the caret, Up / Down for a drop-down, and a textarea\'s lines', () => {
    const f = headerCard();
    expectStay(f.ref, 'ArrowLeft', false);
    expectStay(f.currency, 'ArrowDown', false);
    f.remarks.selectionStart = 5; f.remarks.selectionEnd = 5;
    expectStay(f.remarks, 'ArrowUp', false);
    f.remarks.selectionStart = 7; f.remarks.selectionEnd = 7;
    expectMove(f.remarks, 'ArrowDown', f.ref);
  });

  it('a list\'s search box outside any field keeps its keys', () => {
    const f = headerCard();
    expectStay(f.search, 'ArrowDown', false);
  });

  it('a number field never steps, even with no field after it', () => {
    const only = num('5');
    h('div', { class: 'card' }, h('div', { class: 'field' }, only));
    expectStay(only, 'ArrowDown', true);
  });

  it('in a dialog every box is a field, the move never leaves the dialog, and its grid keeps its own moves', () => {
    const recipient = picker();
    const issueDate = date('2026-12-08');
    const purpose = txt('maintenance');
    const lineQty = qtyBox('2');
    const remarks = txt('');
    const outside = txt('page behind');
    h('div', {},
      h('div', { class: 'card' }, h('div', { class: 'field' }, outside)),
      h('div', { class: 'overlay' }, h('div', { role: 'dialog', class: 'modal' },
        h('div', {}, recipient), h('div', {}, issueDate), h('div', {}, purpose),
        h('table', {}, h('tbody', {}, tr(td(lineQty)))),
        h('div', {}, remarks))),
    );
    expectMove(recipient, 'ArrowDown', issueDate);
    expectMove(purpose, 'ArrowDown', remarks); // over the grid
    expectStay(remarks, 'ArrowDown', false); // never out of the dialog
    expectStay(recipient, 'ArrowUp', false);
  });
});

describe('one handling per key press', () => {
  beforeEach(() => { focused = null; });

  it('a form wired with handleFormKeyDown and the document listener move once', () => {
    const a = qtyBox('1');
    const b = qtyBox('2');
    const c = qtyBox('3');
    h('table', {}, h('tbody', {}, tr(td(a)), tr(td(b)), tr(td(c))));
    const native = {
      key: 'ArrowDown', target: a, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
      isComposing: false, keyCode: 40, defaultPrevented: false,
      preventDefault() { native.defaultPrevented = true; },
    };
    const reactEvent = {
      key: 'ArrowDown', target: a, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
      nativeEvent: native, defaultPrevented: false, preventDefault: () => native.preventDefault(),
    };
    handleFormKeyDown(reactEvent as unknown as React.KeyboardEvent<HTMLElement>);
    expect(focused).toBe(b);
    focused = null;
    handleDocumentKeyDown(native as unknown as KeyboardEvent); // the same press reaching the document
    expect(focused).toBeNull();
    // A new press is handled again.
    const next = { ...native, target: b, defaultPrevented: false, preventDefault() { next.defaultPrevented = true; } };
    handleDocumentKeyDown(next as unknown as KeyboardEvent);
    expect(focused).toBe(c);
  });

  it('installKeyboardNav adds one document listener, once, and can take it away', () => {
    const added: string[] = [];
    const removed: string[] = [];
    const doc = {
      addEventListener: (type: string) => { added.push(type); },
      removeEventListener: (type: string) => { removed.push(type); },
    } as unknown as Document;
    const off = installKeyboardNav(doc);
    installKeyboardNav(doc);
    expect(added).toEqual(['keydown']);
    off();
    expect(removed).toEqual(['keydown']);
  });
});

describe('pure helpers', () => {
  it('layoutColumns places cells with colSpan and rowSpan as the browser does', () => {
    expect(layoutColumns([
      [{}, { colSpan: 2 }, {}],
      [{ colSpan: 4 }],
      [{ rowSpan: 2 }, {}, {}, {}],
      [{}, {}, {}],
    ])).toEqual([[0, 1, 3], [0], [0, 1, 2, 3], [1, 2, 3]]);
  });

  it('findVerticalCell skips rows whose cell in that column cannot take focus', () => {
    const starts = [[0, 1, 2], [0, 1], [0], [0, 1, 2]];
    const spans = [[1, 1, 1], [1, 2], [3], [1, 1, 1]];
    const usable = (r: number) => r !== 2;
    expect(findVerticalCell(starts, spans, 0, 2, 1, usable)).toEqual({ row: 1, cell: 1 });
    expect(findVerticalCell(starts, spans, 1, 2, 1, usable)).toEqual({ row: 3, cell: 2 });
    expect(findVerticalCell(starts, spans, 3, 1, -1, () => false)).toBeNull();
  });

  it('caretAtEdge: collapsed caret, a whole selection when it counts, and boxes with no caret', () => {
    expect(caretAtEdge({ value: 'abc', selectionStart: 0, selectionEnd: 0 }, 'start')).toBe(true);
    expect(caretAtEdge({ value: 'abc', selectionStart: 3, selectionEnd: 3 }, 'end')).toBe(true);
    expect(caretAtEdge({ value: 'abc', selectionStart: 0, selectionEnd: 3 }, 'end')).toBe(false);
    expect(caretAtEdge({ value: 'abc', selectionStart: 0, selectionEnd: 3 }, 'end', true)).toBe(true);
    expect(caretAtEdge({ value: '5', selectionStart: null, selectionEnd: null }, 'start')).toBe(true);
    expect(caretAtEdge({ get selectionStart(): number { throw new Error('no caret'); } }, 'end')).toBe(true);
  });

  it('navKind sorts the controls', () => {
    const kind = (el: FakeEl) => navKind(el as unknown as Element);
    expect(kind(txt())).toBe('text');
    expect(kind(h('input', { type: 'password' }))).toBe('text');
    expect(kind(num())).toBe('number');
    expect(kind(date())).toBe('date');
    expect(kind(sel())).toBe('select');
    expect(kind(area())).toBe('textarea');
    expect(kind(tick())).toBe('checkbox');
    expect(kind(picker())).toBe('picker');
    expect(kind(button())).toBeNull();
    expect(kind(h('input', { type: 'radio' }))).toBeNull();
    expect(kind(h('input', { type: 'range' }))).toBeNull();
    expect(kind(h('div'))).toBeNull();
    expect(navKind(null)).toBeNull();
  });
});

describe('handleSelectableRowKeyDown (Spacebar multi-select)', () => {
  function fakeRow(targetTag = 'TR', parentTbody?: { querySelectorAll: () => unknown[] }) {
    const row = {
      tagName: 'TR',
      tabIndex: 0,
      offsetParent: {},
      closest(sel: string) {
        if (sel === 'tbody') return parentTbody ?? null;
        return null;
      },
      focus() { focusedRow = row; },
      scrollIntoView() {},
    };
    const target = targetTag === 'TR'
      ? row
      : {
          tagName: targetTag,
          closest(sel: string) {
            return sel.split(',').some((s) => s.trim().toUpperCase().startsWith(targetTag)) ? target : null;
          },
        };
    return { row, target };
  }

  let focusedRow: unknown = null;

  it('toggles selection on Spacebar when row is focused and prevents default scroll', () => {
    let toggled = 0;
    let prevented = 0;
    const { row } = fakeRow('TR');
    const event = {
      key: ' ',
      code: 'Space',
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      target: row,
      currentTarget: row,
      preventDefault: () => { prevented += 1; },
    } as unknown as React.KeyboardEvent<HTMLTableRowElement>;

    handleSelectableRowKeyDown(event, { onToggle: () => { toggled += 1; } });
    expect(toggled).toBe(1);
    expect(prevented).toBe(1);

    handleSelectableRowKeyDown(event, { onToggle: () => { toggled += 1; } });
    expect(toggled).toBe(2);
    expect(prevented).toBe(2);
  });

  it('does not interfere with typing Space in search/quantity inputs or buttons inside a row', () => {
    for (const tag of ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON']) {
      let toggled = 0;
      let prevented = 0;
      const { row, target } = fakeRow(tag);
      const event = {
        key: ' ',
        code: 'Space',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        target,
        currentTarget: row,
        preventDefault: () => { prevented += 1; },
      } as unknown as React.KeyboardEvent<HTMLTableRowElement>;
      handleSelectableRowKeyDown(event, { onToggle: () => { toggled += 1; } });
      expect(toggled).toBe(0);
      expect(prevented).toBe(0);
    }
  });

  it('keeps Enter for onEnter and moves focus across rows on ArrowDown / ArrowUp', () => {
    let entered = 0;
    let toggled = 0;
    const rows: unknown[] = [];
    const tbody = { querySelectorAll: () => rows };
    const r0 = fakeRow('TR', tbody).row;
    const r1 = fakeRow('TR', tbody).row;
    rows.push(r0, r1);

    handleSelectableRowKeyDown({
      key: 'Enter', ctrlKey: false, altKey: false, metaKey: false,
      target: r0, currentTarget: r0, preventDefault: () => {},
    } as unknown as React.KeyboardEvent<HTMLTableRowElement>, {
      onToggle: () => { toggled += 1; },
      onEnter: () => { entered += 1; },
    });
    expect(entered).toBe(1);
    expect(toggled).toBe(0);

    focusedRow = null;
    handleSelectableRowKeyDown({
      key: 'ArrowDown', ctrlKey: false, altKey: false, metaKey: false,
      target: r0, currentTarget: r0, preventDefault: () => {},
    } as unknown as React.KeyboardEvent<HTMLTableRowElement>, { onToggle: () => {} });
    expect(focusedRow).toBe(r1);

    handleSelectableRowKeyDown({
      key: 'ArrowUp', ctrlKey: false, altKey: false, metaKey: false,
      target: r1, currentTarget: r1, preventDefault: () => {},
    } as unknown as React.KeyboardEvent<HTMLTableRowElement>, { onToggle: () => {} });
    expect(focusedRow).toBe(r0);
  });
});
