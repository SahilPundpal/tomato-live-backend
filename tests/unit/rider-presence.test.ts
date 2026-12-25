import { expect, it, vi } from 'vitest';
import { isFreshHeartbeat } from '../../src/modules/riders/rider.presence.js';
import { startLocationCleanup } from '../../src/modules/riders/rider.cleanup.js';

const now = 1_800_000_000_123;
it.each([
  [0, true],
  [59999, true],
  [60000, false],
  [60001, false],
  [120000, false],
  [-1, false],
  [0.5, false],
  [NaN, false],
  [Infinity, false],
] as const)('heartbeat age %s ms gives fresh = %s', (age, expected) => {
  expect(isFreshHeartbeat(now, now - age)).toBe(expected);
});

it('does not overlap slow cleanup, drains on stop and never reschedules after shutdown', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const wait = new Promise<number>((resolve) => {
    finish = () => resolve(1);
  });
  const cleanup = vi.fn(() => wait);
  const stop = startLocationCleanup({ cleanupStaleLocations: cleanup });
  try {
    await vi.advanceTimersByTimeAsync(40000);
    expect(cleanup).toHaveBeenCalledTimes(1);
    let drained = false;
    const done = stop().then(() => {
      drained = true;
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(drained).toBe(false);
    finish();
    await done;
    await vi.advanceTimersByTimeAsync(20000);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    finish();
    await stop();
    vi.useRealTimers();
  }
});

it('retries the next cleanup tick after an outage without printing the error', async () => {
  vi.useFakeTimers();
  const cleanup = vi
    .fn(() => Promise.resolve(0))
    .mockRejectedValueOnce(new Error('sensitive error'));
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const stop = startLocationCleanup({ cleanupStaleLocations: cleanup });
  try {
    await vi.advanceTimersByTimeAsync(20000);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('Rider location cleanup failed');
  } finally {
    await stop();
    log.mockRestore();
    vi.useRealTimers();
  }
});
