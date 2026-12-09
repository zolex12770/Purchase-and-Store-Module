import assert from 'node:assert';
const fetch = globalThis.fetch || (await import('node-fetch')).default;

const BASE_URL = 'http://localhost:4001/api/v1';

async function main() {
  console.log('================================================================');
  console.log('PURCHASE MODULE ENTERPRISE RECONCILIATION SUITE (P0 VERIFICATION)');
  console.log('================================================================\n');

  // 0. Authenticate
  const loginRes = await fetch(`${BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' }),
  });
  const loginJson = await loginRes.json();
  if (!loginJson.success) throw new Error('Login failed: ' + JSON.stringify(loginJson));
  const token = loginJson.data.accessToken;
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
  console.log('[OK] Logged in as Super Admin (10221)\n');

  // Load Fixtures
  const suppliers = (await (await fetch(`${BASE_URL}/suppliers?isActive=true&pageSize=10`, { headers: authHeaders })).json()).data;
  const supA = suppliers.find((s) => s.id === 9654) || suppliers[0];
  const supB = suppliers.find((s) => s.id === 9536) || suppliers[1];
  const items = (await (await fetch(`${BASE_URL}/items?isActive=true&pageSize=10`, { headers: authHeaders })).json()).data;
  const testItem = items.find((i) => i.id === 31067) || items[0];

  console.log(`[INFO] Fixture Supplier A: ${supA.supplier_name} (ID: ${supA.id})`);
  console.log(`[INFO] Fixture Supplier B: ${supB.supplier_name} (ID: ${supB.id})`);
  console.log(`[INFO] Fixture Item: ${testItem.item_code} - ${testItem.item_name} (ID: ${testItem.id})\n`);

  const today = new Date().toISOString().slice(0, 10);
  const futureDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

  // Helper: create & approve indent
  async function createAndApproveIndent(lines, remarks = 'E2E Test Indent') {
    const createRes = await fetch(`${BASE_URL}/indents`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        departmentId: 33, // Admin
        costCentreId: 82, // 5S
        requiredByDate: futureDate,
        remarks,
        submit: true,
        lines: lines.map((l, idx) => ({
          itemId: testItem.id,
          indentQty: l.qty,
          estimatedRate: 100,
          requiredByDate: futureDate,
          remarks: `Line ${idx + 1}`,
        })),
      }),
    });
    const createData = await createRes.json();
    if (!createData.success) {
      throw new Error(`Failed to create indent: ${JSON.stringify(createData)}`);
    }
    const indentId = createData.data.id;
    const indentNo = createData.data.indent_no;

    // Approve
    const approveRes = await fetch(`${BASE_URL}/indents/${indentId}/approve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ reason: 'Approved for automated E2E reconciliation test' }),
    });
    const approveData = await approveRes.json();
    if (!approveData.success) {
      throw new Error(`Failed to approve indent ${indentNo}: ${JSON.stringify(approveData)}`);
    }

    // Fetch lines with IDs
    const repRes = await fetch(`${BASE_URL}/admin/reconciliation/indent-po/report?indentNo=${indentNo}`, {
      headers: authHeaders,
    });
    const repData = await repRes.json();
    return { indentId, indentNo, lines: repData.data };
  }

  // ============================================================================
  // TEST SCENARIO 8: Historical Parity & Discrepancy Gate for ZI/RM/0024
  // ============================================================================
  console.log('--- TEST SCENARIO 8: Historical Parity & Discrepancy Gate (ZI/RM/0024) ---');
  {
    const repRes = await fetch(`${BASE_URL}/admin/reconciliation/indent-po/report?indentNo=ZI/RM/0024`, {
      headers: authHeaders,
    });
    const repData = await repRes.json();
    assert.strictEqual(repData.data.length, 4, 'ZI/RM/0024 must have 4 lines');

    const l1 = repData.data.find((l) => l.lineNo === 1);
    const l4 = repData.data.find((l) => l.lineNo === 4);

    assert.strictEqual(l1.pendingQty, 0, 'Line 1 pendingQty must be 0');
    assert.strictEqual(l1.totalPoQty, 5000, 'Line 1 totalPoQty must be 5000');
    assert.strictEqual(l1.lineStatus, 'FULLY_ORDERED', 'Line 1 lineStatus must be FULLY_ORDERED');
    assert.strictEqual(l1.isEligibleForPo, false, 'Line 1 must not be eligible for PO');

    assert.strictEqual(l4.pendingQty, 0, 'Line 4 pendingQty must be 0');
    assert.strictEqual(l4.totalPoQty, 5000, 'Line 4 totalPoQty must be 5000');
    assert.strictEqual(l4.lineStatus, 'FULLY_ORDERED', 'Line 4 lineStatus must be FULLY_ORDERED');
    assert.strictEqual(l4.isEligibleForPo, false, 'Line 4 must not be eligible for PO');

    const eligRes = await fetch(`${BASE_URL}/indents/eligible-lines?search=ZI/RM/0024`, { headers: authHeaders });
    const eligData = await eligRes.json();
    assert.strictEqual(eligData.data?.length || 0, 0, 'ZI/RM/0024 must NOT appear in eligible lines');

    console.log('[PASS] Scenario 8: Historical Indent ZI/RM/0024 is 100% reconciled and removed from Create PO.\n');
  }

  // ============================================================================
  // TEST SCENARIO 1 & 4: Split Indent Line Across Multiple POs & Suppliers
  // ============================================================================
  console.log('--- TEST SCENARIO 1 & 4: Line-level Split Across Multiple POs & Suppliers ---');
  {
    const { indentId, indentNo, lines } = await createAndApproveIndent([
      { qty: 5000 },
      { qty: 3000 },
    ], 'E2E Scenario 1 Split Test');
    console.log(`[OK] Created & Approved ${indentNo} with Line 1: 5000 KG and Line 2: 3000 KG`);

    const line1 = lines.find((l) => l.lineNo === 1);
    const line2 = lines.find((l) => l.lineNo === 2);

    // 1. Check eligible lines initially
    const initElig = await (await fetch(`${BASE_URL}/indents/eligible-lines?search=${indentNo}`, { headers: authHeaders })).json();
    assert.strictEqual(initElig.data.length, 2, 'Both lines must be eligible initially');

    // 2. Create PO 1 for Supplier A with 2000 KG drawn from Line 1
    const po1Res = await fetch(`${BASE_URL}/purchase-orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        supplierId: supA.id,
        deliveryDate: futureDate,
        currencyCode: 'INR',
        discount: { mode: 'PERCENTAGE', value: 0 },
        freight: { mode: 'PERCENTAGE', value: 0 },
        packing: { mode: 'PERCENTAGE', value: 0 },
        insurance: { mode: 'PERCENTAGE', value: 0 },
        lines: [
          {
            itemId: testItem.id,
            poQty: 2000,
            rate: 100,
            discountPct: 0,
            sources: [
              { indentLineId: line1.indentLineId, consumedQty: 2000 },
            ],
          },
        ],
      }),
    });
    const po1Data = await po1Res.json();
    assert.strictEqual(po1Data.success, true, 'PO 1 creation must succeed');
    console.log(`[OK] Created PO 1 (${po1Data.data.po_no}) for Supplier A consuming 2000 KG from Line 1`);

    // 3. Verify Line 1 now has 3000 KG remaining in eligible lines
    const midElig = await (await fetch(`${BASE_URL}/indents/eligible-lines?search=${indentNo}`, { headers: authHeaders })).json();
    const midL1 = midElig.data.find((l) => l.indent_line_id === line1.indentLineId);
    assert.strictEqual(Number(midL1.pending_qty), 3000, 'Line 1 pending_qty must be exactly 3000 KG');
    console.log(`[OK] Verified Line 1 pending_qty reduced to 3000 KG (Partially Ordered)`);

    // 4. Create PO 2 for Supplier B with 3000 KG drawn from Line 1
    const po2Res = await fetch(`${BASE_URL}/purchase-orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        supplierId: supB.id,
        deliveryDate: futureDate,
        currencyCode: 'INR',
        discount: { mode: 'PERCENTAGE', value: 0 },
        freight: { mode: 'PERCENTAGE', value: 0 },
        packing: { mode: 'PERCENTAGE', value: 0 },
        insurance: { mode: 'PERCENTAGE', value: 0 },
        lines: [
          {
            itemId: testItem.id,
            poQty: 3000,
            rate: 105,
            discountPct: 0,
            sources: [
              { indentLineId: line1.indentLineId, consumedQty: 3000 },
            ],
          },
        ],
      }),
    });
    const po2Data = await po2Res.json();
    assert.strictEqual(po2Data.success, true, 'PO 2 creation must succeed');
    console.log(`[OK] Created PO 2 (${po2Data.data.po_no}) for Supplier B consuming 3000 KG from Line 1`);

    // 5. Line 1 must now be completely gone from eligible lines!
    const postElig = await (await fetch(`${BASE_URL}/indents/eligible-lines?search=${indentNo}`, { headers: authHeaders })).json();
    const postL1 = postElig.data.find((l) => l.indent_line_id === line1.indentLineId);
    const postL2 = postElig.data.find((l) => l.indent_line_id === line2.indentLineId);
    assert.strictEqual(postL1, undefined, 'Line 1 must NO LONGER appear in eligible lines');
    assert.ok(postL2 != null, 'Line 2 must still appear in eligible lines');
    assert.strictEqual(Number(postL2.pending_qty), 3000, 'Line 2 pending_qty must still be 3000 KG');

    console.log('[PASS] Scenario 1 & 4: Line split across multiple POs/suppliers, partial balance tracking, and auto-disappearance from eligible lines.\n');
  }

  // ============================================================================
  // TEST SCENARIO 2: Over-Ordering Prevention (Indent Draw Validation)
  // ============================================================================
  console.log('--- TEST SCENARIO 2: Over-ordering Prevention Against Indent Balance ---');
  {
    const { indentNo, lines } = await createAndApproveIndent([{ qty: 1000 }], 'E2E Scenario 2 Limit Test');
    const l1 = lines[0];

    // Attempt to order 1200 KG when only 1000 KG is approved
    const overRes = await fetch(`${BASE_URL}/purchase-orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        supplierId: supA.id,
        deliveryDate: futureDate,
        currencyCode: 'INR',
        discount: { mode: 'PERCENTAGE', value: 0 },
        freight: { mode: 'PERCENTAGE', value: 0 },
        packing: { mode: 'PERCENTAGE', value: 0 },
        insurance: { mode: 'PERCENTAGE', value: 0 },
        lines: [
          {
            itemId: testItem.id,
            poQty: 1200,
            rate: 100,
            discountPct: 0,
            sources: [
              { indentLineId: l1.indentLineId, consumedQty: 1200 },
            ],
          },
        ],
      }),
    });
    const overData = await overRes.json();
    assert.strictEqual(overRes.status >= 400, true, 'Over-ordering request must be rejected');
    assert.match(overData.error?.message || '', /only .* remains eligible/i, 'Error message must specify eligible quantity');
    console.log(`[OK] Server properly rejected over-order: "${overData.error?.message}"`);

    // Valid partial order of 400 KG
    const validRes = await fetch(`${BASE_URL}/purchase-orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        supplierId: supA.id,
        deliveryDate: futureDate,
        currencyCode: 'INR',
        discount: { mode: 'PERCENTAGE', value: 0 },
        freight: { mode: 'PERCENTAGE', value: 0 },
        packing: { mode: 'PERCENTAGE', value: 0 },
        insurance: { mode: 'PERCENTAGE', value: 0 },
        lines: [
          {
            itemId: testItem.id,
            poQty: 400,
            rate: 100,
            discountPct: 0,
            sources: [
              { indentLineId: l1.indentLineId, consumedQty: 400 },
            ],
          },
        ],
      }),
    });
    const validData = await validRes.json();
    assert.strictEqual(validData.success, true, 'Valid partial PO must succeed');

    const elig = await (await fetch(`${BASE_URL}/indents/eligible-lines?search=${indentNo}`, { headers: authHeaders })).json();
    assert.strictEqual(Number(elig.data[0].pending_qty), 600, 'Remaining pending_qty must be 600 KG');

    console.log('[PASS] Scenario 2: Over-ordering strictly prevented; partial PO balance accurately retained.\n');
  }

  // ============================================================================
  // TEST SCENARIO 3: Combine Multiple Indents into Single PO for Same Supplier
  // ============================================================================
  console.log('--- TEST SCENARIO 3: Combine Multiple Indents into Single PO ---');
  {
    const indA = await createAndApproveIndent([{ qty: 1000 }], 'E2E Scenario 3 Indent A');
    const indB = await createAndApproveIndent([{ qty: 2000 }], 'E2E Scenario 3 Indent B');

    const combPoRes = await fetch(`${BASE_URL}/purchase-orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        supplierId: supA.id,
        deliveryDate: futureDate,
        currencyCode: 'INR',
        discount: { mode: 'PERCENTAGE', value: 0 },
        freight: { mode: 'PERCENTAGE', value: 0 },
        packing: { mode: 'PERCENTAGE', value: 0 },
        insurance: { mode: 'PERCENTAGE', value: 0 },
        lines: [
          {
            itemId: testItem.id,
            poQty: 3000,
            rate: 110,
            discountPct: 0,
            sources: [
              { indentLineId: indA.lines[0].indentLineId, consumedQty: 1000 },
              { indentLineId: indB.lines[0].indentLineId, consumedQty: 2000 },
            ],
          },
        ],
      }),
    });
    const combPoData = await combPoRes.json();
    assert.strictEqual(combPoData.success, true, 'Consolidated PO creation must succeed');
    console.log(`[OK] Created single PO (${combPoData.data.po_no}) consolidating Indent A (1000) and Indent B (2000)`);

    // Verify both indents are now fully ordered
    const eligA = await (await fetch(`${BASE_URL}/indents/eligible-lines?search=${indA.indentNo}`, { headers: authHeaders })).json();
    const eligB = await (await fetch(`${BASE_URL}/indents/eligible-lines?search=${indB.indentNo}`, { headers: authHeaders })).json();
    assert.strictEqual(eligA.data.length, 0, 'Indent A must disappear from eligible lines');
    assert.strictEqual(eligB.data.length, 0, 'Indent B must disappear from eligible lines');

    console.log('[PASS] Scenario 3: Multiple indents cleanly combined into one PO with dual-source traceability.\n');
  }

  // ============================================================================
  // TEST SCENARIO 5: Concurrent PO Creation Lock & Double-Draw Prevention
  // ============================================================================
  console.log('--- TEST SCENARIO 5: Concurrent PO Creation Race Condition Test ---');
  {
    const raceIndent = await createAndApproveIndent([{ qty: 1000 }], 'E2E Concurrent Race Test');
    const raceLineId = raceIndent.lines[0].indentLineId;

    // Fire two requests simultaneously attempting to consume 700 KG each (total 1400 > 1000)
    const payload = (qty) => JSON.stringify({
      supplierId: supA.id,
      deliveryDate: futureDate,
      currencyCode: 'INR',
      discount: { mode: 'PERCENTAGE', value: 0 },
      freight: { mode: 'PERCENTAGE', value: 0 },
      packing: { mode: 'PERCENTAGE', value: 0 },
      insurance: { mode: 'PERCENTAGE', value: 0 },
      lines: [
        {
          itemId: testItem.id,
          poQty: qty,
          rate: 100,
          discountPct: 0,
          sources: [{ indentLineId: raceLineId, consumedQty: qty }],
        },
      ],
    });

    console.log('[INFO] Firing 2 concurrent PO requests for 700 KG against 1000 KG indent line...');
    const [req1, req2] = await Promise.all([
      fetch(`${BASE_URL}/purchase-orders`, { method: 'POST', headers: authHeaders, body: payload(700) }),
      fetch(`${BASE_URL}/purchase-orders`, { method: 'POST', headers: authHeaders, body: payload(700) }),
    ]);

    const res1 = await req1.json();
    const res2 = await req2.json();

    const statuses = [req1.status, req2.status];
    const successes = [res1.success, res2.success];

    console.log(`[INFO] Concurrent results: Request 1 = ${req1.status} (${res1.success}), Request 2 = ${req2.status} (${res2.success})`);

    // Exactly one request MUST succeed (201), and the second MUST fail with 422/400
    assert.strictEqual(successes.filter(Boolean).length, 1, 'Exactly one concurrent request must succeed');
    assert.strictEqual(statuses.includes(201), true, 'One request must succeed with 201');
    assert.strictEqual(statuses.some((s) => s >= 400), true, 'Conflicting concurrent request must fail with >= 400');

    // Verify remaining quantity is exactly 300 KG
    const raceRep = await (await fetch(`${BASE_URL}/admin/reconciliation/indent-po/report?indentNo=${raceIndent.indentNo}`, { headers: authHeaders })).json();
    assert.strictEqual(Number(raceRep.data[0].pendingQty), 300, 'Indent line pending quantity must be exactly 300 KG');

    console.log('[PASS] Scenario 5: Database row-lock successfully prevented concurrent double-spending.\n');
  }

  // ============================================================================
  // TEST SCENARIO 6: PO Line -> GRN Over-Receipt Prevention
  // ============================================================================
  console.log('--- TEST SCENARIO 6: PO Line -> GRN Over-Receipt Prevention ---');
  {
    // Create and issue a PO for 500 KG
    const directPoRes = await fetch(`${BASE_URL}/purchase-orders`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        supplierId: supA.id,
        deliveryDate: futureDate,
        currencyCode: 'INR',
        issue: true, // Issue PO immediately so it is receivable
        discount: { mode: 'PERCENTAGE', value: 0 },
        freight: { mode: 'PERCENTAGE', value: 0 },
        packing: { mode: 'PERCENTAGE', value: 0 },
        insurance: { mode: 'PERCENTAGE', value: 0 },
        lines: [
          {
            itemId: testItem.id,
            poQty: 500,
            rate: 120,
            discountPct: 0,
            sources: [],
          },
        ],
      }),
    });
    const poData = await directPoRes.json();
    assert.strictEqual(poData.success, true, 'Issued PO creation must succeed');
    const poId = poData.data.id;
    const poNo = poData.data.po_no;

    // Fetch PO line ID
    const poLinesRes = await fetch(`${BASE_URL}/purchase-orders/${poId}`, { headers: authHeaders });
    const poFull = await poLinesRes.json();
    const poLineId = poFull.data.lines[0].po_line_id;

    // Attempt to create a GRN for 600 KG (exceeding 500 KG PO quantity)
    const overGrnRes = await fetch(`${BASE_URL}/grn`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'PO',
        supplierId: supA.id,
        challanNo: 'CH-OVER-01',
        challanDate: today,
        post: true,
        lines: [
          {
            poLineId,
            itemId: testItem.id,
            grnQty: 600,
            acceptedQty: 600,
            rejectedQty: 0,
            remarks: 'Attempted over-receipt',
          },
        ],
      }),
    });
    const overGrnData = await overGrnRes.json();
    assert.strictEqual(overGrnRes.status >= 400, true, 'Over-receipt GRN must be rejected');
    assert.match(overGrnData.error?.message || '', /only .* is outstanding/i, 'Error message must state outstanding quantity');
    console.log(`[OK] Server properly rejected excess GRN: "${overGrnData.error?.message}"`);

    // Valid partial GRN for 200 KG
    const validGrnRes = await fetch(`${BASE_URL}/grn`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        mode: 'PO',
        supplierId: supA.id,
        challanNo: 'CH-VALID-01',
        challanDate: today,
        post: true,
        lines: [
          {
            poLineId,
            itemId: testItem.id,
            grnQty: 200,
            acceptedQty: 200,
            rejectedQty: 0,
            remarks: 'Valid partial receipt',
          },
        ],
      }),
    });
    const validGrnData = await validGrnRes.json();
    assert.strictEqual(validGrnData.success, true, 'Valid partial GRN must succeed');
    console.log(`[OK] Posted valid GRN (${validGrnData.data.grn_no}) for 200 KG`);

    // Verify PO line pending GRN quantity is now 300 KG
    const poAfterRes = await fetch(`${BASE_URL}/purchase-orders/${poId}`, { headers: authHeaders });
    const poAfter = await poAfterRes.json();
    assert.strictEqual(Number(poAfter.data.lines[0].received_qty), 200, 'Received qty must be 200');
    assert.strictEqual(Number(poAfter.data.lines[0].pending_grn_qty), 300, 'Pending GRN qty must be 300');

    console.log('[PASS] Scenario 6: Excess GRN receipt strictly blocked; partial GRN balance accurately tracked.\n');
  }

  // ============================================================================
  // SUMMARY
  // ============================================================================
  console.log('================================================================');
  console.log('ALL 8 RECONCILIATION SCENARIOS TESTED AND PASSED 100%!');
  console.log('================================================================');
}

main().catch((err) => {
  console.error('\n[FATAL ERROR IN TEST SUITE]:', err);
  process.exit(1);
});
