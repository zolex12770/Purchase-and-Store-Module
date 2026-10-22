import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { distributeQty } from '../domain/money.js';

// Replicate schema definition tested from routes.ts
const numLike = z.union([z.string(), z.number()]).transform((v) => String(v).trim());
const nullableNum = z.union([z.string(), z.number()]).nullable().optional().transform((v) => (v == null || v === '' ? null : String(v).trim()));
const labelCountSchema = z.union([z.string(), z.number()]).nullable().optional().transform((v) => (v == null || v === '' ? null : Math.trunc(Number(v))));

const testLineSchema = z.object({
  grnQty: numLike.refine((v) => Number(v) > 0, 'Received quantity must be greater than zero.'),
  labelCount: labelCountSchema,
  labelQty: nullableNum,
  labelAllocations: z.array(numLike).nullable().optional(),
}).superRefine((l, ctx) => {
  if (l.labelAllocations && l.labelAllocations.length > 0) {
    let sum = 0;
    for (let i = 0; i < l.labelAllocations.length; i++) {
      const v = Number(l.labelAllocations[i]);
      if (!Number.isFinite(v) || v <= 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['labelAllocations', i], message: `Label ${i + 1} quantity must be greater than zero.` });
      } else {
        sum += v;
      }
    }
    if (Math.abs(sum - Number(l.grnQty)) > 0.0005) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom, path: ['labelAllocations'],
        message: `Total allocated label quantity (${sum.toFixed(4)}) must equal Received Qty (${Number(l.grnQty).toFixed(4)}).`,
      });
    }
  }
});

describe('Feature C: GRN Label Quantity Allocation Validation', () => {
  it('passes validation when labelAllocations sum exactly matches grnQty', () => {
    const valid = testLineSchema.safeParse({
      grnQty: '50.0000',
      labelCount: 2,
      labelQty: null,
      labelAllocations: ['20.0000', '30.0000'],
    });
    expect(valid.success).toBe(true);
  });

  it('passes validation when unequal distribution of 3 labels matches received qty', () => {
    const valid = testLineSchema.safeParse({
      grnQty: '100.0000',
      labelCount: 3,
      labelQty: null,
      labelAllocations: ['25.5000', '34.5000', '40.0000'],
    });
    expect(valid.success).toBe(true);
  });

  it('fails validation when labelAllocations sum does not match grnQty', () => {
    const invalid = testLineSchema.safeParse({
      grnQty: '50.0000',
      labelCount: 2,
      labelQty: null,
      labelAllocations: ['20.0000', '25.0000'], // sum = 45 != 50
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      const msg = invalid.error.issues[0]?.message;
      expect(msg).toContain('Total allocated label quantity');
      expect(msg).toContain('must equal Received Qty');
    }
  });

  it('fails validation when any label quantity is zero or negative', () => {
    const invalid = testLineSchema.safeParse({
      grnQty: '50.0000',
      labelCount: 2,
      labelQty: null,
      labelAllocations: ['-5.0000', '55.0000'],
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      const messages = invalid.error.issues.map((i) => i.message);
      expect(messages.some((m) => m.includes('must be greater than zero'))).toBe(true);
    }
  });

  it('passes validation without labelAllocations (defaults to standard equal distribution)', () => {
    const valid = testLineSchema.safeParse({
      grnQty: '50.0000',
      labelCount: 5,
      labelQty: '10.0000',
      labelAllocations: null,
    });
    expect(valid.success).toBe(true);
  });

  it('backend distributeQty matches expected default allocation', () => {
    const res = distributeQty('10.0000', 3);
    expect(res).toEqual(['4.0000', '3.0000', '3.0000']);
    const sum = res.reduce((a, b) => a + Number(b), 0);
    expect(sum).toBe(10);
  });
});
