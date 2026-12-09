/**
 * Shared headless Chromium PDF renderer (P4 printing reliability).
 *
 * Reuses a single Chromium browser per process with serialized launch, a
 * bounded concurrency queue (at most 2 pages at once, at most 20 renders
 * waiting; one more is refused at once with 503), isolated non-JS contexts,
 * a time limit on every render, and automatic one-shot recovery if the page
 * crashes or the browser disconnects mid-render.
 *
 * A browser is dropped (closed, then launched again) only when it is really
 * disconnected. A page that crashed ('Target crashed', 'Execution context was
 * destroyed') leaves its browser connected: the retry runs on that browser, so
 * no Chromium process is left running outside the pool.
 */
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { ServiceBusyError, ServiceTimeoutError } from './errors.js';

const LAUNCH_ARGS = [
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-dev-shm-usage',
  '--font-render-hinting=medium',
];
const MAX_CONCURRENT_PAGES = 2;
/** Renders that may wait for a page; one more is refused at once instead of queueing without end. */
export const MAX_WAITING_RENDERS = 20;
/** The longest the caller's work on its page may take; then the page is closed and the render fails. */
export const PDF_RENDER_TIMEOUT_MS = 60_000;

let browserPromise: Promise<Browser> | null = null;
/** The launch each browser came from: a stale browser never clears a newer launch from the pool. */
const launchOf = new WeakMap<Browser, Promise<Browser>>();
let activePages = 0;
const waiters: Array<() => void> = [];

async function acquireSlot(): Promise<void> {
  if (activePages < MAX_CONCURRENT_PAGES) {
    activePages += 1;
    return;
  }
  if (waiters.length >= MAX_WAITING_RENDERS) {
    throw ServiceBusyError(
      `The print service is busy: ${MAX_WAITING_RENDERS} documents are already waiting to be printed. Try again in a minute.`,
    );
  }
  // releaseSlot hands the finishing render's slot straight to the first waiter: activePages already counts it.
  await new Promise<void>((resolve) => waiters.push(resolve));
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) next();
  else activePages = Math.max(0, activePages - 1);
}

function launchBrowser(): Promise<Browser> {
  const launch: Promise<Browser> = chromium.launch({ headless: true, args: LAUNCH_ARGS }).then((b) => {
    launchOf.set(b, launch);
    b.on('disconnected', () => forgetBrowser(b));
    return b;
  }).catch((err) => {
    if (browserPromise === launch) browserPromise = null;
    throw err;
  });
  return launch;
}

/** Stops handing out `b`, if it is still the pooled browser. */
function forgetBrowser(b: Browser): void {
  if (browserPromise !== null && browserPromise === launchOf.get(b)) browserPromise = null;
}

/** A browser that is really gone: out of the pool, and closed before anything is launched in its place. */
async function dropBrowser(old: Browser): Promise<void> {
  forgetBrowser(old);
  await old.close().catch(() => {});
}

async function getBrowser(): Promise<Browser> {
  if (!browserPromise) browserPromise = launchBrowser();
  const browser = await browserPromise;
  if (!browser.isConnected()) {
    await dropBrowser(browser);
    return getBrowser();
  }
  return browser;
}

/**
 * A failure worth one more try: the browser went away, or only the page did ('Target crashed',
 * 'Page crashed', 'Execution context was destroyed'). Which of the two is told by browser.isConnected().
 */
function isCrashOrDisconnectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Target page, context or browser has been closed|Browser has been closed|Execution context was destroyed|EPIPE|crash/i.test(msg);
}

/** `work`, or a 504 once PDF_RENDER_TIMEOUT_MS has passed (the caller then closes the page it runs on). */
function withRenderTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(ServiceTimeoutError(
      `The PDF took longer than ${PDF_RENDER_TIMEOUT_MS / 1000} seconds to render and was stopped. `
        + 'Try again; if it happens again, print fewer records at a time.',
    )), PDF_RENDER_TIMEOUT_MS);
  });
  // Once the limit has won, `work` fails when its page is closed: the race has already handled that rejection.
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Runs `fn` with an isolated non-JS Playwright page and returns its result. */
export async function withPdfPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
  await acquireSlot();
  try {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const browser = await getBrowser();
      let context: BrowserContext | null = null;
      let page: Page | null = null;
      try {
        // Inside the try: a context opened before newPage fails is still closed below.
        context = await browser.newContext({ javaScriptEnabled: false });
        page = await context.newPage();
        return await withRenderTimeout(fn(page));
      } catch (err) {
        if (attempt > 1 || !isCrashOrDisconnectError(err)) throw err;
      } finally {
        await page?.close().catch(() => undefined);
        await context?.close().catch(() => undefined);
      }
      // A crash or disconnect on the first attempt: one more try. Asked after the cleanup above, so a
      // 'disconnected' event that arrived behind the error has been seen. A browser still connected
      // (only the page crashed) is used again; one that is gone is closed first, then launched anew.
      if (!browser.isConnected()) await dropBrowser(browser);
    }
    throw new Error('PDF rendering failed after retry.');
  } finally {
    releaseSlot();
  }
}

/** Graceful shutdown helper (optional). */
export async function closePdfBrowser(): Promise<void> {
  const pending = browserPromise;
  browserPromise = null;
  if (pending) {
    const b = await pending.catch(() => null);
    await b?.close().catch(() => undefined);
  }
}
