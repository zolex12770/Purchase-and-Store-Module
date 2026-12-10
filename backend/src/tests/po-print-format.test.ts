/**
 * Focused PO Print & Download Format tests (F-C-04-03):
 *   1. PO with 1 item (single A4 page, full-page border, unbroken footer, no Indent in material description)
 *   2. PO with 2 items (single A4 page, full-page border, unbroken footer)
 *   3. PO with 10+ items (multi-page pagination, repeated table headers, unbroken footer)
 *   4. PO with long item descriptions, specifications and remarks
 *   5. PO with many Terms & Conditions (all standard corporate categories, unbroken footer or whole-row split only when >1 page alone)
 *   6. PO with CGST + SGST vs PO with IGST
 *   7. Clean corporate output (no REPRINT, no printed timestamp, no first-printed-by clutter)
 *   8. Print HTML vs real Chromium PDF verification (matching page count, zero trailing blank page, bounding-box inside A4 frame)
 */
import { describe, it, expect, afterAll } from 'vitest';
import type { DocModel, PoPrintMeta } from '../modules/documents/model.js';
import { paginatePurchaseOrder, renderPurchaseOrderHtml, cleanPoItemDetail } from '../modules/documents/po-layout.js';
import { renderDocumentHtml, renderDocumentPdf } from '../modules/documents/render.js';
import { withPdfPage, closePdfBrowser } from '../core/pdf.js';

function baseCompany() {
  return {
    name: 'ZEETA ELECTRICAL ENGINEERING PVT. LTD.',
    brand: 'ZOLEX',
    address: 'Survey No.124,118, Near Zydus Cadila, Opp. L & T Ltd., Chancharvadi Mataji Na Patiya, Sarkhej Bavla Road, Ta. Sanand, Ahmedabad, Pin - 382213, Gujarat, India.',
    phone: '9099947215',
    fax: '00912717251794',
    email: 'info@zeetaelectricals.com',
    website: 'www.zolex.in',
    gstNo: '24AAACZ2958F1ZA',
    arnNo: '24AAACZ2958F1ZA',
    tanNo: 'AHMZ00215F',
    poDocNo: 'F-C-04-03',
    reqDocNo: '',
    tagline: 'Connecting Electrical World',
    logoDataUri: '',
  };
}

function makePoModel(opts: {
  itemCount: number;
  longDesc?: boolean;
  manyTerms?: number;
  taxType?: 'INTRA' | 'INTER';
  remarks?: string | null;
  withPrintHistory?: boolean;
}): DocModel {
  const taxType = opts.taxType ?? 'INTRA';
  const rows = Array.from({ length: opts.itemCount }, (_, idx) => {
    const sr = idx + 1;
    const baseDesc = opts.longDesc
      ? `Precision Electrolytic Copper Busbar Assembly Grade ETP-99.9% Heavy Duty Terminal Block Series ${sr} — Annealed Tin Plated High Conductivity [ITEM-${String(sr).padStart(4, '0')}]`
      : `Copper Connector Size ${sr} [ITEM-${String(sr).padStart(4, '0')}]`;
    const detail = [
      `HSN No. : 8536909${sr % 10}`,
      opts.longDesc
        ? `Spec : Hardness 85 HRF, Tensile Strength 240 MPa, Electro-tin plating minimum 12 microns, dimensional tolerance +/- 0.05 mm as per IS 613 drawing rev-${sr}`
        : `Spec : Standard Grade ${sr}`,
      `Remarks : Pack in Moisture-Free VCI Bags line ${sr}`,
      'GST : 18%',
    ].join('\n');
    return {
      sr,
      description: baseDesc,
      detail,
      qty: '10',
      uom: 'NOS',
      rate: '125.00',
      disc: '5',
      net_rate: '118.75',
      amount: '1187.50',
    };
  });

  const subtotal = (opts.itemCount * 1187.5).toFixed(2);
  const totalTax = (opts.itemCount * 1187.5 * 0.18).toFixed(2);
  const halfTax = (Number(totalTax) / 2).toFixed(2);
  const freight = '250.00';
  const pf = '100.00';
  const grandTotal = (Number(subtotal) + Number(totalTax) + Number(freight) + Number(pf)).toFixed(2);

  const termCategories: [string, string][] = [
    ['Delivery Terms', 'Ex-Works / Door Delivery at Sanand Plant within 15 days from PO date.'],
    ['Inspection', 'Material subject to final incoming QC inspection at Zeeta Electrical Engineering Pvt. Ltd.'],
    ['Payment Terms', '45 days from date of receipt & acceptance of material along with tax invoice.'],
    ['Freight Charges', 'To supplier account / included up to Sanand factory gate unless explicitly specified.'],
    ['Documents Required Along With Material', 'Original Tax Invoice (2 copies), Delivery Challan, E-Way Bill, and Material Test Certificate (MTC).'],
    ['Special Conditions', 'Any dimensional deviation requires prior written approval from Purchase & QC Head.'],
    ['Order Acknowledgement', 'Please sign & return duplicate copy or confirm acceptance via email within 48 hours.'],
    ['General Terms', 'All disputes subject to Ahmedabad / Sanand jurisdiction only.'],
    ['Warranty', '12 months from commissioning or 18 months from dispatch against manufacturing defects.'],
    ['P&F Charges', 'Standard export/industrial seaworthy packing included to avoid transit damage.'],
    ['Insurance Scope', 'Transit insurance covered by supplier up to safe delivery at consignee store.'],
    ['Required Supply Instructions', 'Mention P.O. No., Item Code, HSN Code, and Batch/Lot No. clearly on all packages.'],
  ];

  const terms: PoPrintMeta['terms'] = [];
  const count = opts.manyTerms ?? 4;
  for (let i = 0; i < count; i++) {
    const [typeName, baseText] = termCategories[i % termCategories.length]!;
    terms.push({
      typeName,
      typeOrder: (i % termCategories.length) + 1,
      code: `TC-${String(i + 1).padStart(2, '0')}`,
      text: i >= termCategories.length ? `${baseText} (Clause revision ${Math.floor(i / termCategories.length) + 1})` : baseText,
    });
  }

  const amountFields: [string, string][] = [
    ['Subtotal', subtotal],
    ['Freight', freight],
    ['P&F Charges', pf],
    ...(taxType === 'INTRA'
      ? [['CGST', halfTax] as [string, string], ['SGST', halfTax] as [string, string]]
      : [['IGST', totalTax] as [string, string]]),
  ];

  return {
    kind: 'po',
    title: 'PURCHASE ORDER',
    docNo: 'Z/RM/09999',
    docDate: '2026-12-03',
    status: 'Open',
    company: baseCompany(),
    boxes: [],
    lines: {
      columns: [
        { key: 'sr', header: 'Sr. No.', align: 'c' },
        { key: 'description', header: 'Description of Materials', subKey: 'detail' },
        { key: 'qty', header: 'Qty', kind: 'qty' },
        { key: 'uom', header: 'Unit', align: 'c' },
        { key: 'rate', header: 'Rate', kind: 'money' },
        { key: 'disc', header: 'Disc. %', kind: 'pct' },
        { key: 'net_rate', header: 'Net Rate', kind: 'money' },
        { key: 'amount', header: 'Amount', kind: 'money' },
      ],
      rows,
      totals: { sr: null, qty: String(opts.itemCount * 10), amount: subtotal },
    },
    summary: {
      fields: amountFields,
      grand: ['Grand Total (Rs.)', grandTotal],
      words: 'Rupees Two Thousand Only',
    },
    sections: [],
    signatures: [],
    print: opts.withPrintHistory
      ? {
          printCount: 6,
          firstPrintedAt: '2026-12-01T10:00:00Z',
          firstPrintedBy: 'Ravi Sharma',
          lastPrintedAt: '2026-12-03T09:15:00Z',
          lastPrintedBy: 'Amit Patel',
        }
      : { printCount: 0, firstPrintedAt: null, firstPrintedBy: null, lastPrintedAt: null, lastPrintedBy: null },
    poMeta: {
      supplierName: 'SUPREME COPPER & ALLOYS PVT. LTD.',
      supplierCode: 'SC00001801',
      supplierAddress: 'Plot 42, GIDC Estate, Vatva Phase IV, Ahmedabad, Gujarat, 382445',
      supplierGst: taxType === 'INTRA' ? '24AABCS1234F1Z5' : '27AABCS1234F1Z5',
      supplierStateCode: taxType === 'INTRA' ? '24' : '27',
      supplierStateName: taxType === 'INTRA' ? 'GUJARAT' : 'MAHARASHTRA',
      supplierContact: 'Mr. Rajesh Patel',
      supplierMobile: '+91 9825012345',
      supplierEmail: 'sales@supremecopper.in',
      quotationNo: 'QTN-2026-441',
      quotationDate: '2026-11-28',
      expectedDate: '2026-12-18',
      deliveryAddress: 'Zeeta Electrical Engineering Pvt. Ltd., Chancharvadi, Sanand, Ahmedabad',
      indentNos: 'ZI/RM/0227',
      currencyCode: 'INR',
      paymentTerms: '45 days from receipt',
      remarks: opts.remarks === undefined ? 'Deliver between 9:30 AM and 5:00 PM at Gate No. 2.' : opts.remarks,
      terms,
      taxType,
      gstBreakup: [
        {
          rate: '18',
          taxable: subtotal,
          cgst: taxType === 'INTRA' ? halfTax : null,
          sgst: taxType === 'INTRA' ? halfTax : null,
          igst: taxType === 'INTER' ? totalTax : null,
          tax: totalTax,
        },
      ],
      preparedBy: 'Priya Mehta',
      preparedAt: '2026-12-03T08:00:00Z',
      approvedBy: 'Suresh Desai',
      approvedAt: '2026-12-03T09:00:00Z',
    },
  };
}

function pdfPageCount(buf: Buffer): number {
  return (buf.toString('latin1').match(/\/Type\s*\/Page(?!s)/g) ?? []).length;
}

describe('PO Print & Download Format (F-C-04-03)', () => {
  afterAll(async () => {
    await closePdfBrowser();
  });

  it('strips any Indent reference from material description while keeping header/company/supplier boxes intact', () => {
    expect(cleanPoItemDetail('HSN No. : 8536\nSpec : 10mm\nIndent : ZI/RM/0227 (50)\nRemarks : OK\nGST : 18%'))
      .toBe('HSN No. : 8536\nSpec : 10mm\nRemarks : OK\nGST : 18%');

    const model = makePoModel({ itemCount: 1, withPrintHistory: true });
    model.lines.rows[0]!.detail = 'HSN No. : 8536\nIndent : ZI/RM/0227\nSpec : Copper\nGST : 18%';
    const html = renderDocumentHtml(model);

    // Header & company details
    expect(html).toContain('PURCHASE ORDER');
    expect(html).toContain('Doc No. : F-C-04-03');
    expect(html).toContain('ZEETA ELECTRICAL ENGINEERING PVT. LTD.');
    expect(html).toContain('Chancharvadi Mataji Na Patiya');
    expect(html).toContain('9099947215');
    expect(html).toContain('00912717251794');
    expect(html).toContain('info@zeetaelectricals.com');
    expect(html).toContain('www.zolex.in');

    // Supplier & PO boxes
    expect(html).toContain('SUPREME COPPER &amp; ALLOYS PVT. LTD.');
    expect(html).toContain('SC00001801');
    expect(html).toContain('24AABCS1234F1Z5');
    expect(html).toContain('State Code');
    expect(html).toContain('GUJARAT');
    expect(html).toContain('Mr. Rajesh Patel');
    expect(html).toContain('+91 9825012345');
    expect(html).toContain('sales@supremecopper.in');
    expect(html).toContain('QTN-2026-441');
    expect(html).toContain('18/12/2026');
    expect(html).toContain('03/12/2026');

    // Statutory & authorization
    expect(html).toContain('24AAACZ2958F1ZA');
    expect(html).toContain('AHMZ00215F');
    expect(html).toContain('Prepared By &amp; Checked By');
    expect(html).toContain('Approved by - Manager Purchase');

    // Indent ref lives in header box, NEVER inside table.lines material description cell
    const itemTable = /<table class="lines">[\s\S]*?<\/table>/.exec(html)?.[0] ?? '';
    expect(itemTable).not.toContain('Indent : ZI/RM/0227');
    expect(html).toContain('Ref. Indent No.');

    // Audit / debug print clutter strictly removed even with 6 prior prints
    expect(html).not.toContain('REPRINT');
    expect(html).not.toContain('Ravi Sharma');
    expect(html).not.toContain('Amit Patel');
    expect(html).not.toContain('printed ');
  });

  it('fits 1-item, 2-item, and 5-item POs on a single A4 page with full-page border filler and unbroken footer', async () => {
    for (const count of [1, 2, 5]) {
      const model = makePoModel({ itemCount: count });
      const plan = paginatePurchaseOrder(model);
      expect(plan).toHaveLength(1);
      expect(plan[0]!.items).toHaveLength(count);
      expect(plan[0]!.includeTotalsBar).toBe(true);
      expect(plan[0]!.includeBandAndWords).toBe(true);
      expect(plan[0]!.includeSignatures).toBe(true);

      const html = renderPurchaseOrderHtml(model);
      expect(html).toContain('po-body-filler');
      expect(html).toContain('height: 277.5mm');

      const pdf = await renderDocumentPdf(model);
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(pdfPageCount(pdf)).toBe(1);
    }
  }, 120_000);

  it('paginates at exactly 5 items per page where possible (6 -> 5+1, 10 -> 5+5) without moving 5th item needlessly', async () => {
    const m6 = makePoModel({ itemCount: 6 });
    const p6 = paginatePurchaseOrder(m6);
    expect(p6).toHaveLength(2);
    expect(p6[0]!.items).toHaveLength(5);
    expect(p6[1]!.items).toHaveLength(1);
    expect(p6[1]!.includeSignatures).toBe(true);
    expect(pdfPageCount(await renderDocumentPdf(m6))).toBe(2);

    const m10 = makePoModel({ itemCount: 10 });
    const p10 = paginatePurchaseOrder(m10);
    expect(p10).toHaveLength(2);
    expect(p10[0]!.items).toHaveLength(5);
    expect(p10[1]!.items).toHaveLength(5);
    expect(p10[1]!.includeSignatures).toBe(true);
    expect(pdfPageCount(await renderDocumentPdf(m10))).toBe(2);
  }, 120_000);

  it('handles 10+ items and long descriptions/specs cleanly across multiple A4 pages with repeated table headers and zero spillover', async () => {
    const model = makePoModel({ itemCount: 16, longDesc: true, manyTerms: 12 });
    const plan = paginatePurchaseOrder(model);
    expect(plan.length).toBeGreaterThanOrEqual(2);
    for (const p of plan) expect(p.items.length).toBeLessThanOrEqual(5);

    // Every item appears once in order
    const flattened = plan.flatMap((p) => p.items.map((r) => r.sr));
    expect(flattened).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));

    // Complete footer stays strictly unbroken on one single page
    const sigPages = plan.filter((p) => p.includeSignatures);
    const bandPages = plan.filter((p) => p.includeBandAndWords);
    expect(sigPages).toHaveLength(1);
    expect(bandPages).toHaveLength(1);
    expect(sigPages[0]!.pageNumber).toBe(bandPages[0]!.pageNumber);

    const html = renderPurchaseOrderHtml(model);
    const pdf = await renderDocumentPdf(model);
    expect(pdfPageCount(pdf)).toBe(plan.length);

    // Verify in Chromium at print media that no .po-frame-box overflows its A4 .po-page height
    await withPdfPage(async (page) => {
      await page.setContent(html, { waitUntil: 'load' });
      await page.emulateMedia({ media: 'print' });
      const boxes = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.po-page')).map((el) => {
          const r = el.getBoundingClientRect();
          const frame = el.querySelector('.po-frame-box')?.getBoundingClientRect();
          return {
            pageHeight: r.height,
            scrollHeight: el.scrollHeight,
            frameHeight: frame?.height ?? 0,
            bottomMatchesFrame: frame ? Math.abs(r.bottom - frame.bottom) <= 2 : false,
          };
        }),
      );
      expect(boxes).toHaveLength(plan.length);
      for (const b of boxes) {
        expect(b.scrollHeight).toBeLessThanOrEqual(b.pageHeight + 2);
        expect(b.bottomMatchesFrame).toBe(true);
      }
    });
  }, 120_000);

  it('keeps 5 items on Page 1 even when heavy T&Cs move the footer onto Page 2, and never splits a T&C row when T&Cs alone overflow', async () => {
    const mMove = makePoModel({ itemCount: 7, manyTerms: 12 });
    const planMove = paginatePurchaseOrder(mMove);
    expect(planMove).toHaveLength(2);
    expect(planMove[0]!.items).toHaveLength(5);
    expect(planMove[0]!.includeSignatures).toBe(false);
    expect(planMove[1]!.items).toHaveLength(2);
    expect(planMove[1]!.includeBandAndWords).toBe(true);
    expect(planMove[1]!.termsSlice).toHaveLength(13);
    expect(planMove[1]!.includeSignatures).toBe(true);

    const pdfMove = await renderDocumentPdf(mMove);
    expect(pdfPageCount(pdfMove)).toBe(2);

    // Extreme case: 36 Terms & Conditions (+ Delivery Address = 37) exceeding 1 page on their own -> splits cleanly at row boundaries
    const mHugeTerms = makePoModel({ itemCount: 2, manyTerms: 36 });
    const planHuge = paginatePurchaseOrder(mHugeTerms);
    expect(planHuge.length).toBeGreaterThanOrEqual(2);
    const totalTermsPlaced = planHuge.reduce((s, p) => s + p.termsSlice.length, 0);
    expect(totalTermsPlaced).toBe(37);
    expect(planHuge.filter((p) => p.includeSignatures)).toHaveLength(1);
    const pdfHuge = await renderDocumentPdf(mHugeTerms);
    expect(pdfPageCount(pdfHuge)).toBe(planHuge.length);
  }, 120_000);

  it('renders CGST/SGST cleanly for INTRA orders and IGST cleanly for INTER orders in both HTML and PDF', async () => {
    const intra = makePoModel({ itemCount: 2, taxType: 'INTRA' });
    const intraHtml = renderDocumentHtml(intra);
    expect(intraHtml).toContain('<span class="k">CGST</span>');
    expect(intraHtml).toContain('<span class="k">SGST</span>');
    expect(intraHtml).not.toContain('<span class="k">IGST</span>');
    const intraPdf = await renderDocumentPdf(intra);
    expect(pdfPageCount(intraPdf)).toBe(1);

    const inter = makePoModel({ itemCount: 2, taxType: 'INTER' });
    const interHtml = renderDocumentHtml(inter);
    expect(interHtml).toContain('<span class="k">IGST</span>');
    expect(interHtml).not.toContain('<span class="k">CGST</span>');
    expect(interHtml).not.toContain('<span class="k">SGST</span>');
    const interPdf = await renderDocumentPdf(inter);
    expect(pdfPageCount(interPdf)).toBe(1);
  }, 120_000);

  it('omits Item Code, repeats page + table headers on every page, and prints foreign-currency POs with fixed exchange rate', async () => {
    const usdModel = makePoModel({ itemCount: 16, longDesc: true, manyTerms: 6 });
    usdModel.poMeta!.currencyCode = 'USD';
    usdModel.poMeta!.exchangeRate = 84.5;
    usdModel.poMeta!.exchangeRateAt = '2026-12-03T10:00:00Z';
    usdModel.summary!.words = 'US Dollars Two Thousand Only';
    const usdPlan = paginatePurchaseOrder(usdModel);
    expect(usdPlan.length).toBeGreaterThanOrEqual(2);

    const html = renderDocumentHtml(usdModel);
    expect(html).not.toContain('<th>Item Code</th>');
    expect((html.match(/class="po-top"/g) ?? []).length).toBe(usdPlan.length);
    expect((html.match(/class="po-brand"/g) ?? []).length).toBe(usdPlan.length);
    expect((html.match(/<thead>/g) ?? []).length).toBeGreaterThanOrEqual(usdPlan.length);
    expect(html).toContain('USD');
    expect(html).toContain('84.5');
    expect(html).toContain('US Dollars Two Thousand Only');

    const pdf = await renderDocumentPdf(usdModel);
    expect(pdfPageCount(pdf)).toBe(usdPlan.length);
  }, 120_000);
});
