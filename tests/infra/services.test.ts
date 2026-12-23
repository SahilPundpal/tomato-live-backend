import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import request from 'supertest';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import { createRedis } from '../../src/config/redis.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
const database = createDatabase(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);

beforeAll(async () => {
  await redis.connect();
});

afterAll(async () => {
  await Promise.all([database.close(), redis.close()]);
  expect(database.pool.totalCount).toBe(0);
  await vi.waitFor(() => expect(redis.client.status).toBe('end'));
});

it('executes SELECT 1 on the dedicated PostgreSQL database', async () => {
  const result = await database.pool.query<{ value: number; name: string }>(
    'SELECT 1 AS value, current_database() AS name',
  );
  expect(result.rows).toEqual([{ value: 1, name: 'tomato_live_test' }]);
});

it('receives PONG from Redis', async () => {
  expect(await redis.client.ping()).toBe('PONG');
});

it('round-trips and removes only its own temporary Redis key', async () => {
  const key = 'tomato:test:' + randomUUID();
  const value = randomUUID();
  expect(await redis.client.set(key, value, 'EX', 60, 'NX')).toBe('OK');
  try {
    expect(await redis.client.get(key)).toBe(value);
  } finally {
    expect(await redis.client.del(key)).toBe(1);
  }
  expect(await redis.client.exists(key)).toBe(0);
});

it('serves readiness using both live connections', async () => {
  const app = createApp({ postgres: database.check, redis: redis.check });
  await request(app)
    .get('/ready')
    .expect(200, {
      status: 'ready',
      services: { postgres: 'up', redis: 'up' },
    });
});
