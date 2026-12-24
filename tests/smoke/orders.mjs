import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import SwaggerParser from '@apidevtools/swagger-parser';
import { z } from 'zod';
import { createApp } from '../../dist/app.js';
import { createDatabase } from '../../dist/config/database.js';
import { parseEnv } from '../../dist/config/env.js';
import { createRedis } from '../../dist/config/redis.js';
import { verifyToken } from '../../dist/utils/jwt.js';

// Exercise the built application on an ephemeral loopback port with the same
// test-target checks as the infrastructure suite. Never use the local signing key.
const env = parseEnv({
  ...process.env,
  NODE_ENV: 'test',
  ENABLE_EVAL_ENDPOINTS: 'true',
});
const jwt = { secret: randomBytes(32), expiresInSeconds: 300 };
const database = createDatabase(env.DATABASE_URL);
const { prisma } = database;
const redis = createRedis(env.REDIS_URL);
const app = createApp({
  postgres: database.check,
  redis: redis.check,
  auth: { prisma, jwt },
  enableEvalEndpoints: env.ENABLE_EVAL_ENDPOINTS,
});
const server = app.listen(0, '127.0.0.1');
const subjects = [];
try {
  await once(server, 'listening');
  await redis.connect();
  const base = 'http://127.0.0.1:' + server.address().port;
  async function call(path, status, { token, key, body } = {}) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(
      response.status,
      status,
      path + ' returned ' + response.status,
    );
    console.log(path, status);
    return response;
  }
  for (const path of ['/health', '/ready', '/docs']) {
    const page = await (await call(path, 200)).text();
    if (path === '/docs') assert.ok(page.includes('swagger-ui'));
  }
  const spec = await SwaggerParser.validate(
    await (await call('/openapi.json', 200)).json(),
  );
  assert.ok(
    spec.paths['/api/orders']?.post && spec.paths['/api/orders/{id}']?.get,
  );
  console.log(
    'Validated OpenAPI',
    spec.openapi,
    Object.keys(spec.paths).length,
    'paths',
  );

  const near = { lat: 21.2514, lng: 81.6296 };
  const actors = await (
    await call('/api/eval/actors', 200, {
      body: {
        riders: 0,
        restaurants: 1,
        customers: 2,
        rider_capacity: 2,
        near,
      },
    })
  ).json();
  for (const actor of [...actors.customers, ...actors.restaurants]) {
    subjects.push((await verifyToken(actor.token, jwt)).sub);
  }
  const [owner, other] = actors.customers;
  const restaurant = actors.restaurants[0];
  const options = {
    token: owner.token,
    key: randomUUID(),
    body: {
      restaurant_id: restaurant.id,
      items: [
        { name: 'Paneer Butter Masala', quantity: 2, unit_price: 180 },
        { name: 'Butter Naan', quantity: 3, unit_price: 30 },
      ],
      delivery_location: near,
      delivery_address: 'NIT Raipur, Chhattisgarh',
    },
  };
  const first = await call('/api/orders', 201, options);
  assert.equal(first.headers.get('Idempotency-Replayed'), null);
  const placed = await first.json();
  assert.ok(z.uuid().safeParse(placed.id).success);
  assert.equal(placed.status, 'PLACED');
  assert.equal(placed.payment_status, 'PENDING');
  assert.equal(placed.total, 450);
  const replay = await call('/api/orders', 200, options);
  assert.equal(replay.headers.get('Idempotency-Replayed'), 'true');
  assert.deepEqual(await replay.json(), placed);
  const conflict = await call('/api/orders', 409, {
    ...options,
    body: { ...options.body, delivery_address: 'South Gate' },
  });
  assert.deepEqual(await conflict.json(), {
    error: {
      code: 'IDEMPOTENCY_CONFLICT',
      message:
        'This idempotency key has already been used with a different request.',
    },
  });
  const path = '/api/orders/' + placed.id;
  const read = await (await call(path, 200, { token: owner.token })).json();
  assert.deepEqual(read, { ...placed, updated_at: read.updated_at });
  assert.ok(z.iso.datetime().safeParse(read.updated_at).success);
  await call(path, 404, { token: other.token });
  const where = { customerId: owner.id };
  assert.equal(await prisma.order.count({ where }), 1);
  assert.equal(await prisma.idempotencyRecord.count({ where }), 1);
  assert.equal(await prisma.orderItem.count({ where: { order: where } }), 2);
  assert.equal(
    await prisma.orderStatusHistory.count({ where: { order: where } }),
    1,
  );
  assert.equal(
    await prisma.dispatchOutbox.count({ where: { order: where } }),
    0,
  );
  console.log('One committed order, PLACED, PENDING, total 450');
} finally {
  try {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (subjects.length) {
      const users = { in: subjects };
      const where = { customerId: users };
      await prisma.$transaction([
        prisma.idempotencyRecord.deleteMany({ where }),
        prisma.orderStatusHistory.deleteMany({ where: { order: where } }),
        prisma.orderItem.deleteMany({ where: { order: where } }),
        prisma.order.deleteMany({ where }),
        prisma.restaurant.deleteMany({ where: { userId: users } }),
        prisma.user.deleteMany({ where: { id: users } }),
      ]);
      assert.equal(await prisma.user.count({ where: { id: users } }), 0);
      console.log('Smoke fixtures removed');
    }
  } finally {
    await Promise.all([database.close(), redis.close()]);
    assert.equal(database.pool.totalCount, 0);
    console.log('HTTP, PostgreSQL and Redis closed');
  }
}
