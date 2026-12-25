import { expect, it } from 'vitest';
import { createRedis } from '../../src/config/redis.js';
import { createLocationStore } from '../../src/modules/riders/rider.location.js';
import { locationFixtures, receipt } from './rider-location.fixtures.js';

const { store, counts, ping, generate, rider, env, makeApp, namespace } =
  locationFixtures();

it('keeps a complete coordinate pair and matching heartbeat under simultaneous pings', async () => {
  const { id, token } = await rider();
  const points = Array.from({ length: 24 }, (_, i) => ({
    lat: 10 + i,
    lng: 90 - i,
  }));
  const responses = await Promise.all(
    points.map((point) => ping(id, token, point).expect(200)),
  );
  const pings = responses.map((r) => receipt.parse(r.body));
  expect(await counts()).toEqual([1, 1]);
  const saved = await store.getRiderLocation(id);
  expect(saved?.lastSeenAt).toBe(
    Math.max(...pings.map((p) => Date.parse(p.last_seen_at))),
  );
  expect(
    pings.some(
      ({ lat, lng, last_seen_at }) =>
        saved &&
        Math.abs(saved.lat - lat) < 0.000005 &&
        Math.abs(saved.lng - lng) < 0.000005 &&
        saved.lastSeenAt === Date.parse(last_seen_at),
    ),
  ).toBe(true);
}, 20000);

it('associates 100 concurrent HTTP pings with 100 evaluation rider profiles', async () => {
  const riders = await generate(100);
  const results = await Promise.all(
    riders.map(({ id, token }, i) =>
      ping(id, token, { lat: 20 + i / 100, lng: 80 - i / 100 }),
    ),
  );
  expect(results.filter((r) => r.status === 200)).toHaveLength(100);
  expect(await counts()).toEqual([100, 100]);
  await Promise.all(
    riders.map(async ({ id }, i) => {
      const res = receipt.parse(results[i]?.body);
      expect(res.rider_id).toBe(id);
      const saved = await store.getRiderLocation(id);
      expect(saved?.lat).toBeCloseTo(20 + i / 100, 5);
      expect(saved?.lng).toBeCloseTo(80 - i / 100, 5);
      expect(saved?.lastSeenAt).toBe(Date.parse(res.last_seen_at));
    }),
  );
}, 30000);

it('shares latest updates across apps using separate Redis connections', async () => {
  const { id, token } = await rider();
  const other = createRedis(env.REDIS_URL);
  try {
    await other.connect();
    const app = makeApp(other);
    await ping(id, token).expect(200);
    const view = createLocationStore(other.client, namespace);
    expect(await view.getRiderLocation(id)).toEqual(
      await store.getRiderLocation(id),
    );
    await ping(id, token, { lat: -35, lng: 0 }, app).expect(200);
    const saved = await store.getRiderLocation(id);
    expect(saved?.lat).toBeCloseTo(-35, 5);
    expect(saved?.lng).toBeCloseTo(0, 5);
    expect(saved).toEqual(await view.getRiderLocation(id));
    expect(await counts()).toEqual([1, 1]);
  } finally {
    await other.close();
  }
}, 20000);
