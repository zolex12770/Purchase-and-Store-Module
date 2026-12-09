/**
 * p2-sec: the optional bind address (HOST). Unset, the server listens on every interface as it
 * always has; an isolated bench can set 127.0.0.1. A value that is not an address or host name
 * stops the server at boot with a message naming HOST.
 *
 * No database: each case loads the configuration afresh under its own HOST.
 */
import { describe, it, expect, vi, afterEach, afterAll } from 'vitest';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'silent';
const original = process.env.HOST;

async function hostWith(value: string | undefined): Promise<string | undefined> {
  vi.resetModules();
  if (value === undefined) delete process.env.HOST;
  else process.env.HOST = value;
  const { env } = await import('../config/env.js');
  return env.HOST;
}

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  if (original === undefined) delete process.env.HOST;
  else process.env.HOST = original;
  vi.resetModules();
});

describe('HOST', () => {
  it('unset or blank listens on every interface (no address given to listen)', async () => {
    expect(await hostWith(undefined)).toBeUndefined();
    expect(await hostWith('')).toBeUndefined();
    expect(await hostWith('   ')).toBeUndefined();
  });

  it('an address or host name is used as given', async () => {
    expect(await hostWith('127.0.0.1')).toBe('127.0.0.1');
    expect(await hostWith(' 127.0.0.1 ')).toBe('127.0.0.1');
    expect(await hostWith('::1')).toBe('::1');
    expect(await hostWith('localhost')).toBe('localhost');
  });

  it('anything else stops the server at boot, naming HOST', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as typeof process.exit);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(hostWith('127.0.0.1; rm -rf /')).rejects.toThrow('exit 1');
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(error.mock.calls[0]?.[0])).toMatch(/HOST: HOST must be an address or host name/);
  });
});
