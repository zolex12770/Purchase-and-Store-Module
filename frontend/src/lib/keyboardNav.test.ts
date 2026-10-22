import { describe, it, expect } from 'vitest';
import { isCursorAtStart, isCursorAtEnd, handleFormKeyDown } from './keyboardNav';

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
  });
});
