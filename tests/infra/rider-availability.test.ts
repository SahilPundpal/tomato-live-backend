import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRedis } from '../../src/config/redis.js';
import { createLocationStore } from '../../src/modules/riders/rider.location.js';
import {
  findNearestEligibleRiders,
  type SelectionQuery,
} from '../../src/modules/riders/rider.selection.js';
import { center, locationFixtures } from './rider-location.fixtures.js';

const {
  client,
  keys,
  store,
  prisma,
  rider,
  generate,
  ping,
  counts,
  env,
  namespace,
} = locationFixtures();
async function expire(id: string) {
  const [s, us] = await client.time();
  await client.zadd(
    keys.lastSeen,
    Number(s) * 1000 + Math.floor(Number(us) / 1000) - 60000,
    id,
  );
}

it('is online after an authenticated ping and expires before any cleanup', async () => {
  const { id, token } = await rider();
  await ping(id, token).expect(200);
  expect(await store.isRiderOnline(id)).toBe(true);
  await expire(id);
  expect(await store.isRiderOnline(id)).toBe(false);
  expect(await counts()).toEqual([1, 1]);
  await ping(id, token).expect(200);
  expect(await store.isRiderOnline(id)).toBe(true);
  expect(await store.cleanupStaleLocations()).toBe(0);
});

const query = { center, radiusMetres: 1000, limit: 3 };
const select = (options: Partial<SelectionQuery> = {}) =>
  findNearestEligibleRiders(prisma, store, { ...query, ...options });
const point = (offset: number) => ({ ...center, lat: center.lat + offset });

it.each(['geo', 'lastSeen'] as const)(
  'requires the %s member',
  async (missing) => {
    const { id } = await rider();
    await store.updateRiderLocation(id, center);
    await client.zrem(keys[missing], id);
    expect(await store.isRiderOnline(id)).toBe(false);
    expect(await select()).toEqual([]);
  },
);

it('treats invalid heartbeat scores as offline', async () => {
  const id = randomUUID();
  const ms = await store.updateRiderLocation(id, center);
  for (const score of [ms - 0.5, ms + 90000, '+inf']) {
    await client.zadd(keys.lastSeen, score, id);
    expect(await store.isRiderOnline(id)).toBe(false);
  }
});

it('removes both indexes in bounded batches while retaining fresh locations', async () => {
  const ids = Array.from({ length: 4 }, () => randomUUID());
  for (const id of ids) await store.updateRiderLocation(id, center);
  const fresh = ids.pop()!;
  for (const id of ids) await expire(id);
  const original = await store.getRiderLocation(fresh);
  await expect(store.cleanupStaleLocations(0)).rejects.toThrow();
  await expect(store.cleanupStaleLocations(257)).rejects.toThrow();
  expect(await store.cleanupStaleLocations(2)).toBe(2);
  expect(await counts()).toEqual([2, 2]);
  expect(await store.cleanupStaleLocations(2)).toBe(1);
  expect(await counts()).toEqual([1, 1]);
  expect(await store.getRiderLocation(fresh)).toEqual(original);
  for (const id of ids) expect(await store.getRiderLocation(id)).toBeNull();
});

it('preserves a refresh after a stale observation and during competing cleanup', async () => {
  const id = randomUUID();
  const other = createRedis(env.REDIS_URL);
  try {
    await other.connect();
    const replica = createLocationStore(other.client, namespace);
    await store.updateRiderLocation(id, center);
    await expire(id);
    expect(await replica.isRiderOnline(id)).toBe(false);
    await store.updateRiderLocation(id, point(0.001));
    expect(await replica.cleanupStaleLocations()).toBe(0);
    for (let i = 0; i < 8; i++) {
      await expire(id);
      const next = point(i / 1000);
      const [ms] = await Promise.all([
        store.updateRiderLocation(id, next),
        replica.cleanupStaleLocations(),
      ]);
      const saved = await replica.getRiderLocation(id);
      expect(saved?.lastSeenAt).toBe(ms);
      expect(saved?.lat).toBeCloseTo(next.lat, 5);
      expect(await counts()).toEqual([1, 1]);
    }
  } finally {
    await other.close();
  }
}, 20000);

it('independent cleanup instances remove each expired member once', async () => {
  const other = createRedis(env.REDIS_URL);
  try {
    await other.connect();
    const replica = createLocationStore(other.client, namespace);
    await Promise.all(
      Array.from({ length: 10 }, async () => {
        const id = randomUUID();
        await store.updateRiderLocation(id, center);
        await expire(id);
      }),
    );
    const removed = await Promise.all([
      store.cleanupStaleLocations(6),
      replica.cleanupStaleLocations(6),
    ]);
    expect(removed.sort()).toEqual([4, 6]);
    expect(await counts()).toEqual([0, 0]);
  } finally {
    await other.close();
  }
});

it('skips stale and excluded profiles without a PostgreSQL query, then restores on a stationary ping', async () => {
  const { id, token } = await rider();
  await ping(id, token).expect(200);
  await expire(id);
  const read = vi.spyOn(prisma.rider, 'findMany');
  try {
    expect(await select()).toEqual([]);
    expect(await counts()).toEqual([1, 1]);
    await ping(id, token).expect(200);
    expect(await select({ excludedRiderIds: [id.toUpperCase()] })).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    expect(await select()).toMatchObject([{ riderId: id }]);
  } finally {
    read.mockRestore();
  }
});

it('returns nearest first within the radius and batches profile lookups', async () => {
  const [far, near, outside] = await generate(3);
  if (!far || !near || !outside) throw new Error('Missing riders');
  await store.updateRiderLocation(outside.id, point(0.1));
  await store.updateRiderLocation(far.id, point(0.004));
  await store.updateRiderLocation(near.id, point(0.001));
  const read = vi.spyOn(prisma.rider, 'findMany');
  try {
    const matches = await select();
    expect(matches.map((r) => r.riderId)).toEqual([near.id, far.id]);
    expect(matches[0]?.distanceMetres).toBeCloseTo(111, 0);
    expect(matches[0]?.lat).toBeCloseTo(point(0.001).lat, 5);
    expect(matches[0]?.lng).toBeCloseTo(center.lng, 5);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await select({ limit: 1 })).toEqual(matches.slice(0, 1));
    expect(await select({ radiusMetres: 20 })).toEqual([]);
  } finally {
    read.mockRestore();
  }
});

it.each([
  'inactive profile',
  'inactive account',
  'changed role',
  'full',
  'reserved',
  'mixed',
  'excluded',
] as const)('skips a nearer rider with %s', async (reason) => {
  const a = await rider();
  const b = await rider();
  await store.updateRiderLocation(a.id, center);
  await store.updateRiderLocation(b.id, point(0.002));
  if (reason === 'inactive account' || reason === 'changed role') {
    await prisma.user.update({
      where: { id: a.userId },
      data:
        reason === 'changed role' ? { role: 'CUSTOMER' } : { isActive: false },
    });
  } else if (reason !== 'excluded') {
    const states = {
      'inactive profile': { isActive: false },
      full: { activeOrderCount: 2 },
      reserved: { reservedOfferCount: 2 },
      mixed: { activeOrderCount: 1, reservedOfferCount: 1 },
    };
    await prisma.rider.update({ where: { id: a.id }, data: states[reason] });
  }
  expect(
    await select({
      limit: 1,
      excludedRiderIds: reason === 'excluded' ? [a.id] : [],
    }),
  ).toMatchObject([{ riderId: b.id }]);
});

it('allows spare capacity without reserving, assigning or offering anything', async () => {
  const { id } = await rider();
  await store.updateRiderLocation(id, center);
  await prisma.rider.update({
    where: { id },
    data: { capacity: 3, activeOrderCount: 1, reservedOfferCount: 1 },
  });
  const read = () =>
    prisma.rider.findUniqueOrThrow({
      where: { id },
      include: { assignments: true, offers: true },
    });
  const before = await read();
  expect(await select()).toMatchObject([{ riderId: id }]);
  expect(await read()).toEqual(before);
});

it('expands beyond a full first batch of ineligible profiles and queries only new IDs', async () => {
  const riders = await generate(40);
  await Promise.all(
    riders.map((r, i) => store.updateRiderLocation(r.id, point(i / 10000))),
  );
  await prisma.rider.updateMany({
    where: { id: { in: riders.slice(0, 39).map((r) => r.id) } },
    data: { reservedOfferCount: 2 },
  });
  const read = vi.spyOn(prisma.rider, 'findMany');
  try {
    expect(await select({ limit: 1 })).toMatchObject([
      { riderId: riders[39]?.id },
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[0]?.where?.id).toEqual({
      in: riders.slice(32).map((r) => r.id),
    });
  } finally {
    read.mockRestore();
  }
}, 20000);

it('resolves equal-distance ties by UUID even across the first search boundary', async () => {
  const ids = (await generate(36)).map((r) => r.id).sort();
  await Promise.all(
    [...ids].reverse().map((id) => store.updateRiderLocation(id, center)),
  );
  const search = vi.spyOn(store, 'findNearbyRiders');
  try {
    expect((await select({ limit: 2 })).map((r) => r.riderId)).toEqual(
      ids.slice(0, 2),
    );
    expect(search).toHaveBeenCalledTimes(2);
  } finally {
    search.mockRestore();
  }
}, 20000);

it.each(['expires', 'moves', 'disappears'])(
  'rechecks a rider who %s during selection',
  async (action) => {
    const { id } = await rider();
    await store.updateRiderLocation(id, center);
    const snapshot = store.getOnlineLocations;
    const spy = vi
      .spyOn(store, 'getOnlineLocations')
      .mockImplementationOnce(async (ids) => {
        const initial = await snapshot(ids);
        if (action === 'expires') await expire(id);
        else if (action === 'moves')
          await store.updateRiderLocation(id, point(1));
        else await client.zrem(keys.geo, id);
        return initial;
      });
    try {
      expect(await select()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  },
);

it('fails closed during Redis outages and recovers without local state', async () => {
  const { id } = await rider();
  await store.updateRiderLocation(id, center);
  const other = createRedis(env.REDIS_URL);
  const replica = createLocationStore(other.client, namespace);
  const unavailable = { code: 'LOCATION_SERVICE_UNAVAILABLE', status: 503 };
  try {
    await expect(replica.isRiderOnline(id)).rejects.toMatchObject(unavailable);
    await expect(replica.cleanupStaleLocations()).rejects.toMatchObject(
      unavailable,
    );
    await expect(
      findNearestEligibleRiders(prisma, replica, query),
    ).rejects.toMatchObject(unavailable);
    await other.connect();
    expect(await replica.isRiderOnline(id)).toBe(true);
    expect(
      await findNearestEligibleRiders(prisma, replica, query),
    ).toMatchObject([{ riderId: id }]);
  } finally {
    await other.close();
  }
});
