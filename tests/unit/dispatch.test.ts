import { expect, it, vi } from 'vitest';
import { parseDispatchEnv } from '../../src/modules/dispatch/config.js';
import { startRelay } from '../../src/modules/dispatch/relay.js';

it('limits dispatch settings and keeps the Redis namespace safe', () => {
  expect(parseDispatchEnv({})).toMatchObject({
    concurrency: 4,
    batch: 10,
    pollMs: 1000,
    attempts: 4,
    radiusMetres: 5000,
  });
  for (const [key, value] of Object.entries({
    DISPATCH_PREFIX: '*:bad',
    DISPATCH_CONCURRENCY: '17',
    DISPATCH_BATCH: '0',
    DISPATCH_POLL_MS: '-1',
    DISPATCH_LEASE_MS: '0.5',
    DISPATCH_ATTEMPTS: '100',
    DISPATCH_BACKOFF_MS: 'NaN',
    DISPATCH_RADIUS_METRES: '100001',
  })) {
    expect(() => parseDispatchEnv({ [key]: value })).toThrow(key);
  }
});

it('serializes polls and drains a running batch before stopping', async () => {
  vi.useFakeTimers();
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  const gate = { promise, resolve };
  const poll = vi.fn(() => gate.promise);
  try {
    const stop = startRelay(poll, 1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).toHaveBeenCalledTimes(1);
    const drained = vi.fn();
    const closing = stop().then(drained);
    await vi.advanceTimersByTimeAsync(1000);
    expect(drained).not.toHaveBeenCalled();
    gate.resolve();
    await closing;
    await vi.advanceTimersByTimeAsync(5000);
    expect(poll).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    vi.useRealTimers();
  }
});
