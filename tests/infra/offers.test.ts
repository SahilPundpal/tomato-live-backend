import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { parseEnv } from '../../src/config/env.js';
import { createRedis } from '../../src/config/redis.js';
import { createLocationStore } from '../../src/modules/riders/rider.location.js';
import { parseDispatchEnv } from '../../src/modules/dispatch/config.js';
import { createDispatchProcessor } from '../../src/modules/dispatch/processor.js';
import {
  createDispatchQueue,
  createDispatchWorker,
  jobId,
} from '../../src/modules/dispatch/queue.js';
import { startDispatch } from '../../src/modules/dispatch/runtime.js';
import { createReconciler } from '../../src/modules/dispatch/reconcile.js';
import {
  createOutbox,
  relayBatch,
  startRelay,
} from '../../src/modules/dispatch/relay.js';
import { expireOffer } from '../../src/modules/dispatch/offers.js';
import { statusFixtures } from './status.fixtures.js';

const { app, prisma, scenario, actor, change } = statusFixtures();
const url = parseEnv({ ...process.env, NODE_ENV: 'test' }).REDIS_URL;
const redis = createRedis(url);
const locations = createLocationStore(
  redis.client,
  'tomato:test:' + randomUUID(),
);
const run = createDispatchProcessor(prisma, locations);
const ping = (id: string, lat = 19) =>
  locations.updateRiderLocation(id, { lat, lng: 73 });
const offers = (orderId: string) =>
  prisma.riderOffer.findMany({
    where: { orderId },
    orderBy: { offeredAt: 'asc' },
  });
const settings = () =>
  parseDispatchEnv({
    DISPATCH_PREFIX: 'offers-' + randomUUID(),
    DISPATCH_POLL_MS: '100',
    DISPATCH_CONCURRENCY: '1',
  });
beforeAll(() => redis.connect());
afterAll(() => redis.close());
afterEach(async () => {
  vi.restoreAllMocks();
  await redis.client.del(locations.keys.geo, locations.keys.lastSeen);
});
async function ready() {
  const s = await scenario();
  await s.advance('READY');
  const event = (await s.read()).outboxEvents[0]!;
  return { ...s, data: { orderId: s.id, eventId: event.id } };
}
async function another(lat: number) {
  const r = await actor('RIDER');
  const id = r.rider!.id;
  await ping(id, lat);
  return id;
}
async function due(id: string) {
  await prisma.$executeRaw`UPDATE rider_offers SET offered_at=clock_timestamp()-interval '31 seconds', expires_at=date_trunc('milliseconds',clock_timestamp()) WHERE id=${id}::uuid`;
}
async function cleanup(q: ReturnType<typeof createDispatchQueue>) {
  try {
    await q.obliterate({ force: true });
  } finally {
    await q.close();
  }
}
const wait = { timeout: 8000, interval: 40 };

it('measures committed READY to visible reservation with the default relay and no duplicate publisher', async () => {
  const s = await scenario();
  await s.advance('ACCEPTED');
  await ping(s.riderId);
  const config = parseDispatchEnv({
    DISPATCH_PREFIX: 'offers-' + randomUUID(),
  });
  const q = createDispatchQueue(url, config);
  const stop = startDispatch(prisma, locations, url, config, [s.id]);
  try {
    const transaction = prisma.$transaction.bind(prisma);
    let committed = 0;
    const record = vi
      .spyOn(prisma, '$transaction')
      .mockImplementationOnce(async (fn) => {
        const result = await transaction(fn);
        committed = performance.now();
        return result;
      });
    await change(s.id, s.restaurant.token, 'READY').expect(200);
    record.mockRestore();
    expect(committed).toBeGreaterThan(0);
    await vi.waitFor(async () => expect(await offers(s.id)).toHaveLength(1), {
      ...wait,
      interval: 10,
    });
    console.log(
      'READY commit to observed offer, default poll ms',
      Math.round(performance.now() - committed),
    );
    expect((await s.workload()).reservedOfferCount).toBe(1);
  } finally {
    await stop();
    await cleanup(q);
  }
}, 15000);

it('bounds and rotates recovery across active, missing and stranded READY work', async () => {
  const a = await ready(),
    b = await ready();
  const config = settings();
  const q = createDispatchQueue(url, config);
  const ids = [a.id, b.id];
  const sweep = createReconciler(prisma, q, 1, ids);
  try {
    await relayBatch(createOutbox(prisma, config, ids), q.publish);
    await (await q.getJob(jobId(b.data.eventId)))!.remove();
    await sweep(true);
    expect(await q.count()).toBe(1);
    await sweep(true);
    expect(await q.count()).toBe(2);
    await (await q.getJob(jobId(a.data.eventId)))!.remove();
    await prisma.dispatchOutbox.delete({ where: { id: a.data.eventId } });
    await sweep(true);
    await Promise.all([sweep(true), createReconciler(prisma, q, 1, ids)(true)]);
    expect((await a.read()).outboxEvents).toMatchObject([
      { status: 'PENDING' },
    ]);
  } finally {
    await cleanup(q);
  }
}, 15000);

it('rolls back expiration if durable redispatch fails, then retries safely without Redis', async () => {
  const s = await ready();
  await ping(s.riderId);
  await run(s.data);
  const first = (await offers(s.id))[0]!;
  await due(first.id);
  const transaction = prisma.$transaction.bind(prisma);
  vi.spyOn(prisma, '$transaction').mockImplementationOnce((fn) =>
    transaction(async (tx) => {
      vi.spyOn(tx.dispatchOutbox, 'create').mockRejectedValueOnce(
        new Error('redispatch failed'),
      );
      return fn(tx);
    }),
  );
  await expect(expireOffer(prisma, first.id)).rejects.toThrow(
    'redispatch failed',
  );
  expect(await offers(s.id)).toMatchObject([{ status: 'PENDING' }]);
  expect((await s.workload()).reservedOfferCount).toBe(1);
  const q = createDispatchQueue(url, settings());
  try {
    await createReconciler(prisma, q, 1, [s.id])(false);
    expect((await s.read()).outboxEvents).toHaveLength(2);
    expect((await s.workload()).reservedOfferCount).toBe(0);
    expect(await run(s.data)).toEqual({ kind: 'skip' });
  } finally {
    await cleanup(q);
  }
});

it('keeps the second reservation when the first expires twice and orders results by deadline', async () => {
  const a = await ready(),
    b = await ready();
  await ping(a.riderId);
  await run(a.data);
  await run(b.data);
  const first = (await offers(a.id))[0]!,
    second = (await offers(b.id))[0]!;
  const list = () =>
    request(app)
      .get('/api/riders/' + a.riderId + '/offers')
      .set('Authorization', 'Bearer ' + a.rider.token);
  const later = { offer_id: second.id, order_id: b.id };
  await prisma.$executeRaw`UPDATE rider_offers SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=${first.id}::uuid`;
  expect(await expireOffer(prisma, first.id)).toBeGreaterThan(0);
  await list().expect(200, {
    offers: [{ offer_id: first.id, order_id: a.id }, later],
  });
  await due(first.id);
  await list().expect(200, { offers: [later] });
  await Promise.all([
    expireOffer(prisma, first.id),
    expireOffer(prisma, first.id),
  ]);
  expect((await a.workload()).reservedOfferCount).toBe(1);
  await list().expect(200, { offers: [later] });
}, 15000);

it('excludes offline, full and out-of-radius riders before choosing the nearest', async () => {
  const s = await ready();
  await ping(s.riderId);
  await redis.client.zadd(locations.keys.lastSeen, 0, s.riderId);
  const full = await another(19.0001);
  await prisma.rider.update({
    where: { id: full },
    data: { reservedOfferCount: 2 },
  });
  await another(19.01);
  const local = createDispatchProcessor(prisma, locations, 500);
  expect(await local(s.data)).toEqual({ kind: 'defer' });
  const winner = await another(19.001);
  await another(19.002);
  await local(s.data);
  const [offer] = await offers(s.id);
  expect(offer).toMatchObject({ riderId: winner, status: 'PENDING' });
  expect(offer!.expiresAt.getTime() - offer!.offeredAt.getTime()).toBe(30000);
  expect(offer!.createdAt).toEqual(offer!.offeredAt);
  expect((await s.read()).assignment).toBeNull();
});
it('rechecks stale candidates just before reservation and falls through to the next', async () => {
  const s = await ready();
  await ping(s.riderId);
  const second = await another(19.002);
  const check = locations.getOnlineLocations;
  vi.spyOn(locations, 'getOnlineLocations').mockImplementation(async (ids) => {
    if (ids.length === 1 && ids[0] === s.riderId) await ping(s.riderId, 21);
    return check(ids);
  });
  await run(s.data);
  expect(await offers(s.id)).toMatchObject([{ riderId: second }]);
  expect((await s.workload()).reservedOfferCount).toBe(0);
});
it('rolls back a reservation on an injected insert failure and allows retry', async () => {
  const s = await ready();
  await ping(s.riderId);
  const transaction = prisma.$transaction.bind(prisma);
  vi.spyOn(prisma, '$transaction').mockImplementationOnce((fn) =>
    transaction(async (tx) => {
      vi.spyOn(tx.riderOffer, 'create').mockRejectedValueOnce(
        new Error('insert failed'),
      );
      return fn(tx);
    }),
  );
  await expect(run(s.data)).rejects.toThrow('insert failed');
  expect((await s.workload()).reservedOfferCount).toBe(0);
  expect(await offers(s.id)).toHaveLength(0);
  await run(s.data);
  expect((await s.workload()).reservedOfferCount).toBe(1);
});
it('serializes eight duplicate deliveries for one order', async () => {
  const s = await ready();
  await ping(s.riderId);
  const start = performance.now();
  const results = await Promise.all(
    Array.from({ length: 8 }, () => run(s.data)),
  );
  console.log(
    '8 duplicate dispatches ms',
    Math.round(performance.now() - start),
  );
  expect(results.filter((r) => r.kind === 'offered')).toHaveLength(1);
  expect(await offers(s.id)).toHaveLength(1);
  expect(await s.workload()).toMatchObject({
    reservedOfferCount: 1,
    activeOrderCount: 0,
  });
});
it.each([1, 2])(
  'limits four competing orders to capacity %i',
  async (capacity) => {
    const group = await Promise.all(Array.from({ length: 4 }, () => ready()));
    const first = group[0]!;
    await prisma.rider.update({
      where: { id: first.riderId },
      data: { capacity },
    });
    await ping(first.riderId);
    const start = performance.now();
    const result = await Promise.all(group.map((s) => run(s.data)));
    const ms = Math.round(performance.now() - start);
    const count = await prisma.riderOffer.count({
      where: { riderId: first.riderId, status: 'PENDING' },
    });
    console.log('4 simultaneous orders', { capacity, count, ms });
    expect(count).toBe(capacity);
    expect(result.filter((r) => r.kind === 'offered')).toHaveLength(capacity);
    expect(await first.workload()).toMatchObject({
      activeOrderCount: 0,
      reservedOfferCount: capacity,
    });
  },
  20000,
);
it('guards offer reads by rider profile and JWT, returning just unexpired IDs', async () => {
  const s = await ready();
  const other = await actor('RIDER');
  const get = (id = s.riderId) =>
    request(app).get('/api/riders/' + id + '/offers');
  const mine = () => get().set('Authorization', 'Bearer ' + s.rider.token);
  await get().expect(401);
  await get().set('Authorization', 'Bearer invalid').expect(401);
  await get()
    .set('Authorization', 'Bearer ' + s.customer.token)
    .expect(403);
  await get()
    .set('Authorization', 'Bearer ' + other.token)
    .expect(404);
  await get(s.rider.id)
    .set('Authorization', 'Bearer ' + s.rider.token)
    .expect(404);
  await get('bad')
    .set('Authorization', 'Bearer ' + s.rider.token)
    .expect(400);
  await mine().expect(200, { offers: [] });
  await ping(s.riderId);
  await run(s.data);
  const offer = (await offers(s.id))[0]!;
  await mine().expect(200, {
    offers: [{ offer_id: offer.id, order_id: s.id }],
  });
  for (const status of ['ACCEPTED', 'CANCELLED', 'EXPIRED'] as const) {
    await prisma.riderOffer.update({
      where: { id: offer.id },
      data: { status },
    });
    await mine().expect(200, { offers: [] });
  }
  await prisma.riderOffer.update({
    where: { id: offer.id },
    data: { status: 'PENDING' },
  });
  await due(offer.id);
  await mine().expect(200, { offers: [] });
  expect((await s.workload()).reservedOfferCount).toBe(1);
  await prisma.rider.update({
    where: { id: s.riderId },
    data: { isActive: false },
  });
  await mine().expect(404);
  await prisma.user.update({
    where: { id: s.rider.id },
    data: { isActive: false },
  });
  await mine().expect(401);
}, 12000);
it('expires once, preserves replacements and rotates before revisiting riders', async () => {
  const s = await ready();
  await ping(s.riderId);
  const next = await another(19.002);
  const third = await another(19.003);
  for (const [i, riderId] of [s.riderId, next, third, s.riderId].entries()) {
    const event = await prisma.dispatchOutbox.findFirstOrThrow({
      where: { orderId: s.id },
      orderBy: { createdAt: 'desc' },
    });
    await run({ eventId: event.id, orderId: s.id });
    const history = await offers(s.id);
    const current = history.find((o) => o.status === 'PENDING')!;
    expect(current.riderId).toBe(riderId);
    expect(history).toHaveLength(i + 1);
    if (i > 0)
      await expireOffer(
        prisma,
        history.find((o) => o.status === 'EXPIRED')!.id,
      );
    await expireOffer(prisma, current.id);
    expect(
      await prisma.riderOffer.count({
        where: { id: current.id, status: 'PENDING' },
      }),
    ).toBe(1);
    await due(current.id);
    await Promise.all(
      Array.from({ length: 5 }, () => expireOffer(prisma, current.id)),
    );
    expect(
      await prisma.riderOffer.count({
        where: { id: current.id, status: 'EXPIRED' },
      }),
    ).toBe(1);
    expect(
      (await prisma.rider.findUniqueOrThrow({ where: { id: riderId } }))
        .reservedOfferCount,
    ).toBe(0);
    expect((await s.read()).outboxEvents).toHaveLength(i + 2);
  }
}, 15000);
it('recovers missing published jobs, retries after a new ping, and reaps a lost timer on restart', async () => {
  const s = await ready();
  const config = settings();
  const q = createDispatchQueue(url, config);
  const start = () => startDispatch(prisma, locations, url, config, [s.id]);
  let stop: ReturnType<typeof startDispatch> | undefined;
  try {
    await relayBatch(createOutbox(prisma, config, [s.id]), q.publish);
    const id = jobId(s.data.eventId);
    await (await q.getJob(id))!.remove();
    stop = start();
    await vi.waitFor(
      async () =>
        expect(await (await q.getJob(id))?.getState()).toBe('delayed'),
      wait,
    );
    await ping(s.riderId);
    await vi.waitFor(
      async () => expect(await offers(s.id)).toHaveLength(1),
      wait,
    );
    await stop();
    const first = (await offers(s.id))[0]!;
    await (await q.getJob('expire-' + first.id))!.remove();
    await due(first.id);
    stop = start();
    await vi.waitFor(
      async () => expect(await offers(s.id)).toHaveLength(2),
      wait,
    );
    expect((await s.workload()).reservedOfferCount).toBe(1);
  } finally {
    await stop?.();
    await cleanup(q);
  }
}, 25000);
it('uses independent workers and a real delayed job to reassign after 30 seconds', async () => {
  const s = await scenario();
  await s.advance('ACCEPTED');
  await ping(s.riderId);
  const next = await another(19.002);
  const config = settings();
  const q = createDispatchQueue(url, config);
  const a = createDispatchWorker(url, config, run, q);
  const b = createDispatchWorker(url, config, run, q);
  const outbox = createOutbox(prisma, config, [s.id]);
  let stop: (() => Promise<void>) | undefined;
  try {
    await Promise.all([
      a.waitUntilReady(),
      b.waitUntilReady(),
      q.waitUntilReady(),
    ]);
    await change(s.id, s.restaurant.token, 'READY').expect(200);
    const start = performance.now();
    const event = (await s.read()).outboxEvents[0]!;
    await Promise.all([
      relayBatch(outbox, q.publish),
      q.add(
        'dispatch',
        { eventId: event.id, orderId: s.id },
        { jobId: 'duplicate-' + event.id },
      ),
    ]);
    stop = startRelay(() => relayBatch(outbox, q.publish), config.pollMs);
    await vi.waitFor(
      async () => expect(await offers(s.id)).toHaveLength(1),
      wait,
    );
    const firstMs = Math.round(performance.now() - start);
    const first = (await offers(s.id))[0]!;
    expect(first.riderId).toBe(s.riderId);
    expect((await s.workload()).reservedOfferCount).toBe(1);
    await vi.waitFor(async () => expect(await offers(s.id)).toHaveLength(2), {
      interval: 100,
      timeout: 38000,
    });
    const second = (await offers(s.id))[1]!;
    const replacementMs =
      second.offeredAt.getTime() - first.expiresAt.getTime();
    console.log(
      'READY response to first observation ms',
      firstMs,
      'expiration to replacement ms',
      replacementMs,
    );
    expect(replacementMs).toBeGreaterThanOrEqual(0);
    expect(second).toMatchObject({ status: 'PENDING', riderId: next });
    expect(await (await q.getJob('expire-' + first.id))?.getState()).toBe(
      'completed',
    );
    expect((await s.workload()).reservedOfferCount).toBe(0);
    expect((await s.read()).assignment).toBeNull();
  } finally {
    await stop?.();
    await Promise.all([a.close(), b.close()]);
    await cleanup(q);
  }
}, 50000);
