import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from '../../dist/app.js';
import { createDatabase } from '../../dist/config/database.js';
import { parseEnv } from '../../dist/config/env.js';
import { createRedis } from '../../dist/config/redis.js';
import { createLocationStore } from '../../dist/modules/riders/rider.location.js';
import { verifyToken } from '../../dist/utils/jwt.js';

const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
const db = createDatabase(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const jwt = { secret: randomBytes(32), expiresInSeconds: 300 };
const locations = createLocationStore(
  redis.client,
  'tomato:bench:' + randomUUID(),
);
const { geo, lastSeen } = locations.keys;
const app = createApp({
  postgres: db.check,
  redis: redis.check,
  auth: { prisma: db.prisma, jwt },
  locations,
  enableEvalEndpoints: true,
});
const server = app.listen(0, '127.0.0.1');
const subjects = [];
const position = (i, round) => ({
  lat: 21.2514 + i * 0.0001 + round * 0.00005,
  lng: 81.6296 - i * 0.0001 + round * 0.00005,
});
try {
  await once(server, 'listening');
  await redis.connect();
  const base = 'http://127.0.0.1:' + server.address().port;
  async function post(path, body, token) {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return { status: res.status, data: await res.json() };
  }
  const actors = await post('/api/eval/actors', {
    riders: 100,
    customers: 0,
    restaurants: 0,
    near: position(0, 0),
    rider_capacity: 2,
  });
  assert.equal(actors.status, 200);
  const { riders } = actors.data;
  for (const actor of riders)
    subjects.push((await verifyToken(actor.token, jwt)).sub);
  assert.equal(riders.length, 100);
  const latencies = [];
  let success = 0;
  const start = performance.now();
  for (let round = 0; round < 3; round++) {
    const roundStart = performance.now();
    await Promise.all(
      riders.map(async ({ id, token }, i) => {
        const body = position(i, round);
        const sent = performance.now();
        try {
          const { status, data } = await post(
            '/api/riders/' + id + '/location',
            body,
            token,
          );
          if (
            status === 200 &&
            data.rider_id === id &&
            data.lat === body.lat &&
            data.lng === body.lng &&
            Number.isFinite(Date.parse(data.last_seen_at))
          )
            success++;
        } catch {
          // Count transport and response failures without printing requests or tokens.
        } finally {
          latencies.push(performance.now() - sent);
        }
      }),
    );
    if (round < 2)
      await wait(Math.max(0, 5000 - (performance.now() - roundStart)));
  }
  const elapsed = performance.now() - start;
  latencies.sort((a, b) => a - b);
  const uniqueGeo = await redis.client.zcard(geo);
  const uniqueHeartbeats = await redis.client.zcard(lastSeen);
  const final = await Promise.all(
    riders.map(async ({ id }, i) => {
      const point = position(i, 2);
      const stored = await locations.getRiderLocation(id);
      return (
        stored &&
        stored.riderId === id &&
        Math.abs(stored.lat - point.lat) < 0.000005 &&
        Math.abs(stored.lng - point.lng) < 0.000005
      );
    }),
  );
  const roundMs = (value) => Math.round(value * 100) / 100;
  const percentile = (p) =>
    roundMs(latencies[Math.ceil(latencies.length * p) - 1]);
  const verified = final.filter(Boolean).length;
  console.log(
    JSON.stringify({
      requests: latencies.length,
      success,
      failed: latencies.length - success,
      elapsedMs: roundMs(elapsed),
      meanMs: roundMs(
        latencies.reduce((sum, v) => sum + v, 0) / latencies.length,
      ),
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs: percentile(1),
      uniqueGeo,
      uniqueHeartbeats,
      verified,
    }),
  );
  assert.equal(success, 300);
  assert.deepEqual([uniqueGeo, uniqueHeartbeats, verified], [100, 100, 100]);
} finally {
  try {
    await new Promise((resolve) => server.close(resolve));
    if (subjects.length) {
      const ids = { in: subjects };
      await db.prisma.$transaction([
        db.prisma.rider.deleteMany({ where: { userId: ids } }),
        db.prisma.user.deleteMany({ where: { id: ids } }),
      ]);
      assert.equal(await db.prisma.user.count({ where: { id: ids } }), 0);
    }
  } finally {
    try {
      if (redis.client.status === 'ready') {
        await redis.client.del(geo, lastSeen);
        assert.equal(await redis.client.exists(geo, lastSeen), 0);
      }
    } finally {
      await Promise.all([db.close(), redis.close()]);
      assert.equal(db.pool.totalCount, 0);
    }
  }
}
