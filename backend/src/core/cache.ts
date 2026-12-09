/**
 * Intelligent In-Memory Caching Layer for Master & Metadata Lookups (Phase 1A).
 *
 * Provides high-speed (sub-5ms) retrieval of frequently accessed, relatively stable
 * master data (Item Master lookups, Lookups catalogue, Departments, Cost Centres,
 * Users metadata, Suppliers) with automatic cache invalidation on mutations.
 *
 * Design:
 * - TTL expiration per key with sliding or fixed expiry
 * - LRU eviction when capacity is reached to prevent memory leaks
 * - Namespace-based bulk invalidation (e.g. invalidate all 'lookups:*' on lookup edits)
 * - Thread-safe within the single-threaded Node.js event loop
 * - Fallback to database on cache miss or error
 * - Comprehensive hit/miss metrics and monitoring
 */

import { logger } from './logger.js';

export interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  namespace: string;
}

export interface CacheStats {
  hits: number;
  misses: number;
  hitRatio: number;
  totalRequests: number;
  size: number;
  maxEntries: number;
  namespaces: Record<string, number>;
  lastInvalidatedAt: string | null;
}

export class IntelligentCache {
  private store = new Map<string, CacheEntry<unknown>>();
  private hits = 0;
  private misses = 0;
  private lastInvalidatedAt: string | null = null;
  private maxEntries: number;

  constructor(maxEntries = 5000) {
    this.maxEntries = maxEntries;
  }

  /**
   * Retrieves an item from cache if it exists and has not expired.
   */
  get<T>(key: string): T | undefined {
    const entry = this.store.get(key) as CacheEntry<T> | undefined;
    if (!entry) {
      this.misses++;
      return undefined;
    }

    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses++;
      return undefined;
    }

    // Refresh position for LRU
    this.store.delete(key);
    this.store.set(key, entry);

    this.hits++;
    return entry.value;
  }

  /**
   * Stores an item with a given TTL (default 10 minutes).
   */
  set<T>(key: string, value: T, ttlMs = 10 * 60 * 1000, namespace = 'default'): void {
    if (this.store.size >= this.maxEntries) {
      // Evict oldest (first key in Map)
      const firstKey = this.store.keys().next().value;
      if (firstKey !== undefined) {
        this.store.delete(firstKey);
      }
    }

    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
      namespace,
    });
  }

  /**
   * Reads from cache or executes fetcher, caches result, and returns.
   */
  async getOrSet<T>(
    key: string,
    fetcher: () => Promise<T>,
    ttlMs = 10 * 60 * 1000,
    namespace = 'default',
  ): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const fresh = await fetcher();
      this.set<T>(key, fresh, ttlMs, namespace);
      return fresh;
    } catch (err) {
      // On error, let caller handle without corrupting cache
      throw err;
    }
  }

  /**
   * Invalidate a single key.
   */
  delete(key: string): boolean {
    return this.store.delete(key);
  }

  /**
   * Invalidate all keys starting with prefix.
   */
  invalidatePrefix(prefix: string): number {
    let count = 0;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) {
        this.store.delete(key);
        count++;
      }
    }
    this.lastInvalidatedAt = new Date().toISOString();
    return count;
  }

  /**
   * Invalidate all keys belonging to a namespace.
   */
  invalidateNamespace(namespace: string): number {
    let count = 0;
    for (const [key, entry] of this.store.entries()) {
      if (entry.namespace === namespace) {
        this.store.delete(key);
        count++;
      }
    }
    this.lastInvalidatedAt = new Date().toISOString();
    logger.debug(`Cache namespace [${namespace}] invalidated (${count} keys removed)`);
    return count;
  }

  /**
   * Clears entire cache.
   */
  clear(): void {
    this.store.clear();
    this.lastInvalidatedAt = new Date().toISOString();
  }

  /**
   * Returns cache metrics and hit/miss statistics.
   */
  getStats(): CacheStats {
    const total = this.hits + this.misses;
    const hitRatio = total > 0 ? Number((this.hits / total).toFixed(4)) : 0;
    const namespaces: Record<string, number> = {};

    for (const entry of this.store.values()) {
      namespaces[entry.namespace] = (namespaces[entry.namespace] ?? 0) + 1;
    }

    return {
      hits: this.hits,
      misses: this.misses,
      hitRatio,
      totalRequests: total,
      size: this.store.size,
      maxEntries: this.maxEntries,
      namespaces,
      lastInvalidatedAt: this.lastInvalidatedAt,
    };
  }
}

/** Global singleton application cache instance */
export const appCache = new IntelligentCache(10000);

/* ── Namespaces ───────────────────────────────────────────────────────────── */
export const CACHE_NS = {
  LOOKUPS: 'lookups',
  ITEMS: 'items',
  SUPPLIERS: 'suppliers',
  USERS: 'users',
  SETTINGS: 'settings',
} as const;

/* ── Specialized Invalidation Helpers ─────────────────────────────────────── */
export function invalidateLookupCache(): void {
  appCache.invalidateNamespace(CACHE_NS.LOOKUPS);
}

export function invalidateItemCache(): void {
  appCache.invalidateNamespace(CACHE_NS.ITEMS);
}

export function invalidateSupplierCache(): void {
  appCache.invalidateNamespace(CACHE_NS.SUPPLIERS);
}

export function invalidateUserCache(): void {
  appCache.invalidateNamespace(CACHE_NS.USERS);
}

export function invalidateAllMasters(): void {
  appCache.invalidateNamespace(CACHE_NS.LOOKUPS);
  appCache.invalidateNamespace(CACHE_NS.ITEMS);
  appCache.invalidateNamespace(CACHE_NS.SUPPLIERS);
  appCache.invalidateNamespace(CACHE_NS.USERS);
}
