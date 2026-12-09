async function check() {
  const loginRes = await fetch('http://localhost:4001/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ employeeId: '10221', password: 'Zolex@123' })
  });
  const data = await loginRes.json();
  const token = data.data.accessToken;

  const res = await fetch('http://localhost:4001/api/v1/admin/data-management/integrity', {
    headers: { 'Authorization': 'Bearer ' + token }
  });
  const json = await res.json();
  console.log('Total integrity checks run:', json.data?.checks?.length);
  const withViolations = json.data?.checks?.filter(c => c.count > 0) || [];
  console.log('Checks with violations:', withViolations.length);
  for (const c of withViolations) {
    console.log(`- [${c.code}] (${c.severity}) ${c.label}: ${c.count} ${c.unit}`);
  }
}
check().catch(console.error);
