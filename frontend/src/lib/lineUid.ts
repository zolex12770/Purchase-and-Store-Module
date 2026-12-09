/**
 * Unique ids for editable document lines (owner P0, 2026-12-01).
 *
 * The Indent, PO and Requisition forms built line ids from Date.now() plus a coarse slice of
 * performance.now(). Browsers coarsen that timer, so lines created in one synchronous loop (the
 * multi-item picker adds many lines at once) got the SAME id: typing a quantity into one line then
 * updated every line sharing that id, and React's duplicate keys made other edits vanish.
 *
 * A per-page counter can never repeat; the random salt keeps ids distinct across module reloads.
 * crypto.getRandomValues works on plain-http LAN addresses (crypto.randomUUID does not).
 */
let seq = 0;

const salt: string = (() => {
  try {
    const a = new Uint32Array(1);
    globalThis.crypto.getRandomValues(a);
    return a[0]!.toString(36);
  } catch {
    return Math.floor(Math.random() * 2 ** 31).toString(36);
  }
})();

/** A line id that no other line on this page has, or will have. */
export function newLineUid(prefix = 'L'): string {
  seq += 1;
  return `${prefix}${salt}-${seq}`;
}
