async function check() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  // 1. Fetch Indent ZI/RM/0024
  const indRes = await fetch('http://localhost:4001/api/v1/indents?search=ZI/RM/0024', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const indData = await indRes.json();
  console.log('Indent ZI/RM/0024 search results:', indData.data?.length);
  if (indData.data?.length) {
    console.log('Indent Header:', JSON.stringify(indData.data[0]));
    const id = indData.data[0].id;
    const detailRes = await fetch('http://localhost:4001/api/v1/indents/' + id, {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    const detail = await detailRes.json();
    console.log('Indent Lines:', JSON.stringify(detail.data?.lines, null, 2));
  }

  // 2. Fetch PO Z/RM/00023 and Z/RM/00024
  for (const poNo of ['Z/RM/00023', 'Z/RM/00024']) {
    const poRes = await fetch('http://localhost:4001/api/v1/purchase-orders?search=' + encodeURIComponent(poNo), {
      headers: { 'Authorization': 'Bearer ' + token }
    });
    const poData = await poRes.json();
    console.log(`PO ${poNo} search results:`, poData.data?.length);
    if (poData.data?.length) {
      console.log(`PO ${poNo} Header:`, JSON.stringify(poData.data[0]));
      const poId = poData.data[0].id;
      const poDetailRes = await fetch('http://localhost:4001/api/v1/purchase-orders/' + poId, {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      const poDetail = await poDetailRes.json();
      console.log(`PO ${poNo} Lines:`, JSON.stringify(poDetail.data?.lines, null, 2));
    }
  }

  // 3. Check eligible lines for ZI/RM/0024
  const eligRes = await fetch('http://localhost:4001/api/v1/indents/eligible-lines?search=ZI/RM/0024', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const eligData = await eligRes.json();
  console.log('Eligible lines matching ZI/RM/0024:', JSON.stringify(eligData.data, null, 2));
}

check().catch(console.error);
