import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { createRedis } from '../../src/config/redis.js';
import { createLocationStore } from '../../src/modules/riders/rider.location.js';
import { parseDispatchEnv } from '../../src/modules/dispatch/config.js';
import { startDispatch } from '../../src/modules/dispatch/runtime.js';
import { createOutbox, relayBatch } from '../../src/modules/dispatch/relay.js';
import { createDispatchProcessor } from '../../src/modules/dispatch/processor.js';
import {
  createDispatchQueue,
  createDispatchWorker,
  jobId,
  recoverDispatch,
} from '../../src/modules/dispatch/queue.js';
import { statusFixtures } from './status.fixtures.js';

const { scenario, prisma, change } = statusFixtures();
const url = parseEnv({ ...process.env, NODE_ENV: 'test' }).REDIS_URL;
const redis = createRedis(url);
const locations = createLocationStore(
  redis.client,
  'tomato:test:' + randomUUID(),
);
const processJob = createDispatchProcessor(prisma, locations);
function settings() {
  return parseDispatchEnv({
    DISPATCH_PREFIX: 'tomato-test-' + randomUUID(),
    DISPATCH_CONCURRENCY: '1',
    DISPATCH_ATTEMPTS: '2',
    DISPATCH_BACKOFF_MS: '100',
  });
}
let config: ReturnType<typeof settings>;
let queue: ReturnType<typeof createDispatchQueue>;
const workers: ReturnType<typeof createDispatchWorker>[] = [];
function worker(run = processJob) {
  const w = createDispatchWorker(url, config, run, queue);
  workers.push(w);
  return w;
}
beforeAll(async () => {
  await redis.connect();
});
beforeEach(async () => {
  config = settings();
  queue = createDispatchQueue(url, config);
  await queue.waitUntilReady();
});
afterEach(async () => {
  try {
    await Promise.all(workers.splice(0).map((w) => w.close()));
    await queue.obliterate({ force: true });
    await redis.client.del(locations.keys.geo, locations.keys.lastSeen);
  } finally {
    await queue.close();
    vi.restoreAllMocks();
  }
});
afterAll(() => redis.close());
async function ready() {
  const s = await scenario();
  await s.advance('READY');
  const row = await prisma.dispatchOutbox.findFirstOrThrow({
    where: { orderId: s.id },
  });
  const data = { eventId: row.id, orderId: s.id };
  const outbox = createOutbox(prisma, config, [s.id]);
  const read = () =>
    prisma.dispatchOutbox.findUniqueOrThrow({ where: { id: row.id } });
  const update = (data: { availableAt?: Date; leaseExpiresAt?: Date }) =>
    prisma.dispatchOutbox.update({ where: { id: row.id }, data });
  const job = () => queue.getJob(jobId(row.id));
  return { s, data, outbox, read, update, job };
}
const wait = { timeout: 6000, interval: 30 };
it('drains the runtime during initial Redis connection without waiting for readiness', async () => {
  // Accept TCP connections but never answer the Redis handshake.
  const sockets = new Set<Socket>();
  const offline = createServer((socket) => {
    sockets.add(socket);
    socket.resume();
    socket.on('close', () => sockets.delete(socket));
  }).listen(0, '127.0.0.1');
  await once(offline, 'listening');
  const address = offline.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing loopback port');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const stop = startDispatch(
    prisma,
    locations,
    new URL('redis://127.0.0.1:' + address.port),
    config,
    [],
  );
  try {
    await vi.waitFor(() => expect(sockets.size).toBe(3));
    await stop();
    await vi.waitFor(() => expect(sockets.size).toBe(0));
  } finally {
    offline.close();
    for (const socket of sockets) socket.destroy();
  }
});
it('keeps READY durable without a relay, then publishes only event and order IDs', async () => {
  const { outbox, read, job, data } = await ready();
  expect(await read()).toMatchObject({
    status: 'PENDING',
    attempts: 0,
    processedAt: null,
  });
  expect(await job()).toBeUndefined();
  await relayBatch(outbox, async (payload) => {
    const locked = await prisma.$queryRaw<
      { status: string }[]
    >`SELECT status FROM dispatch_outbox WHERE id=${data.eventId}::uuid FOR UPDATE NOWAIT`;
    expect(locked).toEqual([{ status: 'PROCESSING' }]);
    await queue.publish(payload);
  });
  expect((await job())?.data).toEqual(data);
  const confirmed = await read();
  expect(confirmed.processedAt).toBeInstanceOf(Date);
  expect(confirmed).toMatchObject({
    status: 'PROCESSED',
    attempts: 1,
    leaseExpiresAt: null,
  });
  expect(await outbox.claim()).toHaveLength(0);
});
it('does not relay a rolled back READY write even after the event was inserted', async () => {
  const s = await scenario();
  await s.advance('ACCEPTED');
  const transaction = prisma.$transaction.bind(prisma);
  let eventId = '';
  const fault = vi.spyOn(prisma, '$transaction').mockImplementationOnce((run) =>
    transaction(async (tx) => {
      await run(tx);
      eventId = (
        await tx.dispatchOutbox.findFirstOrThrow({ where: { orderId: s.id } })
      ).id;
      throw new Error('rollback');
    }),
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await change(s.id, s.restaurant.token, 'READY').expect(500);
  fault.mockRestore();
  expect(eventId).toBeTruthy();
  expect(await s.read()).toMatchObject({
    status: 'ACCEPTED',
    outboxEvents: [],
  });
  await relayBatch(createOutbox(prisma, config, [s.id]), queue.publish);
  expect(await queue.count()).toBe(0);
});
it('skips a locked row, limits the batch and fences old owners after reclaim', async () => {
  const a = await ready(),
    b = await ready();
  const ids = [a.data.eventId, b.data.eventId];
  const first = createOutbox(prisma, { ...config, batch: 1 }, [a.s.id, b.s.id]);
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM dispatch_outbox WHERE id=${ids[0]}::uuid FOR UPDATE`;
    expect(await first.claim()).toMatchObject([{ id: ids[1] }]);
  });
  const claims = (await Promise.all([first.claim(), a.outbox.claim()])).flat();
  expect(claims).toHaveLength(1);
  const old = claims[0]!;
  await a.update({ leaseExpiresAt: new Date(0) });
  const [current] = await first.claim();
  expect(current).toMatchObject({ id: ids[0], attempts: 2 });
  expect(await first.ack(old)).toBe(false);
  expect(await first.retry(old)).toBe(false);
  expect(await first.ack(current!)).toBe(true);
});
it('retains work during Redis disconnection and recovers after reconnect', async () => {
  const { outbox, read, job, update } = await ready();
  const { connection } = queue.getBackend();
  await connection.disconnect();
  try {
    await relayBatch(outbox, queue.publish);
  } finally {
    await connection.reconnect();
  }
  expect(await read()).toMatchObject({
    status: 'PENDING',
    attempts: 1,
    processedAt: null,
    leaseExpiresAt: null,
    lastError: 'Queue publication failed',
  });
  expect(await job()).toBeUndefined();
  expect(await outbox.claim()).toHaveLength(0);
  await update({ availableAt: new Date(0) });
  await relayBatch(outbox, queue.publish);
  expect(await job()).toBeDefined();
  expect(await read()).toMatchObject({
    status: 'PROCESSED',
    attempts: 2,
    lastError: null,
  });
});
it('replays a confirmed publish after failed acknowledgement without creating a second job', async () => {
  const { outbox, read, job, update } = await ready();
  vi.spyOn(outbox, 'ack').mockRejectedValueOnce(new Error('fault'));
  await expect(relayBatch(outbox, queue.publish)).rejects.toThrow();
  expect(await job()).toBeDefined();
  expect(await read()).toMatchObject({
    status: 'PROCESSING',
    processedAt: null,
  });
  await update({ leaseExpiresAt: new Date(0) });
  await relayBatch(outbox, queue.publish);
  expect(await read()).toMatchObject({ status: 'PROCESSED', attempts: 2 });
  expect(await queue.count()).toBe(1);
});
it('closes the producer and both worker connections without closing the location store', async () => {
  const producer = createDispatchQueue(url, config);
  const consumer = worker();
  try {
    await Promise.all([producer.waitUntilReady(), consumer.waitUntilReady()]);
    const { connection, blockingConnection } = consumer.getBackend();
    const clients = await Promise.all([
      producer.getBackend().connection.client,
      connection.client,
      blockingConnection!.client,
    ]);
    expect(new Set(clients).size).toBe(3);
    await Promise.all([producer.close(), consumer.close()]);
    await vi.waitFor(() =>
      expect(clients.map((client) => client.status)).toEqual([
        'end',
        'end',
        'end',
      ]),
    );
    await redis.check();
  } finally {
    await producer.close();
  }
});
it.each(['CANCELLED', 'DELIVERED', 'PLACED', 'ACCEPTED'] as const)(
  'skips stale deliveries for %s',
  async (status) => {
    const { s, data } = await ready();
    await prisma.order.update({ where: s.where, data: { status } });
    expect(await processJob(data)).toEqual({ kind: 'skip' });
  },
);
it('checks event identity, payment, pending offers and assignments on every delivery', async () => {
  const { s, data } = await ready();
  const skip = { kind: 'skip' };
  expect(await processJob({ ...data, orderId: randomUUID() })).toEqual(skip);
  await prisma.order.update({
    where: s.where,
    data: { paymentStatus: 'PENDING', paidAt: null },
  });
  expect(await processJob(data)).toEqual(skip);
  await s.pay();
  const offer = await prisma.riderOffer.create({
    data: {
      orderId: s.id,
      riderId: s.riderId,
      expiresAt: new Date(Date.now() + 30000),
    },
  });
  expect(await processJob(data)).toEqual(skip);
  await prisma.riderOffer.delete({ where: { id: offer.id } });
  await s.assign();
  expect(await processJob(data)).toEqual(skip);
});
it('uses live eligibility near the restaurant and schedules expiry for a real reservation', async () => {
  const { s, data, job, outbox } = await ready();
  expect(await processJob(data)).toEqual({ kind: 'defer' });
  await locations.updateRiderLocation(s.riderId, { lat: 19, lng: 73 });
  worker();
  await relayBatch(outbox, queue.publish);
  await vi.waitFor(
    async () => expect(await (await job())?.getState()).toBe('completed'),
    wait,
  );
  expect(await s.read()).toMatchObject({ status: 'READY', assignment: null });
  const offers = await prisma.riderOffer.findMany({ where: { orderId: s.id } });
  expect(offers).toMatchObject([{ riderId: s.riderId, status: 'PENDING' }]);
  expect(
    await (await queue.getJob('expire-' + offers[0]!.id))?.getState(),
  ).toBe('delayed');
  expect((await job())?.attemptsMade).toBe(1);
}, 10000);
it('rejects malformed payloads without retrying', async () => {
  worker();
  const invalid = await queue.add('dispatch', {
    orderId: 'bad',
    eventId: 'bad',
  });
  await vi.waitFor(
    async () => expect(await invalid.getState()).toBe('failed'),
    wait,
  );
  expect((await queue.getJob(invalid.id!))?.attemptsMade).toBe(1);
}, 10000);
it('bounds retries, sanitizes errors and recovers exhausted and missing jobs', async () => {
  const { data, job, outbox } = await ready();
  const run = vi
    .fn(processJob)
    .mockRejectedValueOnce(new Error('private'))
    .mockRejectedValueOnce(new Error('private'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  worker(run);
  await relayBatch(outbox, queue.publish);
  await vi.waitFor(
    async () => expect(await (await job())?.getState()).toBe('failed'),
    wait,
  );
  expect(run).toHaveBeenCalledTimes(2);
  expect((await job())?.failedReason).toBe('Dispatch processing failed');
  expect(JSON.stringify((await job())?.stacktrace)).not.toContain('private');
  expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  expect(await recoverDispatch(prisma, queue, data.eventId)).toBe('retried');
  await vi.waitFor(
    async () => expect(await (await job())?.getState()).toBe('delayed'),
    wait,
  );
  expect(await recoverDispatch(prisma, queue, data.eventId)).toBe(
    'already queued',
  );
  await (await job())!.remove();
  expect(await recoverDispatch(prisma, queue, data.eventId)).toBe(
    'republished',
  );
  await vi.waitFor(
    async () => expect(await (await job())?.getState()).toBe('delayed'),
    wait,
  );
  expect(run).toHaveBeenCalledTimes(4);
}, 15000);
it('shares work across independent workers and drains both active jobs on close', async () => {
  const first = await ready(),
    second = await ready();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = new Set<string>();
  const start = (name: string) =>
    worker(async () => {
      seen.add(name);
      await gate;
      return { kind: 'skip' };
    });
  const a = start('a'),
    b = start('b');
  try {
    await Promise.all([a.waitUntilReady(), b.waitUntilReady()]);
    await Promise.all([queue.publish(first.data), queue.publish(second.data)]);
    await vi.waitFor(() => expect(seen.size).toBe(2), wait);
    const closing = Promise.all([a.close(), b.close()]);
    release();
    await closing;
    expect(await queue.getCompletedCount()).toBe(2);
  } finally {
    release();
  }
}, 15000);
