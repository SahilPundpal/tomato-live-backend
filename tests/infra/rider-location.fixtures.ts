import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import request from 'supertest';
import { beforeAll, afterAll, afterEach, expect, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { parseEnv } from '../../src/config/env.js';
import { createRedis } from '../../src/config/redis.js';
import { createLocationStore } from '../../src/modules/riders/rider.location.js';
import { issueToken, verifyToken } from '../../src/utils/jwt.js';
import { authFixtures } from './auth.fixtures.js';

export const center = { lat: 21.2514, lng: 81.6296 };
export const receipt = z.strictObject({
  rider_id: z.uuid(),
  lat: z.number(),
  lng: z.number(),
  last_seen_at: z.iso.datetime(),
});

export function locationFixtures() {
  const { auth, account, prisma, jwt } = authFixtures();
  const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
  const redis = createRedis(env.REDIS_URL);
  const { client } = redis;
  const namespace = 'tomato:test:' + randomUUID();
  const store = createLocationStore(client, namespace);
  const { keys } = store;
  const makeApp = (connection = redis) =>
    createApp({
      auth,
      enableEvalEndpoints: true,
      postgres: async () => {
        await prisma.$queryRaw`SELECT 1`;
      },
      redis: connection.check,
      locations: createLocationStore(connection.client, namespace),
    });
  const server = createServer(makeApp());
  const generated: string[] = [];
  beforeAll(async () => {
    await redis.connect();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  afterEach(async () => {
    await client.del(keys.geo, keys.lastSeen);
    expect(await client.exists(keys.geo, keys.lastSeen)).toBe(0);
    if (generated.length) {
      const ids = { in: generated };
      await prisma.$transaction([
        prisma.rider.deleteMany({ where: { userId: ids } }),
        prisma.user.deleteMany({ where: { id: ids } }),
      ]);
      generated.length = 0;
    }
  });
  afterAll(async () => {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    await redis.close();
    await vi.waitFor(() => expect(client.status).toBe('end'));
  });
  async function generate(count: number) {
    const res = await request(server)
      .post('/api/eval/actors')
      .send({
        riders: count,
        restaurants: 0,
        customers: 0,
        rider_capacity: 2,
        near: center,
      })
      .expect(200);
    const { riders } = z
      .object({
        riders: z.array(z.object({ id: z.uuid(), token: z.string() })),
      })
      .parse(res.body);
    for (const rider of riders)
      generated.push((await verifyToken(rider.token, jwt)).sub);
    expect(riders).toHaveLength(count);
    return riders;
  }
  async function rider() {
    const user = await account('RIDER');
    if (!user.rider) throw new Error('Rider fixture missing');
    return {
      id: user.rider.id,
      userId: user.id,
      token: await issueToken(user, jwt),
    };
  }
  const ping = (
    id: string,
    token?: string,
    body: unknown = center,
    target: typeof server | ReturnType<typeof makeApp> = server,
  ) => {
    const call = request(target).post('/api/riders/' + id + '/location');
    if (token) call.auth(token, { type: 'bearer' });
    return call
      .set('Content-Type', 'application/json')
      .send(typeof body === 'string' ? body : JSON.stringify(body));
  };
  async function counts() {
    return Promise.all([client.zcard(keys.geo), client.zcard(keys.lastSeen)]);
  }
  return {
    server,
    client,
    keys,
    store,
    prisma,
    jwt,
    account,
    rider,
    generate,
    ping,
    counts,
    makeApp,
    env,
    namespace,
  };
}
