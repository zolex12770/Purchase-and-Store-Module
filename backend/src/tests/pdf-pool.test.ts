/**
 * The shared Chromium pool behind every print and PDF (core/pdf.ts withPdfPage), against a fake
 * Playwright: no Chromium is started.
 *
 *  (a) a context opened before newPage fails is still closed;
 *  (b) a page crash is tried once more on the same browser, which is still connected: nothing is
 *      launched and no Chromium is left running outside the pool. A browser that really
 *      disconnected is closed before the one the retry uses is launched, and a render that loses the
 *      browser after another render replaced it uses the replacement (no second launch);
 *  (c) work that passes PDF_RENDER_TIMEOUT_MS is stopped: page and context closed, a clear 504;
 *  (d) 2 render at once and at most MAX_WAITING_RENDERS wait; one more is refused at once (503);
 *  and whatever happens the render's slot is given back.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const fake = vi.hoisted(() => {
  const state = {
    log: [] as string[],
    browsers: [] as FakeBrowser[],
    contexts: [] as FakeContext[],
    pages: [] as FakePage[],
    launchError: null as Error | null,
    newContextError: null as Error | null,
    newPageError: null as Error | null,
    /** Runs while a page closes: a 'disconnected' event that arrives behind the error. */
    onPageClose: null as (() => void) | null,
  };

  class FakePage {
    closed = false;
    private readonly whenClosed: Array<() => void> = [];
    constructor(readonly id: number, readonly context: FakeContext) {}
    /** Never settles by itself; fails once the page is closed, as a Playwright call on a closed page does. */
    hang(): Promise<never> {
      return new Promise<never>((_resolve, reject) => {
        this.whenClosed.push(() => reject(new Error('page.setContent: Target page, context or browser has been closed')));
      });
    }
    async close(): Promise<void> {
      state.log.push(`page.close:${this.id}`);
      state.onPageClose?.();
      this.closed = true;
      for (const f of this.whenClosed.splice(0)) f();
    }
  }

  class FakeContext {
    closed = false;
    constructor(readonly id: number, readonly browser: FakeBrowser) {}
    async newPage(): Promise<FakePage> {
      if (state.newPageError) throw state.newPageError;
      const p = new FakePage(state.pages.length + 1, this);
      state.pages.push(p);
      return p;
    }
    async close(): Promise<void> {
      state.log.push(`context.close:${this.id}`);
      this.closed = true;
    }
  }

  class FakeBrowser {
    connected = true;
    closeCalls = 0;
    private readonly listeners: Array<() => void> = [];
    constructor(readonly id: number) {}
    on(event: string, listener: () => void): this {
      if (event === 'disconnected') this.listeners.push(listener);
      return this;
    }
    isConnected(): boolean { return this.connected; }
    async newContext(): Promise<FakeContext> {
      if (state.newContextError) throw state.newContextError;
      const c = new FakeContext(state.contexts.length + 1, this);
      state.contexts.push(c);
      return c;
    }
    /** Chromium went away (crashed, killed): disconnected, and its listeners are told once. */
    disconnect(): void {
      if (!this.connected) return;
      this.connected = false;
      for (const l of this.listeners) l();
    }
    async close(): Promise<void> {
      this.closeCalls += 1;
      state.log.push(`close:${this.id}`);
      this.disconnect();
    }
  }

  async function launch(): Promise<FakeBrowser> {
    if (state.launchError) throw state.launchError;
    const b = new FakeBrowser(state.browsers.length + 1);
    state.browsers.push(b);
    state.log.push(`launch:${b.id}`);
    return b;
  }

  function reset(): void {
    state.log.length = 0;
    state.browsers.length = 0;
    state.contexts.length = 0;
    state.pages.length = 0;
    state.launchError = null;
    state.newContextError = null;
    state.newPageError = null;
    state.onPageClose = null;
  }

  return { state, launch, reset };
});

vi.mock('playwright', () => ({ chromium: { launch: fake.launch } }));

type Pool = typeof import('../core/pdf.js');

/** A fresh copy of the module: its browser, slots and queue start empty. */
async function load(): Promise<Pool> {
  vi.resetModules();
  return import('../core/pdf.js');
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** Lets every pending promise step run (the fake never uses timers). */
const flush = () => new Promise<void>((r) => setImmediate(r));

const browserLost = () => new Error('page.pdf: Target page, context or browser has been closed');

/** Both slots are free: two renders start at once, the third waits for one of them. */
async function expectBothSlotsFree(withPdfPage: Pool['withPdfPage']): Promise<void> {
  const gate = deferred();
  let entered = 0;
  const renders = [1, 2, 3].map(() => withPdfPage(async () => { entered += 1; await gate.promise; return entered; }));
  await flush();
  expect(entered).toBe(2);
  gate.resolve();
  await Promise.all(renders);
  expect(entered).toBe(3);
}

beforeEach(() => fake.reset());
afterEach(() => { vi.useRealTimers(); });

describe('core/pdf.ts withPdfPage: the shared Chromium pool', () => {
  it('(a) closes the context when newPage fails after the context was opened', async () => {
    const { withPdfPage } = await load();
    fake.state.newPageError = new Error('newPage refused');
    const fn = vi.fn(async () => 'never');
    await expect(withPdfPage(fn)).rejects.toThrow('newPage refused');
    expect(fn).not.toHaveBeenCalled();
    expect(fake.state.contexts).toHaveLength(1); // not a crash: not tried again
    expect(fake.state.contexts[0]!.closed).toBe(true);
    expect(fake.state.pages).toHaveLength(0);
  });

  it.each([
    'page.setContent: Target crashed',
    'page.pdf: Page crashed',
    'page.setContent: Execution context was destroyed, most likely because of a navigation',
  ])('(b) retries a page crash on the same connected browser, launching and closing nothing: %s', async (message) => {
    const { withPdfPage } = await load();
    let calls = 0;
    const out = await withPdfPage(async () => {
      calls += 1;
      if (calls === 1) throw new Error(message);
      return 'pdf';
    });
    expect(out).toBe('pdf');
    expect(calls).toBe(2);
    expect(fake.state.browsers).toHaveLength(1);
    expect(fake.state.browsers[0]!).toMatchObject({ closeCalls: 0, connected: true });
    // Both attempts ran on browser 1, and both closed their page and context.
    expect(fake.state.contexts.map((c) => [c.browser.id, c.closed])).toEqual([[1, true], [1, true]]);
    expect(fake.state.pages.map((p) => p.closed)).toEqual([true, true]);
    // The next render still uses browser 1.
    await withPdfPage(async () => 'next');
    expect(fake.state.browsers).toHaveLength(1);
  });

  it('(b) tries a crash once more only: a second crash fails the render, still on the one browser', async () => {
    const { withPdfPage } = await load();
    let calls = 0;
    await expect(withPdfPage(async () => { calls += 1; throw new Error('page.pdf: Target crashed'); })).rejects.toThrow('Target crashed');
    expect(calls).toBe(2);
    expect(fake.state.browsers).toHaveLength(1);
    expect(fake.state.browsers[0]!.closeCalls).toBe(0);
  });

  it.each([
    ['before the error', false],
    ['behind the error, while the page closes', true],
  ])('(b) closes a browser that disconnected (event %s) before launching the one the retry uses', async (_when, late) => {
    const { withPdfPage } = await load();
    let calls = 0;
    const out = await withPdfPage(async () => {
      calls += 1;
      if (calls === 1) {
        const b = fake.state.browsers[0]!;
        if (late) fake.state.onPageClose = () => { fake.state.onPageClose = null; b.disconnect(); };
        else b.disconnect();
        throw browserLost();
      }
      return 'pdf';
    });
    expect(out).toBe('pdf');
    expect(fake.state.browsers).toHaveLength(2);
    expect(fake.state.browsers[0]!.closeCalls).toBe(1);
    const { log } = fake.state;
    expect(log).toContain('close:1');
    expect(log.indexOf('close:1')).toBeLessThan(log.indexOf('launch:2'));
    // The retry ran on browser 2, which stays in the pool, open.
    expect(fake.state.contexts.map((c) => c.browser.id)).toEqual([1, 2]);
    await withPdfPage(async () => 'next');
    expect(fake.state.browsers).toHaveLength(2);
    expect(fake.state.browsers[1]!).toMatchObject({ closeCalls: 0, connected: true });
  });

  it('(b) a render that loses the browser after another render replaced it retries on the replacement', async () => {
    const { withPdfPage } = await load();
    const gateA = deferred();
    const gateB = deferred();
    let aCalls = 0;
    let bCalls = 0;
    const a = withPdfPage(async () => { aCalls += 1; if (aCalls === 1) { await gateA.promise; throw browserLost(); } return 'a'; });
    const b = withPdfPage(async () => { bCalls += 1; if (bCalls === 1) { await gateB.promise; throw browserLost(); } return 'b'; });
    await flush();
    fake.state.browsers[0]!.disconnect();
    gateA.resolve();
    expect(await a).toBe('a');
    expect(fake.state.browsers).toHaveLength(2);
    gateB.resolve();
    expect(await b).toBe('b');
    // One replacement for both: browser 2 was not pushed out of the pool (and left running) by B's failure.
    expect(fake.state.browsers).toHaveLength(2);
    expect(fake.state.browsers[1]!).toMatchObject({ closeCalls: 0, connected: true });
    expect(fake.state.contexts.map((c) => c.browser.id)).toEqual([1, 1, 2, 2]);
  });

  it('(c) stops work that passes PDF_RENDER_TIMEOUT_MS: page and context closed, a clear 504, not tried again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { withPdfPage, PDF_RENDER_TIMEOUT_MS } = await load();
    expect(PDF_RENDER_TIMEOUT_MS).toBe(60_000);
    let calls = 0;
    const outcome = withPdfPage(async (page) => {
      calls += 1;
      return (page as unknown as { hang(): Promise<never> }).hang();
    }).then(() => 'resolved', (e: unknown) => e);
    await flush();
    await vi.advanceTimersByTimeAsync(PDF_RENDER_TIMEOUT_MS - 1);
    expect(fake.state.pages[0]!.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const err = await outcome;
    expect(err).toMatchObject({ name: 'AppError', status: 504, code: 'SERVICE_TIMEOUT' });
    expect((err as Error).message).toMatch(/^The PDF took longer than 60 seconds to render and was stopped\. Try again/);
    expect(calls).toBe(1);
    expect(fake.state.pages[0]!.closed).toBe(true);
    expect(fake.state.contexts[0]!.closed).toBe(true);
    expect(fake.state.browsers).toHaveLength(1);
    await expectBothSlotsFree(withPdfPage);
    // Renders that finish in time leave no timer behind.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('(d) renders 2 at once with 20 waiting; one more is refused at once with a clear 503, and the queue drains', async () => {
    const { withPdfPage, MAX_WAITING_RENDERS } = await load();
    expect(MAX_WAITING_RENDERS).toBe(20);
    const gate = deferred();
    let running = 0;
    let most = 0;
    const fn = async () => {
      running += 1;
      most = Math.max(most, running);
      await gate.promise;
      running -= 1;
      return 'pdf';
    };
    const accepted = Array.from({ length: 2 + MAX_WAITING_RENDERS }, () => withPdfPage(fn));
    await flush();
    expect(running).toBe(2);

    let refusal: unknown = 'pending';
    withPdfPage(fn).then(() => { refusal = 'accepted'; }, (e: unknown) => { refusal = e; });
    await flush(); // refused while the 22 are still held: it did not queue
    expect(refusal).toMatchObject({ name: 'AppError', status: 503, code: 'SERVICE_BUSY' });
    expect((refusal as Error).message).toBe(
      'The print service is busy: 20 documents are already waiting to be printed. Try again in a minute.');

    gate.resolve();
    expect(await Promise.all(accepted)).toEqual(Array(2 + MAX_WAITING_RENDERS).fill('pdf'));
    expect(most).toBe(2);
    expect(fake.state.contexts).toHaveLength(2 + MAX_WAITING_RENDERS);
    expect(fake.state.contexts.every((c) => c.closed)).toBe(true);
    // Room again once the queue has drained.
    await expect(withPdfPage(async () => 'next')).resolves.toBe('next');
    await expectBothSlotsFree(withPdfPage);
  });

  it('gives the slot back after every kind of failure', async () => {
    const { withPdfPage } = await load();
    fake.state.launchError = new Error('browserType.launch: spawn ENOENT');
    await expect(withPdfPage(async () => 'x')).rejects.toThrow('spawn ENOENT');
    fake.state.launchError = null;
    fake.state.newContextError = new Error('newContext refused');
    await expect(withPdfPage(async () => 'x')).rejects.toThrow('newContext refused');
    fake.state.newContextError = null;
    fake.state.newPageError = new Error('newPage refused');
    await expect(withPdfPage(async () => 'x')).rejects.toThrow('newPage refused');
    fake.state.newPageError = null;
    await expect(withPdfPage(async () => { throw new Error('bad template'); })).rejects.toThrow('bad template');
    await expect(withPdfPage(async () => { throw new Error('page.pdf: Target crashed'); })).rejects.toThrow('Target crashed');
    // Two failing at once.
    await Promise.all([
      expect(withPdfPage(async () => { throw new Error('bad template'); })).rejects.toThrow('bad template'),
      expect(withPdfPage(async () => { throw new Error('bad template'); })).rejects.toThrow('bad template'),
    ]);
    await expectBothSlotsFree(withPdfPage);
    expect(fake.state.contexts.every((c) => c.closed)).toBe(true);
    expect(fake.state.pages.every((p) => p.closed)).toBe(true);
  });
});
