/**
 * One HTTP call to a taxpayer-data provider. Never logs headers or bodies (they carry the
 * provider's secret or token and the taxpayer's data); the caller decides what the status means.
 */
import crypto from 'node:crypto';
import type { LookupOutcome } from '../taxpayer.js';

export type TokenResult = { ok: true; token: string } | { ok: false; outcome: LookupOutcome };
type IssuedToken = { ok: true; token: string; validUntil: number } | { ok: false; outcome: LookupOutcome };

/**
 * A provider's access token, reused until shortly before it expires and fetched once even when
 * several lookups need it at the same moment. ClearTax revokes the previous token whenever a new
 * one is issued, and caps issuing at 288 a day, so a token is never fetched per lookup.
 */
export class TokenCache {
  private cached: { token: string; validUntil: number; key: string } | null = null;
  private pending: Promise<TokenResult> | null = null;

  /** `settings` identifies the credentials (hashed, never stored): new settings, new token. */
  get(settings: string, issue: () => Promise<IssuedToken>, force = false): Promise<TokenResult> {
    const key = crypto.createHash('sha256').update(settings).digest('hex');
    if (!force && this.cached && this.cached.key === key && this.cached.validUntil > Date.now()) {
      return Promise.resolve({ ok: true, token: this.cached.token });
    }
    if (this.pending) return this.pending;
    this.pending = issue().then((r): TokenResult => {
      if (!r.ok) return r;
      this.cached = { token: r.token, validUntil: r.validUntil, key };
      return { ok: true, token: r.token };
    }).finally(() => { this.pending = null; });
    return this.pending;
  }

  clear(): void { this.cached = null; }
}

export interface ProviderResponse {
  status: number;
  /** The parsed JSON body, or null when the body was empty or not JSON. */
  json: unknown;
}

export async function providerRequest(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: unknown },
  signal: AbortSignal,
): Promise<ProviderResponse> {
  const res = await fetch(url, {
    method: init.method,
    headers: { accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal,
    redirect: 'error',
  });
  const text = await res.text();
  let json: unknown = null;
  if (text.trim()) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { status: res.status, json };
}

/** A short, safe message from a provider's error body (never the whole body). */
export function providerMessage(json: unknown): string {
  if (!json || typeof json !== 'object') return '';
  const o = json as Record<string, unknown>;
  const errors = Array.isArray(o.errors) ? (o.errors[0] as Record<string, unknown> | undefined) : undefined;
  const nested = (o.data && typeof o.data === 'object' ? (o.data as Record<string, unknown>).error : undefined) as Record<string, unknown> | undefined;
  const candidates = [
    errors?.error_message, nested?.message, o.message, (o.error as Record<string, unknown> | undefined)?.message, o.error,
  ];
  const found = candidates.find((v) => typeof v === 'string' && v.trim());
  return found ? String(found).trim().slice(0, 200) : '';
}
