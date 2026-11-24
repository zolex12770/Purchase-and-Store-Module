/**
 * CLI: diagnose the database. `npm run db:doctor` (`-- --json` prints only the
 * integrity report, as JSON — the same object GET /admin/data-management/integrity returns).
 *
 * Answers the two questions an operator actually has when something looks wrong:
 * "can the database be opened?" and "is the data self-consistent?" — and, when
 * the answer is no, says exactly what to do next.
 *
 * The integrity checks are the shared registry of domain/integrity-checks.ts, so the
 * doctor and the Data Management integrity report always count the same thing. The
 * eight ADR-005 invariants (marked `invariant`) decide the exit code, as before; every
 * other check is printed as a finding to review.
 */
import fs from 'node:fs';
import { ensureStorageDirs, env, paths } from '../config/env.js';
import { getDatabase, closeDatabase, databaseLabel, inspectDirectoryLock, type Database } from './driver.js';
import { query } from './index.js';
import { runIntegrityChecks, type IntegrityReport } from '../domain/integrity-checks.js';

/** `--json`: print only the integrity report as JSON (machine-readable). */
const JSON_MODE = process.argv.includes('--json');

/* Plain console output: this is a diagnostic tool, not application logging. */
const out = (m: string) => { if (!JSON_MODE) console.log(m); };
const ok = (m: string) => out(`  \x1b[32m✓\x1b[0m ${m}`);
const bad = (m: string) => out(`  \x1b[31m✗\x1b[0m ${m}`);
const warn = (m: string) => out(`  \x1b[33m!\x1b[0m ${m}`);
const info = (m: string) => out(`    ${m}`);

async function main(): Promise<void> {
  ensureStorageDirs();

  out('\nZOLEX database doctor');
  out('─'.repeat(60));
  out(`Driver   : ${env.DB_DRIVER}`);
  out(`Location : ${databaseLabel()}`);
  out(`Backups  : ${paths.backups}`);
  out('─'.repeat(60));

  /* ── Storage ──────────────────────────────────────────────────────────── */
  out('\nStorage');
  if (env.DB_DRIVER === 'pglite') {
    const exists = fs.existsSync(paths.database);
    exists ? ok(`Data directory exists: ${paths.database}`) : bad('Data directory does not exist yet');

    // Uses the driver's own rule, so the doctor and the engine can never
    // disagree about whether a lock is live.
    const lock = inspectDirectoryLock(paths.database);
    if (lock.state === 'held') {
      bad(`Database is currently open by process ${lock.pid} (heartbeat ${lock.ageSeconds}s ago)`);
      info('Stop that process before running maintenance commands.');
    } else if (lock.state === 'stale') {
      ok(`Stale lock from process ${lock.pid} (last heartbeat ${lock.ageSeconds}s ago) — it will be reclaimed automatically`);
    } else if (lock.state === 'unreadable') {
      ok('An unreadable lock file is present — it will be reclaimed automatically');
    } else {
      ok('No process lock held');
    }
  } else {
    ok('Using an external PostgreSQL server');
  }

  const backups = fs.existsSync(paths.backups)
    ? fs.readdirSync(paths.backups).filter((f) => f.endsWith('.json'))
    : [];
  if (backups.length > 0) ok(`${backups.length} backup(s) available`);
  else bad('No backups exist — create one from Admin → Backup & Restore');

  /* ── Connectivity ─────────────────────────────────────────────────────── */
  out('\nConnectivity');
  let db: Database;
  try {
    db = await getDatabase();
    ok('Database opens successfully');
  } catch (err) {
    bad('Database CANNOT be opened');
    // Always shown, also in --json mode: the caller must learn why there is no report.
    console.error(`\n${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  const version = await query<{ v: string }>('SELECT version() AS v');
  ok(`Engine: ${(version[0]?.v ?? '').split(' on ')[0]}`);

  const migrations = await query<{ version: string }>(
    'SELECT version FROM schema_migrations ORDER BY version',
  ).catch(() => []);
  if (migrations.length === 0) {
    bad('No migrations applied — run npm run migrate');
  } else {
    ok(`${migrations.length} migration(s) applied (latest: ${migrations.at(-1)?.version})`);
  }

  /* ── Volumes ──────────────────────────────────────────────────────────── */
  out('\nRecord counts');
  for (const t of ['users', 'suppliers', 'items', 'purchase_indent_headers',
    'purchase_order_headers', 'grn_headers', 'audit_logs']) {
    try {
      const rows = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${t}`);
      info(`${t.padEnd(26)} ${String(rows[0]?.n ?? 0).padStart(8)}`);
    } catch {
      bad(`${t} — table missing`);
    }
  }

  /* ── Integrity ────────────────────────────────────────────────────────── */
  // A check that could not run is a failure too: the doctor would otherwise claim
  // something it did not verify.
  const report: IntegrityReport = await runIntegrityChecks(db);
  if (JSON_MODE) process.stdout.write(`${JSON.stringify(report)}\n`);

  let failures = 0;
  out('\nData integrity — invariants (ADR-005)');
  for (const r of report.checks.filter((c) => c.invariant)) {
    if (r.status === 'OK') ok(r.label);
    else if (r.status === 'ERROR') { bad(`${r.label} — ${r.note}`); failures++; }
    else {
      bad(`${r.label} — ${r.count} violation(s), e.g. ${r.samples.map((x) => x.docNo).join(', ')}`);
      failures++;
    }
  }

  out('\nData integrity — findings to review (Admin → Data Management → Data integrity)');
  for (const r of report.checks.filter((c) => !c.invariant && c.status !== 'NOT_VERIFIED')) {
    if (r.status === 'OK') ok(`${r.code}: ${r.label}`);
    else if (r.status === 'FINDINGS') {
      warn(`${r.code}: ${r.label} — ${r.count} ${r.unit}, e.g. ${r.samples.slice(0, 3).map((x) => x.docNo).join(', ')}`);
    } else { bad(`${r.code}: ${r.label} — ${r.note}`); failures++; }
  }

  out('\nNot verified here (needs the Google sheets)');
  for (const r of report.checks.filter((c) => c.status === 'NOT_VERIFIED')) info(`${r.label}: ${r.note}`);

  out('\n' + '─'.repeat(60));
  if (failures === 0) {
    out(`\x1b[32mAll invariants hold.\x1b[0m ${report.summary.withFindings} finding(s) to review.\n`);
  } else {
    out(`\x1b[31m${failures} check(s) failed.\x1b[0m Investigate before relying on reports.\n`);
  }

  await closeDatabase();
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error('\nDoctor failed to run:\n', err);
  await closeDatabase().catch(() => undefined);
  process.exit(1);
});
