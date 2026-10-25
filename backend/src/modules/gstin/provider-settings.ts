/**
 * The GSTIN provider's settings, read when they are needed rather than only at start-up, so that an
 * administrator who adds the provider's keys to backend/.env makes automatic lookup work on the next
 * search — no restart (and no deployment) needed.
 *
 *   - The settings file is backend/.env (the backend's working directory), or the file named by
 *     GST_PROVIDER_SETTINGS_FILE. When it exists it is the source of truth for these keys: a key
 *     removed from it is off at once, even though dotenv copied it into the environment at start-up.
 *     When it does not exist, the process environment is used (pm2 env).
 *   - Tests (NODE_ENV=test) never read backend/.env: they use the process environment, or the file
 *     GST_PROVIDER_SETTINGS_FILE names. A test run in a checkout whose .env holds the live keys must
 *     not sign in with them (a new ClearTax token revokes the one the live backend holds).
 *   - Only the provider keys are taken from the file; no other setting is ever read through here.
 *   - The file is re-read only when its modification time or size changes. Nothing is logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

const PROVIDER_KEY = /^(GST_API_PROVIDER|GST_API_TIMEOUT_MS|CLEARTAX_[A-Z_]+|SANDBOX_[A-Z_]+)$/;

let cache: { file: string; mtimeMs: number; size: number; values: Record<string, string> } | null = null;

/** Where the settings are read from (shown to administrators as the place to put the keys). */
export function providerSettingsFile(): string {
  const named = (process.env.GST_PROVIDER_SETTINGS_FILE ?? '').trim();
  return path.resolve(named || path.join(process.cwd(), '.env'));
}

/** The provider keys in the settings file, or null when there is no such file. */
function fileValues(): Record<string, string> | null {
  if (process.env.NODE_ENV === 'test' && !(process.env.GST_PROVIDER_SETTINGS_FILE ?? '').trim()) {
    cache = null;
    return null;
  }
  const file = providerSettingsFile();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    cache = null;
    return null;
  }
  if (cache && cache.file === file && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.values;
  let values: Record<string, string>;
  try {
    values = Object.fromEntries(Object.entries(dotenv.parse(fs.readFileSync(file))).filter(([k]) => PROVIDER_KEY.test(k)));
  } catch {
    // Held by an editor or a virus scanner for a moment: the values last read stay in use, and the
    // file is read again on the next call (nothing is cached, so a passing failure never sticks).
    return cache && cache.file === file ? cache.values : {};
  }
  cache = { file, mtimeMs: stat.mtimeMs, size: stat.size, values };
  return values;
}

/** One provider setting, trimmed; '' when it is not set. Refuses any name that is not a provider key. */
export function providerSetting(name: string): string {
  if (!PROVIDER_KEY.test(name)) throw new Error(`${name} is not a GSTIN provider setting`);
  const fromFile = fileValues();
  const value = fromFile ? fromFile[name] : process.env[name];
  return (value ?? '').trim();
}
