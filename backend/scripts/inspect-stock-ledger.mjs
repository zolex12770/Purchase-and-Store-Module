async function main() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const loginJson = await loginRes.json();
  const token = loginJson.data?.accessToken;

  const res = await fetch('http://localhost:4001/api/v1/reports/store-registers/requisition-issue', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const data = await res.json();
  console.log('Response status:', res.status);
  console.log('Response data:', data);
}

main().catch(console.error);
