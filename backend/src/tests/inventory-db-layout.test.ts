/**
 * Inventory Database spreadsheet (modules/inventory-db) — the pure parts: cell helpers,
 * the write plan, the tab registry against the captured workbook templates, row builders,
 * dropdown rules and the target guard. No database, no network.
 */
import { describe, it, expect } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';

const format = await import('../modules/inventory-db/format.js');
const plan = await import('../modules/inventory-db/plan.js');
const layout = await import('../modules/inventory-db/layout.js');
const engine = await import('../modules/inventory-db/engine.js');
const config = await import('../modules/inventory-db/config.js');
const { INVENTORY_SHEETS } = await import('../modules/inventory/sheet-model.js');

describe('format helpers', () => {
  it('writes dates as Sheets serial days and month/week labels as the registers compute them', () => {
    expect(format.dateSerial('2026-04-01')).toBe(46113);
    expect(format.dateSerial('1899-12-31')).toBe(1);
    expect(format.dateSerial('')).toBe('');
    expect(format.dateSerial('not a date')).toBe('');
    expect(format.monthLabel('2026-11-29')).toBe('Nov-26');
    // TEXT(d,"MMM") & " - Wk" & ROUNDUP(DAY(d)/7,0)
    expect(format.weekOfMonthByDay('2026-04-07')).toBe('Apr - Wk1');
    expect(format.weekOfMonthByDay('2026-04-08')).toBe('Apr - Wk2');
    expect(format.weekOfMonthByDay('2026-04-29')).toBe('Apr - Wk5');
    // Monday-based week of the month: 1 Nov 2026 is a Sunday (week 1), 2 Nov starts week 2.
    expect(format.weekOfMonthMonday('2026-11-01')).toBe('Nov - Wk 1');
    expect(format.weekOfMonthMonday('2026-11-02')).toBe('Nov - Wk 2');
    expect(format.weekOfMonthMonday('2026-11-29')).toBe('Nov - Wk 5');
  });

  it('rounds numbers to the ERP precision and keeps text as text', () => {
    expect(format.num('12.345678')).toBe(12.3457);
    expect(format.num(0, true)).toBe('');
    expect(format.num(0)).toBe(0);
    expect(format.num(null)).toBe('');
    expect(format.num('abc')).toBe('');
    expect(format.str('  0012 ')).toBe('0012');
    expect(format.times(3, 2.505)).toBe(7.52);
    expect(format.times(0, 5, true)).toBe('');
  });

  it('converts column letters both ways and quotes tab titles', () => {
    expect(format.colIndex('A')).toBe(0);
    expect(format.colIndex('BR')).toBe(69);
    expect(format.colIndex('CD')).toBe(81);
    for (const i of [0, 25, 26, 51, 52, 69, 81, 701, 702]) expect(format.colIndex(format.colLetter(i))).toBe(i);
    expect(format.a1("Inward FG ", 'A7:X')).toBe("'Inward FG '!A7:X");
    expect(format.a1("O'Brien", 'A1')).toBe("'O''Brien'!A1");
  });

  it('reads the register cells back out of a synced movement note', () => {
    const n = format.parseNotes('Supplier: ACME | PO: PO-1 | Ref: INV-9 | Type: Cutting Issue | Copper strip 20mm | Findings: Stock Audit Gap | Reason: count | HOD approval: blank | Remarks: ok');
    expect(n).toEqual({
      supplier: 'ACME', po: 'PO-1', ref: 'INV-9', type: 'Cutting Issue', description: 'Copper strip 20mm',
      findings: 'Stock Audit Gap', reason: 'count', approval: '', remarks: 'ok',
    });
    // The sync's own remarks are not sheet cells.
    expect(format.parseNotes('Month cell holds the date 01-04-26 | Item A').description).toBe('Item A');
    expect(format.parseNotes(null).description).toBe('');
  });

  it('compares cells as they read back (numbers within rounding, text exactly)', () => {
    expect(format.sameCell(1.23456, 1.2346)).toBe(true);
    expect(format.sameCell('', undefined)).toBe(true);
    expect(format.sameCell('0012', '0012')).toBe(true);
    expect(format.sameCell('0012', 12)).toBe(false);
    expect(format.sameCell(5, 6)).toBe(false);
    expect(format.rowDigest(['a', 1])).toBe(format.rowDigest(['a', 1.00000001]));
    expect(format.rowDigest(['a', 1])).not.toBe(format.rowDigest(['a', 2]));
  });
});

describe('write plan', () => {
  const d = (key: string, digest = key) => ({ key, cells: [key], digest });
  const i = (key: string, rowNo: number, digest = key) => ({ key, rowNo, digest });

  it('appends everything to an empty tab, from the first data row, in ERP order', () => {
    const p = plan.planTab([], [d('a'), d('b'), d('c')], 8);
    expect(p.appends.map((x) => [x.key, x.rowNo])).toEqual([['a', 8], ['b', 9], ['c', 10]]);
    expect(p.deletes).toEqual([]);
    expect(p.updates).toEqual([]);
    expect(p.dataRows).toBe(3);
    expect(p.renumberFrom).toBe(8);
  });

  it('writes nothing when nothing changed', () => {
    const p = plan.planTab([i('a', 8), i('b', 9)], [d('a'), d('b')], 8);
    expect(p.appends.length + p.updates.length + p.deletes.length).toBe(0);
    expect(p.unchanged).toBe(2);
    expect(p.renumberFrom).toBeNull();
  });

  it('rewrites a changed row in place, deletes a removed one bottom-up and appends a new one after the last row', () => {
    const p = plan.planTab(
      [i('a', 8), i('b', 9), i('c', 10), i('d', 11)],
      [d('a'), d('c', 'changed'), d('d'), d('e')],
      8,
    );
    expect(p.deletes).toEqual([9]);
    // c moved up from row 10 to 9 once b was removed.
    expect(p.updates).toEqual([{ rowNo: 9, key: 'c', cells: ['c'] }]);
    expect(p.appends).toEqual([{ rowNo: 11, key: 'e', cells: ['e'] }]);
    expect(p.index.map((x) => [x.key, x.rowNo])).toEqual([['a', 8], ['c', 9], ['d', 10], ['e', 11]]);
    expect(p.renumberFrom).toBe(9);
    expect(p.dataRows).toBe(4);
  });

  it('deletes several rows highest first so each row number stays valid', () => {
    const p = plan.planTab([i('a', 2), i('b', 3), i('c', 4), i('d', 5), i('e', 6)], [d('a'), d('c'), d('e')], 2);
    expect(p.deletes).toEqual([5, 3]);
    expect(p.index.map((x) => [x.key, x.rowNo])).toEqual([['a', 2], ['c', 3], ['e', 4]]);
  });

  it('refuses to write one ERP record twice, and an index that holds two keys on one row', () => {
    expect(() => plan.planTab([], [d('a'), d('a')], 2)).toThrow(/Duplicate ERP key/);
    expect(() => plan.planTab([i('a', 2), i('b', 2)], [d('a')], 2)).toThrow(/two keys/);
  });

  it('groups contiguous rows into one range', () => {
    expect(plan.runs([{ rowNo: 5 }, { rowNo: 2 }, { rowNo: 3 }, { rowNo: 9 }]).map((r) => r.map((x) => x.rowNo))).toEqual([[2, 3], [5], [9]]);
  });
});

describe('tab registry against the captured workbook templates', () => {
  const t = layout.templates();

  it('has a template for every workbook tab, with the same width, header rows and source title', () => {
    const workbookTabs = layout.TABS.filter((s) => s.category);
    expect(workbookTabs.length).toBe(21);
    for (const spec of workbookTabs) {
      const tpl = t.templates[spec.key];
      expect(tpl, spec.key).toBeDefined();
      expect(tpl!.width, spec.key).toBe(spec.width);
      expect(tpl!.headerRows, spec.key).toBe(spec.headerRows);
      expect(tpl!.category, spec.key).toBe(spec.category);
      // The source workbook is the category's live inventory workbook.
      expect(tpl!.source.spreadsheetId, spec.key).toBe(INVENTORY_SHEETS[spec.category!].spreadsheetId);
      // Same tab name, except the five 'Stock Adjustment' tabs (one spreadsheet cannot hold five).
      if (spec.kind === 'ADJUSTMENT') {
        expect(tpl!.source.title).toBe('Stock Adjustment');
        expect(spec.title).toMatch(/ Stock Adjustment$/);
      } else {
        expect(spec.title, spec.key).toBe(tpl!.source.title);
      }
      expect(tpl!.cells.length, spec.key).toBeLessThanOrEqual(spec.headerRows);
      expect(tpl!.dataFormats.length, spec.key).toBe(spec.width);
    }
  });

  it('gives every tab a unique title, and every movement tab the source tab its rows came from', () => {
    expect(new Set(layout.TABS.map((s) => s.title)).size).toBe(layout.TABS.length);
    for (const spec of layout.TABS.filter((s) => s.kind === 'MOVEMENT' || s.kind === 'ADJUSTMENT')) {
      expect(spec.sourceTab, spec.key).toBeTruthy();
      if (spec.kind === 'MOVEMENT') expect(spec.sourceTab).toBe(spec.title);
    }
    // Data starts on the same sheet row as in the workbook the inventory sync reads.
    for (const spec of layout.TABS.filter((s) => s.kind === 'STOCK' || s.kind === 'MOVEMENT')) {
      const c = INVENTORY_SHEETS[spec.category!];
      if (spec.kind === 'STOCK') {
        expect(spec.title, spec.key).toBe(c.stock.tab);
        expect(spec.headerRows, spec.key).toBe(c.stock.headerRow);
      } else {
        const m = c.movements.find((x) => x.tab === spec.sourceTab);
        expect(m, spec.key).toBeDefined();
        expect(spec.headerRows, spec.key).toBe(m!.firstRow - 1);
      }
    }
  });

  it('places an ERP-entered movement on the tab of its txn type, else of its direction', () => {
    expect(layout.tabForErpMovement('GENERAL', 'STORE_ISSUE', 'OUT')?.key).toBe('GENERAL.ISS');
    expect(layout.tabForErpMovement('GENERAL', 'SOMETHING_NEW', 'IN')?.key).toBe('GENERAL.GRN');
    expect(layout.tabForErpMovement('RM', 'PRODUCTION_INWARD', 'IN')?.key).toBe('RM.PROD');
    expect(layout.tabForErpMovement('FG', 'X', 'ADJUST')?.key).toBe('FG.ADJ');
  });

  it('builds a stock row with the ERP figures in the workbook columns', () => {
    const spec = layout.TAB_BY_KEY.get('RM.STOCK')!;
    const row = layout.stockRow(spec, {
      key: 'II-1', code: 'RM001', description: 'Copper', mainGroup: 'CU', uom: 'KG', rack: 'R1', rate: 10,
      weight1000: 0, opening: 5, openingWeight: 0, live: 7, liveWeight: null, adjustment: 1, purchaseCode: '',
      months: { 'Apr-26': { inQty: 2, inKg: 0, inAmt: 0, outQty: 1, outKg: 0, outAmt: 0 } },
    });
    expect(row.length).toBe(70);
    expect(row[format.colIndex('B')]).toBe('RM001');
    expect(row[format.colIndex('G')]).toBe(7);
    expect(row[format.colIndex('H')]).toBe(70);
    // April is the first month block (I..L): in qty, in value, out qty, out value.
    expect(row.slice(format.colIndex('I'), format.colIndex('L') + 1)).toEqual([2, 20, 1, 10]);
    expect(row[format.colIndex('BG')]).toBe(5);
    expect(row[format.colIndex('BM')]).toBe(1);
    // Not linked to a Purchase item: the code is listed as unlinked.
    expect(row[format.colIndex('BR')]).toBe('RM001');
  });

  it('builds movement and adjustment rows, the key going into the hidden column after the table', () => {
    const spec = layout.TAB_BY_KEY.get('GENERAL.ISS')!;
    const m = {
      key: 'INV-1', origin: 'SHEET' as const, txnType: 'STORE_ISSUE', direction: 'OUT' as const, code: 'G1', qty: 3, signedQty: 3,
      weight: null, uom: 'NOS', rate: 2, amount: 6, refNo: 'ISS-9', fromLoc: 'Main Store', toLoc: 'Scrap Store', dept: '',
      date: '2026-05-02', month: 'May-26', notes: format.parseNotes('Type: Issue | Bolt M8'), itemDescription: 'Bolt', mainGroup: 'HW', rack: '', weight1000: 0,
    };
    const row = layout.movementRow(spec, m);
    expect(row[format.colIndex('B')]).toBe('ISS-9');
    expect(row[format.colIndex('D')]).toBe(format.dateSerial('2026-05-02'));
    expect(row[format.colIndex('H')]).toBe('Bolt M8');
    expect(row[format.colIndex('N')]).toBe(3);
    expect(row[format.colIndex('S')]).toBe('Inventory FMS');
    const keyed = layout.withKey(spec, row, m.key);
    expect(keyed.length).toBe(spec.width + 1);
    expect(keyed[layout.keyCol(spec)]).toBe('INV-1');

    const adj = layout.adjustmentRow(layout.TAB_BY_KEY.get('RM.ADJ')!, { ...m, signedQty: -2, notes: format.parseNotes('Findings: Physical Stock Gap | Reason: count') });
    expect(adj[format.colIndex('H')]).toBe(-2);
    expect(adj[format.colIndex('C')]).toBe('Physical Stock Gap');
  });

  it('turns the captured dropdowns into rules Sheets accepts', () => {
    expect(engine.validationRule({ col: 2, type: 'DATE_EQ', values: [null as unknown as string], strict: true, ui: false }))
      .toEqual({ condition: { type: 'DATE_IS_VALID' }, strict: true, showCustomUi: false });
    expect(engine.validationRule({ col: 1, type: 'ONE_OF_LIST', values: [], strict: true, ui: true })).toBeNull();
    expect(engine.validationRule({ col: 1, type: 'ONE_OF_LIST', values: ['A', 'B'], strict: false, ui: true }))
      .toEqual({ condition: { type: 'ONE_OF_LIST', values: [{ userEnteredValue: 'A' }, { userEnteredValue: 'B' }] }, strict: false, showCustomUi: true });
    // Every ONE_OF_RANGE rule names a tab this spreadsheet has.
    const titles = new Set(layout.TABS.map((s) => s.title));
    for (const tpl of Object.values(t.templates)) {
      for (const v of tpl.validations.filter((x) => x.type === 'ONE_OF_RANGE')) {
        const m = /^='(.+)'!/.exec(v.values[0] ?? '');
        expect(m && titles.has(m[1]!), `${tpl.key}: ${v.values[0]}`).toBe(true);
      }
    }
  });

  it('builds format requests for every tab without a rule Sheets would reject', () => {
    for (const spec of layout.TABS) {
      const reqs = engine.formatRequests(spec, { sheetId: 7, title: spec.title, index: 0, rowCount: spec.headerRows + 10, columnCount: spec.width + 1, protectedRangeIds: [], hasFilter: false }, spec.headerRows + 10) as Record<string, any>[];
      const header = reqs.find((r) => r.updateCells)!.updateCells;
      expect(header.rows.length, spec.key).toBe(spec.headerRows);
      // The hidden key column is labelled on the last header row and hidden.
      expect(header.rows[spec.headerRows - 1].values[spec.width].userEnteredValue.stringValue).toBe(layout.KEY_HEADER);
      const hidden = reqs.find((r) => r.updateDimensionProperties?.range.startIndex === spec.width && r.updateDimensionProperties.range.dimension === 'COLUMNS');
      expect(hidden.updateDimensionProperties.properties.hiddenByUser).toBe(true);
      for (const r of reqs.filter((x) => x.setDataValidation)) {
        const c = r.setDataValidation.rule.condition;
        if (c.type !== 'DATE_IS_VALID') expect(c.values.length, `${spec.key} ${c.type}`).toBeGreaterThan(0);
      }
      const frozen = reqs[0].updateSheetProperties.properties.gridProperties;
      expect(frozen.frozenRowCount, spec.key).toBe(engine.templateFor(spec).frozenRows);
    }
  });
});

describe('grid size before the header is written', () => {
  it('reaches every row a header formula reads, so appending rows never moves the formula ranges', () => {
    const fg = layout.TAB_BY_KEY.get('FG.STOCK')!;
    // F8 of 'FG  Stock Live': =ROUNDUP(SUMIFS($I$12:$I$6611, $F$12:$F$6611, "Copper FG Material"), 2) & " KG"
    expect(engine.headerRowReach(engine.templateFor(fg))).toBeGreaterThanOrEqual(6611);
    expect(engine.minimumRows(fg)).toBeGreaterThan(engine.headerRowReach(engine.templateFor(fg)));
    for (const spec of layout.TABS) {
      expect(engine.minimumRows(spec), spec.key).toBeGreaterThanOrEqual(spec.headerRows + 1000);
      const reach = engine.headerRowReach(engine.templateFor(spec));
      if (reach <= 100_000) expect(engine.minimumRows(spec), spec.key).toBeGreaterThan(reach);
    }
    // An open-ended workbook range ('RM Outward' H6: =COUNTA(H8:H1049604)) is not a grid size,
    // and every growth writes the header formulas again exactly as the workbook has them.
    const out = layout.TAB_BY_KEY.get('RM.OUT')!;
    expect(engine.headerRowReach(engine.templateFor(out))).toBeGreaterThan(1_000_000);
    expect(engine.minimumRows(out)).toBe(out.headerRows + 1000);
    const again = engine.headerFormulaRequests(out, 3) as { updateCells: { rows: { values: { userEnteredValue: { formulaValue: string } }[] }[] } }[];
    expect(again.map((r) => r.updateCells.rows[0]!.values[0]!.userEnteredValue.formulaValue)).toContain('=COUNTA(H8:H1049604)&" Item"');
    // A function name or a number in text is not a row reference.
    const t = { ...engine.templateFor(fg), cells: [[{ f: '=LOG10(5) & "A12"' }, { f: '=SUM(B2:B40)' }]] };
    expect(engine.headerRowReach(t)).toBe(40);
  });
});

describe('target guard', () => {
  it('never accepts a spreadsheet another sync reads or writes', () => {
    for (const c of Object.values(INVENTORY_SHEETS)) expect(config.forbiddenTarget(c.spreadsheetId)).toMatch(/inventory workbook/);
    expect(config.forbiddenTarget('1v-r7cdHsnWBPJhe7RgaNYgnl5T7kPhvAIIf58-q770g')).toMatch(/replica/);
    expect(config.forbiddenTarget('SOME_OTHER_SHEET_ID_1234567890', ['SOME_OTHER_SHEET_ID_1234567890'])).toMatch(/another sync/);
    expect(config.forbiddenTarget('1lSviRt6L6ZmsnHo9x8IjoWZR5FHoL64tSsoTxcBHHw8')).toBeNull();
  });

  it('is off by default: nothing is configured without the spreadsheet id', () => {
    const cfg = config.invDbConfig();
    expect(cfg.configured).toBe(false);
    expect(cfg.enabled).toBe(false);
  });
});
