import type { LocationStore } from './rider.location.js';

// One timer per server. Skip ticks while a batch is pending, including during reconnects.
export function startLocationCleanup(
  store: Pick<LocationStore, 'cleanupStaleLocations'>,
) {
  let pending: Promise<void> | undefined;
  async function run() {
    try {
      await store.cleanupStaleLocations();
    } catch {
      console.warn('Rider location cleanup failed');
    } finally {
      pending = undefined;
    }
  }
  const timer = setInterval(() => {
    if (!pending) pending = run();
  }, 10_000);
  timer.unref();
  return async function stop() {
    clearInterval(timer);
    await pending;
  };
}
