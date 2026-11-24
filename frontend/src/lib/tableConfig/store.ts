/**
 * Table layouts of the signed-in user: server copy, local cache, debounced saves (WP-COLS).
 *
 * The server holds each user's layouts (GET /me/table-preferences once per user and page load;
 * PUT /me/table-preferences/:tableKey after a change, debounced; DELETE to reset). The browser
 * keeps a write-through copy per user in localStorage (`zx.tp.<userId>.<tableKey>`), so a table
 * paints in the user's layout before the server answers, and a change made offline (or one whose
 * save was cut off by a reload) is marked unsaved and sent again on the next page load.
 *
 * Storage may be blocked (private windows, kiosk policies): every access is in try/catch and the
 * store then works from memory. With no signed-in user (userId 0: tests, public pages) nothing is
 * read, written or sent.
 *
 * The store is a plain module object with subscribe/get, read through useSyncExternalStore, so it
 * needs no provider and a table renders the same in a static render.
 */
import { api, getAccessToken } from '../api';
import { sanitizePrefs, type TablePrefs } from './model';

export interface PrefsHttp {
  getAll(): Promise<Record<string, { prefs: unknown; updatedAt?: string }>>;
  put(tableKey: string, prefs: TablePrefs): Promise<void>;
  del(tableKey: string): Promise<void>;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PrefsStoreOptions {
  http: PrefsHttp;
  /** Returns the storage to use, or null when there is none (it may throw: treated as none). */
  storage: () => StorageLike | null;
  /** Wait after the last change before saving (ms). */
  debounceMs?: number;
}

export type LoadState = 'idle' | 'loading' | 'ready' | 'error';

/** The table key rule shared with the server (051 CHECK). */
export const TABLE_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export const localKey = (userId: number, tableKey: string) => `zx.tp.${userId}.${tableKey}`;
/** The pre-WP-COLS per-browser keys (DataTable before 2026-11). */
export const legacyKeys = (tableKey: string) => ({
  cols: `zx.cols.${tableKey}`, widths: `zx.widths.${tableKey}`, density: `zx.density.${tableKey}`,
});

interface LocalEntry { p: TablePrefs | null; d?: 1 }

export interface PrefsStore {
  subscribe(listener: () => void): () => void;
  /** The saved layout (null = default). Stable between changes, for useSyncExternalStore. */
  get(userId: number, tableKey: string): TablePrefs | null;
  loadState(userId: number): LoadState;
  /** Starts the one GET for this user, and re-sends this table's unsaved change if any. */
  ensure(userId: number, tableKey: string): void;
  set(userId: number, tableKey: string, prefs: TablePrefs): void;
  /** Back to the default layout (DELETE). */
  reset(userId: number, tableKey: string): void;
  /** Sends every waiting save now. */
  flush(): Promise<void>;
  /** A pre-WP-COLS layout this browser kept for the table, as raw strings (null when none). */
  readLegacy(tableKey: string): { cols: string | null; widths: string | null; density: string | null } | null;
  clearLegacy(tableKey: string): void;
}

export function createPrefsStore({ http, storage, debounceMs = 600 }: PrefsStoreOptions): PrefsStore {
  const listeners = new Set<() => void>();
  const snap = new Map<string, TablePrefs | null>();
  const provisional = new Set<string>();
  const pending = new Map<string, TablePrefs | null>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const load = new Map<number, LoadState>();
  const server = new Map<number, Map<string, TablePrefs>>();

  const id = (u: number, k: string) => `${u}|${k}`;
  const notify = () => { for (const l of [...listeners]) l(); };
  const store = (): StorageLike | null => { try { return storage(); } catch { return null; } };
  const read = (key: string): string | null => { try { return store()?.getItem(key) ?? null; } catch { return null; } };
  const write = (key: string, value: string) => { try { store()?.setItem(key, value); } catch { /* quota or blocked */ } };
  const remove = (key: string) => { try { store()?.removeItem(key); } catch { /* blocked */ } };

  const readLocal = (u: number, k: string): LocalEntry | null => {
    const raw = read(localKey(u, k));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { p?: unknown; d?: unknown };
      return { p: parsed.p === null ? null : sanitizePrefs(parsed.p), ...(parsed.d ? { d: 1 as const } : {}) };
    } catch { return null; }
  };
  const writeLocal = (u: number, k: string, entry: LocalEntry) => write(localKey(u, k), JSON.stringify(entry));

  async function send(u: number, k: string): Promise<void> {
    const key = id(u, k);
    if (!pending.has(key)) return;
    const value = pending.get(key)!;
    try {
      if (value === null) await http.del(k); else await http.put(k, value);
    } catch {
      return; // stays unsaved (memory and local copy); sent again on the next change or page load
    }
    if (pending.get(key) !== value) return; // changed again meanwhile: that change has its own save
    pending.delete(key);
    const known = server.get(u);
    if (value === null) { known?.delete(k); remove(localKey(u, k)); } else { known?.set(k, value); writeLocal(u, k, { p: value }); }
  }

  function schedule(u: number, k: string) {
    const key = id(u, k);
    const t = timers.get(key);
    if (t) clearTimeout(t);
    timers.set(key, setTimeout(() => { timers.delete(key); void send(u, k); }, debounceMs));
  }

  function compute(u: number, k: string): TablePrefs | null {
    const key = id(u, k);
    if (pending.has(key)) return pending.get(key)!;
    const local = readLocal(u, k);
    if (local?.d) {
      pending.set(key, local.p);
      return local.p;
    }
    if (load.get(u) === 'ready') {
      const value = server.get(u)?.get(k) ?? null;
      if (value) writeLocal(u, k, { p: value }); else if (local) remove(localKey(u, k));
      return value;
    }
    provisional.add(key);
    return local?.p ?? null;
  }

  async function loadUser(u: number) {
    load.set(u, 'loading');
    try {
      const all = await http.getAll();
      const map = new Map<string, TablePrefs>();
      for (const [k, v] of Object.entries(all ?? {})) {
        const p = sanitizePrefs(v?.prefs);
        if (p && TABLE_KEY_RE.test(k)) map.set(k, p);
      }
      server.set(u, map);
      load.set(u, 'ready');
    } catch {
      load.set(u, 'error');
    }
    // Painted from the local copy: now take the server's (unsaved local changes win).
    for (const key of [...provisional]) {
      if (key.startsWith(`${u}|`)) { provisional.delete(key); if (!pending.has(key)) snap.delete(key); }
    }
    notify();
  }

  const self: PrefsStore = {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get(u, k) {
      const key = id(u, k);
      if (snap.has(key)) return snap.get(key)!;
      if (u <= 0) return null;
      const value = compute(u, k);
      snap.set(key, value);
      return value;
    },
    loadState(u) {
      return u <= 0 ? 'ready' : (load.get(u) ?? 'idle');
    },
    ensure(u, k) {
      if (u <= 0) return;
      const state = load.get(u);
      if (!state || state === 'idle') void loadUser(u);
      const key = id(u, k);
      if (!snap.has(key)) self.get(u, k);
      if (pending.has(key) && !timers.has(key)) schedule(u, k);
    },
    set(u, k, prefs) {
      const key = id(u, k);
      snap.set(key, prefs);
      provisional.delete(key);
      if (u <= 0) { notify(); return; }
      pending.set(key, prefs);
      writeLocal(u, k, { p: prefs, d: 1 });
      notify();
      if (TABLE_KEY_RE.test(k)) schedule(u, k);
    },
    reset(u, k) {
      const key = id(u, k);
      snap.set(key, null);
      provisional.delete(key);
      if (u <= 0) { notify(); return; }
      pending.set(key, null);
      writeLocal(u, k, { p: null, d: 1 });
      notify();
      if (TABLE_KEY_RE.test(k)) schedule(u, k);
    },
    async flush() {
      const keys = [...timers.keys()];
      for (const key of keys) { clearTimeout(timers.get(key)!); timers.delete(key); }
      await Promise.all(keys.map((key) => {
        const bar = key.indexOf('|');
        return send(Number(key.slice(0, bar)), key.slice(bar + 1));
      }));
    },
    readLegacy(k) {
      const lk = legacyKeys(k);
      const cols = read(lk.cols);
      const widths = read(lk.widths);
      const density = read(lk.density);
      return cols || widths || density ? { cols, widths, density } : null;
    },
    clearLegacy(k) {
      const lk = legacyKeys(k);
      remove(lk.cols); remove(lk.widths); remove(lk.density);
    },
  };
  return self;
}

/**
 * The signed-in user's id, read from the access token's `sub` claim (the server's
 * auth/tokens.ts). Used only to keep each user's cached layouts apart on a shared PC: the
 * server scopes every read and write by the session itself. 0 when nobody is signed in.
 */
export function userIdFromToken(token: string | null | undefined): number {
  if (!token) return 0;
  const part = token.split('.')[1];
  if (!part) return 0;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '=');
    const json = typeof atob === 'function' ? atob(b64) : '';
    const sub = Number((JSON.parse(json) as { sub?: unknown }).sub);
    return Number.isInteger(sub) && sub > 0 ? sub : 0;
  } catch {
    return 0;
  }
}

export const currentUserId = (): number => userIdFromToken(getAccessToken());

/** The application's store. */
export const tablePrefsStore: PrefsStore = createPrefsStore({
  http: {
    getAll: () => api.get('/me/table-preferences'),
    put: async (k, prefs) => { await api.put(`/me/table-preferences/${encodeURIComponent(k)}`, prefs); },
    del: async (k) => { await api.del(`/me/table-preferences/${encodeURIComponent(k)}`); },
  },
  storage: () => (typeof localStorage === 'undefined' ? null : localStorage),
});

if (typeof window !== 'undefined') {
  // A reload or a closed tab: send what is waiting (whatever does not arrive is still marked
  // unsaved in the local copy and is sent on the next page load).
  window.addEventListener('pagehide', () => { void tablePrefsStore.flush(); });
}
