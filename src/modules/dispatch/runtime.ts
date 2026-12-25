import type { PrismaClient } from '../../generated/prisma/client.js';
import type { LocationStore } from '../riders/rider.location.js';
import type { DispatchConfig } from './config.js';
import { createDispatchProcessor } from './processor.js';
import { createDispatchQueue, createDispatchWorker } from './queue.js';
import { createOutbox, relayBatch, startRelay } from './relay.js';

export function startDispatch(
  prisma: PrismaClient,
  locations: LocationStore,
  url: URL,
  config: DispatchConfig,
  eventIds?: string[],
) {
  const queue = createDispatchQueue(url, config);
  const worker = createDispatchWorker(
    url,
    config,
    createDispatchProcessor(prisma, locations),
  );
  const outbox = createOutbox(prisma, config, eventIds);
  // Don't claim work while the producer is still establishing its initial connection.
  let ready = false;
  queue
    .waitUntilReady()
    .then(() => {
      ready = true;
    })
    .catch(() => console.error('Dispatch queue initialization failed'));
  const stopRelay = startRelay(
    () => (ready ? relayBatch(outbox, queue.publish) : Promise.resolve()),
    config.pollMs,
  );
  return async () => {
    const results = await Promise.allSettled([
      stopRelay().finally(() => queue.close()),
      worker.close(),
    ]);
    if (results.some((result) => result.status === 'rejected'))
      throw new Error('Dispatch shutdown failed');
  };
}
