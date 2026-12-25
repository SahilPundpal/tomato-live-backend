import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createRedis } from '../../src/config/redis.js';
import { issueToken } from '../../src/utils/jwt.js';
import {
  center,
  locationFixtures,
  receipt,
} from './rider-location.fixtures.js';

const {
  server,
  account,
  jwt,
  client,
  prisma,
  store,
  keys,
  counts,
  rider,
  ping,
  makeApp,
  env,
} = locationFixtures();

async function redisMillis() {
  const [seconds, micros] = await client.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

it('records an authenticated ping against the profile UUID', async () => {
  const { id, token } = await rider();
  const profile = () => prisma.rider.findUniqueOrThrow({ where: { id } });
  const initial = await profile();
  expect(await store.getRiderLocation(id)).toBeNull();
  const start = await redisMillis();
  const res = await ping(id, token).expect(200);
  const data = receipt.parse(res.body);
  expect(data).toMatchObject({ rider_id: id, ...center });
  const time = Date.parse(data.last_seen_at);
  expect(time).toBeGreaterThanOrEqual(start);
  expect(time).toBeLessThanOrEqual(await redisMillis());
  expect(await client.zscore(keys.lastSeen, id)).toBe(String(time));
  expect(await counts()).toEqual([1, 1]);
  const [pos] = await client.geopos(keys.geo, id);
  expect(Number(pos?.[0])).toBeCloseTo(center.lng, 5);
  expect(Number(pos?.[1])).toBeCloseTo(center.lat, 5);
  const stored = await store.getRiderLocation(id);
  expect(stored).toMatchObject({ riderId: id, lastSeenAt: time });
  expect(stored?.lat).toBeCloseTo(center.lat, 5);
  expect(stored?.lng).toBeCloseTo(center.lng, 5);
  const again = receipt.parse((await ping(id, token).expect(200)).body);
  expect(Date.parse(again.last_seen_at)).toBeGreaterThan(time);
  const next = { lat: -40.52, lng: 120.75 };
  await ping(id, token, next).expect(200);
  const updated = await store.getRiderLocation(id);
  expect(updated?.lat).toBeCloseTo(next.lat, 5);
  expect(updated?.lng).toBeCloseTo(next.lng, 5);
  expect(await counts()).toEqual([1, 1]);
  expect(await client.ttl(keys.geo)).toBe(-1);
  expect(await client.ttl(keys.lastSeen)).toBe(-1);
  expect(await profile()).toEqual(initial);
  expect(
    await request(server)
      .get('/api/riders/' + id + '/location')
      .auth(token, { type: 'bearer' })
      .then((r) => r.status),
  ).toBe(404);
});

it.each([
  [0, 0],
  [-85.05112878, -180],
  [85.05112878, 180],
  [-21.25, -81.6],
])('stores supported coordinates %s %s', async (lat, lng) => {
  const { id, token } = await rider();
  const result = await ping(id, token, { lat, lng }).expect(200);
  expect(result.body).toMatchObject({ lat, lng, rider_id: id });
  const saved = await store.getRiderLocation(id);
  expect(saved?.lat).toBeCloseTo(lat, 5);
  expect(saved?.lng).toBeCloseTo(lng, 5);
});

it('rejects missing, forged, expired and inactive identities before storage', async () => {
  const { id, userId, token } = await rider();
  const expired = await issueToken(
    { id: userId, role: 'RIDER' },
    { ...jwt, expiresInSeconds: -1 },
  );
  for (const bad of [undefined, 'invalid', expired])
    await ping(id, bad).expect(401);
  await prisma.user.update({
    where: { id: userId },
    data: { isActive: false },
  });
  await ping(id, token).expect(401);
  expect(await counts()).toEqual([0, 0]);
});

it.each(['CUSTOMER', 'RESTAURANT', 'ADMIN'] as const)(
  'forbids %s pings',
  async (role) => {
    const user = await account(role);
    await ping((await rider()).id, await issueToken(user, jwt)).expect(403);
    expect(await counts()).toEqual([0, 0]);
  },
);

it('conceals other riders, user IDs, inactive and missing profiles', async () => {
  const { id, userId, token } = await rider();
  const other = await rider();
  const missing = {
    error: { code: 'RIDER_NOT_FOUND', message: 'Rider not found.' },
  };
  await ping(other.id, token).expect(404, missing);
  await ping(userId, token).expect(404, missing);
  await ping(randomUUID(), token).expect(404, missing);
  await prisma.rider.update({ where: { id }, data: { isActive: false } });
  await ping(id, token).expect(404, missing);
  await prisma.rider.delete({ where: { id } });
  await ping(id, token).expect(404, missing);
  expect(await counts()).toEqual([0, 0]);
});

it('rejects invalid paths and invalid or forged bodies without moving or refreshing a rider', async () => {
  const { id, token } = await rider();
  await ping(id, token).expect(200);
  const saved = await store.getRiderLocation(id);
  await ping('bad', token).expect(400);
  for (const input of [
    {},
    null,
    [],
    { lat: 1 },
    { lng: 2 },
    { lat: 0, lng: '2' },
    { lat: null, lng: 0 },
    { lat: -85.06, lng: 1 },
    { lat: 0, lng: 180.0001 },
    '{"lat":1e400,"lng":1}',
    '{',
    ...[
      'id',
      'rider_id',
      'riderId',
      'last_seen_at',
      'lastSeen',
      'available',
      'capacity',
      'extra',
    ].map((name) => ({ lat: 1, lng: 2, [name]: 1 })),
  ])
    await ping(id, token, input).expect(400);
  expect(await store.getRiderLocation(id)).toEqual(saved);
  expect(await counts()).toEqual([1, 1]);
});

it('finds nearest candidates within metres, limits in distance order and keeps other members intact', async () => {
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  for (const [i, delta] of [0.004, 0.001, 0.002, 0.02].entries()) {
    await store.updateRiderLocation(ids[i]!, {
      lat: center.lat + delta,
      lng: center.lng,
    });
  }
  const hits = await store.findNearbyRiders(center, 500);
  expect(hits.map((h) => h.riderId)).toEqual([ids[1], ids[2], ids[0]]);
  expect(hits[0]?.distanceMetres).toBeGreaterThan(110);
  expect(hits[0]?.distanceMetres).toBeLessThan(113);
  expect(hits[0]?.lng).toBeCloseTo(center.lng, 5);
  expect(hits[0]?.lat).toBeCloseTo(center.lat + 0.001, 5);
  expect(await store.findNearbyRiders(center, 500, 2)).toEqual(
    hits.slice(0, 2),
  );
  expect(await store.findNearbyRiders(center, 1)).toEqual([]);
  await expect(
    store.findNearbyRiders({ lat: 89, lng: 0 }, 500),
  ).rejects.toThrow();
  const before = await store.getRiderLocation(ids[1]!);
  await store.updateRiderLocation(ids[0]!, center);
  expect(await store.getRiderLocation(ids[1]!)).toEqual(before);
  expect(await counts()).toEqual([4, 4]);
});

it('fails closed on a wrong heartbeat key type without partially moving the rider', async () => {
  const { id, token } = await rider();
  await client.set(keys.lastSeen, 'wrong type');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await ping(id, token).expect(500, {
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
    expect(await client.exists(keys.geo)).toBe(0);
    expect(await client.get(keys.lastSeen)).toBe('wrong type');
  } finally {
    log.mockRestore();
  }
});

const unavailable = {
  error: {
    code: 'LOCATION_SERVICE_UNAVAILABLE',
    message: 'Rider location service is temporarily unavailable.',
  },
};
it('fails fast while disconnected and accepts new pings after Redis recovers', async () => {
  const { id, token } = await rider();
  const isolated = createRedis(env.REDIS_URL);
  const app = makeApp(isolated);
  try {
    await isolated.connect();
    await isolated.close();
    await vi.waitFor(() => expect(isolated.client.status).toBe('end'));
    await ping(id, token, center, app).expect(503, unavailable);
    await request(app).get('/health').expect(200);
    await request(app).get('/ready').expect(503);
    await isolated.connect();
    await request(app).get('/ready').expect(200);
    expect(await counts()).toEqual([0, 0]);
    await ping(id, token, center, app).expect(200);
    expect(await counts()).toEqual([1, 1]);
  } finally {
    await isolated.close();
  }
});
it('returns a safe 503 on command timeout', async () => {
  const { id, token } = await rider();
  const fail = vi
    .spyOn(client, 'eval')
    .mockRejectedValueOnce(new Error('Command timed out'));
  try {
    await ping(id, token).expect(503, unavailable);
    expect(await counts()).toEqual([0, 0]);
  } finally {
    fail.mockRestore();
  }
});
