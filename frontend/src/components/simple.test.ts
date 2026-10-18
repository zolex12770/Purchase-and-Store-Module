import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StepBar, WORKFLOW_STEPS, receiptStatusLabel } from './simple';

/** The text a reader gets, tags removed. */
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
/** Each <li> of the bar, as markup. */
const items = (html: string) => html.match(/<li[^>]*>.*?<\/li>/g) ?? [];

// W0 (2026-10-18): the owner's steps, "1. Select Items -> 2. Check Quantity -> 3. Confirm ->
// 4. Print/View", one shared bar for the PO, GRN and requisition issue screens.
describe('StepBar', () => {
  it("shows the owner's four steps by default, each with its number", () => {
    expect([...WORKFLOW_STEPS]).toEqual(['Select Items', 'Check Quantity', 'Confirm', 'Print/View']);
    const html = renderToStaticMarkup(createElement(StepBar, { current: 0 }));
    expect(items(html).map(text)).toEqual(['1Select Items', '2Check Quantity', '3Confirm', '4Print/View']);
  });

  it('is an ordered list in a landmark named Steps, the current step marked with aria-current', () => {
    const html = renderToStaticMarkup(createElement(StepBar, { current: 1 }));
    expect(html).toMatch(/^<nav class="step-bar" aria-label="Steps"><ol class="step-bar-list">/);
    const li = items(html);
    expect(li.map((l) => /aria-current="step"/.test(l))).toEqual([false, true, false, false]);
    expect(li[1]).toContain('step-bar-item is-current');
  });

  it('marks the steps before the current one as done, in words a screen reader says', () => {
    const li = items(renderToStaticMarkup(createElement(StepBar, { current: 2 })));
    expect(li.map(text)).toEqual(['1Select Items (done)', '2Check Quantity (done)', '3Confirm', '4Print/View']);
    expect(li[0]).toContain('is-done');
    expect(li[3]).not.toContain('is-done');
  });

  it('takes a screen\'s own words, and shows every step done past the last', () => {
    const steps = ['Fill PO details', 'Check and save'];
    const html = renderToStaticMarkup(createElement(StepBar, { steps, current: 2, label: 'Purchase order steps' }));
    expect(html).toContain('aria-label="Purchase order steps"');
    expect(items(html).map(text)).toEqual(['1Fill PO details (done)', '2Check and save (done)']);
    expect(html).not.toContain('aria-current');
  });

  it('keeps two steps with the same words apart', () => {
    const html = renderToStaticMarkup(createElement(StepBar, { steps: ['Check', 'Check'], current: 1 }));
    expect(items(html)).toHaveLength(2);
  });
});

describe('receiptStatusLabel', () => {
  it("names a part-received line in the owner's word", () => {
    expect(receiptStatusLabel('PARTIALLY_RECEIVED')).toBe('Partly Received');
    expect(receiptStatusLabel('AWAITING_RECEIPT')).toBe('Nothing received yet');
    expect(receiptStatusLabel('COMPLETED')).toBe('Fully received');
  });
});
