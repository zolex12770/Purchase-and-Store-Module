/**
 * Owner directive 2026-12-01 evening: Indent Types come from Item Master column L, a PO's type is
 * its indents' Indent Type (the PO Type master is retired), unclassified items follow
 * indent.item_type_rule. These check how the screens are wired to that rule.
 */
import { describe, expect, it } from 'vitest';
import { isUnclassifiedUnder, itemSearchQuery } from './masters';

/** The screens' own source text, read through Vite (the frontend's tsconfig has no Node types). */
const SOURCES = import.meta.glob<string>(['../pages/**/*.tsx', '../components/*.tsx'], { query: '?raw', import: 'default', eager: true });
const src = (file: string): string => {
  const text = SOURCES[`../${file}`];
  if (text === undefined) throw new Error(`no such source: ${file}`);
  return text.replace(/\r\n/g, '\n');
};

describe('items under an Indent Type', () => {
  it('badges an item column L classifies under no type, only under a chosen type', () => {
    expect(isUnclassifiedUnder({ indent_type_id: null }, 7)).toBe(true);
    expect(isUnclassifiedUnder({ indent_type_id: 7 }, 7)).toBe(false);
    expect(isUnclassifiedUnder({ indent_type_id: null }, null)).toBe(false);
  });

  it('asks for the unclassified items only with a type and the toggle on, keyed apart', () => {
    const last = (k: readonly unknown[]) => k[k.length - 1];
    expect(last(itemSearchQuery('', 7, 250, 0, true).queryKey)).toBe(true);
    expect(last(itemSearchQuery('', 7, 250, 0, false).queryKey)).toBe(false);
    expect(last(itemSearchQuery('', null, 250, 0, true).queryKey)).toBe(false);
  });

  it('offers the "Unclassified items" toggle on the indent form and its pickers, never a PO type', () => {
    const indent = src('pages/indent/IndentForm.tsx');
    expect(indent).toContain('allowUnclassified={allowUnclassified}');
    expect(indent).toContain("(typeMeta?.itemTypeRule ?? 'MAPPED_ONLY_WARN') !== 'STRICT'");
    expect(indent).not.toContain('false as boolean');
    expect(src('components/ItemPickerDialog.tsx')).toContain('Unclassified items (no Indent Type in column L)');
  });
});

describe('a purchase order\'s type is its indents\' Indent Type', () => {
  it('sends no PO type from the PO form; only a new Direct PO names its Indent Type', () => {
    const form = src('pages/po/PoForm.tsx');
    expect(form).not.toMatch(/poTypeId|PO_TYPE/);
    expect(form).toContain("...(!isEdit && mode === 'direct' ? { indentTypeId: directIndentTypeId } : {})");
  });

  it('lets the GRN form send a GRN type for a Direct GRN only', () => {
    expect(src('pages/grn/GrnForm.tsx')).toContain("grnTypeId: mode === 'DIRECT' ? grnTypeId : undefined");
  });

  it('fills the PO type filter with the Indent Types', () => {
    expect(src('components/FilterBar.tsx')).toMatch(/\n {2}poType: 'INDENT_TYPE',/);
  });

  it('opens Supporting Masters on Indent Type and hides the retired PO Type', () => {
    const lookups = src('pages/masters/Lookups.tsx');
    expect(lookups).toContain("const DEFAULT_CATEGORY = 'INDENT_TYPE';");
    expect(lookups).toContain('allCategories.filter((c) => !c.retired)');
  });
});
