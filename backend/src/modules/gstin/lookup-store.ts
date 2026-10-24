/**
 * Answers fetched from a provider, kept on the server for 30 minutes so that "Save Record" can
 * record where its details came from: the provider, the fetch time, its request id and the record
 * it returned are taken from here, never from the browser. A save that names an answer which
 * expired, belongs to another GSTIN or came from a test environment is refused.
 *
 * One process (the backend), so memory is enough; a restart only means "search again".
 */
import crypto from 'node:crypto';
import type { DetailKey, TaxpayerDetails } from './taxpayer.js';

export interface StoredLookup {
  id: string;
  gstin: string;
  providerCode: string;
  providerName: string;
  fetchedAt: string;
  reference: string | null;
  details: Partial<TaxpayerDetails>;
  provided: DetailKey[];
  raw: unknown;
  testData: boolean;
  expiresAt: number;
}

const TTL_MS = 30 * 60_000;
const CAP = 1000;
const store = new Map<string, StoredLookup>();

export function rememberLookup(entry: Omit<StoredLookup, 'id' | 'expiresAt'>): StoredLookup {
  const now = Date.now();
  for (const [k, v] of store) if (v.expiresAt <= now) store.delete(k);
  while (store.size >= CAP) store.delete(store.keys().next().value!);
  const saved: StoredLookup = { ...entry, id: crypto.randomUUID(), expiresAt: now + TTL_MS };
  store.set(saved.id, saved);
  return saved;
}

export function recallLookup(id: string): StoredLookup | null {
  const hit = store.get(id);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) { store.delete(id); return null; }
  return hit;
}
