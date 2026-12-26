import { randomUUID } from 'node:crypto';
import { it, afterAll, afterEach, beforeAll, expect } from 'vitest';
import request from 'supertest';
import { parseEnv } from '../../src/config/env.js';
import { createRedis } from '../../src/config/redis.js';
import { createApp } from '../../src/app.js';
import { createLocationStore } from '../../src/modules/riders/rider.location.js';
import { createDispatchProcessor } from '../../src/modules/dispatch/processor.js';
import { surgeRadius } from '../../src/modules/dispatch/policy.js';
import { statusFixtures } from './status.fixtures.js';

const { prisma, jwt, scenario } = statusFixtures();
const redis = createRedis(
  parseEnv({ ...process.env, NODE_ENV: 'test' }).REDIS_URL,
);
const locations = createLocationStore(redis.client, 'routes-' + randomUUID());
beforeAll(() => redis.connect());
afterEach(async () => {
  await redis.client.del(...Object.values(locations.keys));
});
afterAll(() => redis.close());
async function order() {
  const s = await scenario();
  await s.advance('READY');
  return {
    ...s,
    job: { orderId: s.id, eventId: (await s.read()).outboxEvents[0]!.id },
  };
}
it('reserves two nearby orders and recommends a route after both acceptances', async () => {
  const a = await order(),
    b = await order(),
    c = await order();
  await prisma.rider.update({
    where: { id: a.riderId },
    data: { capacity: 3 },
  });
  await locations.updateRiderLocation(a.riderId, { lat: 19, lng: 73 });
  const processJob = createDispatchProcessor(prisma, locations, 5000, {
    batching: true,
    surge: false,
  });
  const app = createApp({
    auth: { prisma, jwt },
    postgres: async () => {},
    redis: redis.check,
    batching: true,
    locations,
  });
  const accept = async (s: typeof a) => {
    const r = await processJob(s.job);
    if (r.kind !== 'offered') throw Error('Missing compatible offer');
    return request(app)
      .post('/api/riders/' + a.riderId + '/offers/' + r.offerId + '/accept')
      .set('Authorization', 'Bearer ' + a.rider.token)
      .expect(200);
  };
  await accept(a);
  const response = await accept(b);
  expect(response.body).toMatchObject({
    route: { pickups: [a.id, b.id], dropoffs: [a.id, b.id] },
  });
  expect((await processJob(c.job)).kind).toBe('defer');
  expect((await a.workload()).activeOrderCount).toBe(2);
}, 15000);
it('rejects a second drop-off beyond the detour policy', async () => {
  const a = await order(),
    b = await order();
  await locations.updateRiderLocation(a.riderId, { lat: 19, lng: 73 });
  await prisma.order.update({ where: b.where, data: { deliveryLatitude: 22 } });
  const processJob = createDispatchProcessor(prisma, locations, 5000, {
    batching: true,
    surge: false,
  });
  expect((await processJob(a.job)).kind).toBe('offered');
  expect((await processJob(b.job)).kind).toBe('defer');
  expect((await a.workload()).reservedOfferCount).toBe(1);
});
it('widens search only when local unassigned demand exceeds available capacity', async () => {
  const a = await order();
  const center = { lat: 19, lng: 73 };
  await locations.updateRiderLocation(a.riderId, center);
  expect(await surgeRadius(prisma, locations, center, 1000)).toBe(1000);
  await locations.updateRiderLocation(a.riderId, { lat: 19.012, lng: 73 });
  expect(await surgeRadius(prisma, locations, center, 1000)).toBe(1500);
  expect(
    (await createDispatchProcessor(prisma, locations, 1000)(a.job)).kind,
  ).toBe('defer');
  expect(
    (
      await createDispatchProcessor(prisma, locations, 1000, {
        batching: false,
        surge: true,
      })(a.job)
    ).kind,
  ).toBe('offered');
});
