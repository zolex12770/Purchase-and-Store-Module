async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginJson = await loginRes.json();
  const token = loginJson.data?.accessToken;
  if (!token) {
    console.error('Login failed:', loginJson);
    return;
  }

  // 1. Fetch requisitions list
  const res = await fetch('http://localhost:4001/api/v1/requisitions?pageSize=5', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const data = await res.json();
  console.log('Requisitions meta:', data.meta);
  console.log('Sample requisitions (up to 2):', JSON.stringify((data.data || []).slice(0, 2), null, 2));

  // 2. Fetch settings
  const setRes = await fetch('http://localhost:4001/api/v1/admin/settings', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const setData = await setRes.json();
  console.log('Settings keys:', Object.keys(setData.data || {}));
  console.log('Purchasing settings:', Object.entries(setData.data || {}).filter(([k]) => k.includes('indent') || k.includes('po') || k.includes('purchase')));
}

main().catch(console.error);
