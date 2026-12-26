import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import SwaggerParser from '@apidevtools/swagger-parser';
import { z } from 'zod';
import { createApp } from '../../dist/app.js';
import { createDatabase } from '../../dist/config/database.js';
import { parseEnv } from '../../dist/config/env.js';
import { createRedis } from '../../dist/config/redis.js';
import { parseDispatchEnv } from '../../dist/modules/dispatch/config.js';
import {
  createDispatchQueue,
  jobId,
} from '../../dist/modules/dispatch/queue.js';
import { startDispatch } from '../../dist/modules/dispatch/runtime.js';
import { createLocationStore } from '../../dist/modules/riders/rider.location.js';
import { findNearestEligibleRiders } from '../../dist/modules/riders/rider.selection.js';
import { verifyToken } from '../../dist/utils/jwt.js';

// Exercise the built application on an ephemeral loopback port with the same
// test-target checks as the infrastructure suite. Never use the local signing key.
const env = parseEnv({
  ...process.env,
  NODE_ENV: 'test',
  ENABLE_EVAL_ENDPOINTS: 'true',
});
const jwt = { secret: randomBytes(32), expiresInSeconds: 300 };
const webhook = {
  secret: randomBytes(32).toString('base64url'),
  toleranceSeconds: 300,
};
const database = createDatabase(env.DATABASE_URL);
const { prisma } = database;
const redis = createRedis(env.REDIS_URL);
const locations = createLocationStore(
  redis.client,
  'tomato:smoke:' + randomUUID(),
);
const app = createApp({
  locations,
  postgres: database.check,
  redis: redis.check,
  auth: { prisma, jwt },
  webhook,
  enableEvalEndpoints: env.ENABLE_EVAL_ENDPOINTS,
});
const server = app.listen(0, '127.0.0.1');
const subjects = [];
try {
  await once(server, 'listening');
  await redis.connect();
  const base = 'http://127.0.0.1:' + server.address().port;
  async function call(path, status, { token, key, body, signature } = {}) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
        ...(signature && { 'X-Signature': signature }),
        ...(token && { Authorization: 'Bearer ' + token }),
      },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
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
    spec.paths['/api/orders']?.post &&
      spec.paths['/api/riders/{id}/location']?.post &&
      spec.paths['/api/riders/{id}/offers']?.get &&
      spec.paths['/api/riders/{id}/offers/{offerId}/accept']?.post &&
      spec.paths['/api/orders/{id}/track']?.get &&
      spec.paths['/api/support/ask']?.post &&
      spec.paths['/api/admin/delays']?.get &&
      spec.paths['/api/eval/actors']?.post &&
      spec.paths['/api/payments/webhook']?.post &&
      spec.paths['/api/orders/{id}']?.get &&
      spec.paths['/api/orders/{id}/status']?.post,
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
        riders: 2,
        restaurants: 1,
        customers: 2,
        rider_capacity: 2,
        near,
      },
    })
  ).json();
  for (const actor of [
    ...actors.customers,
    ...actors.restaurants,
    ...actors.riders,
  ]) {
    subjects.push((await verifyToken(actor.token, jwt)).sub);
  }
  const [owner, other] = actors.customers;
  const restaurant = actors.restaurants[0];
  const rider = actors.riders[0];
  const locationPath = '/api/riders/' + rider.id + '/location';
  const firstPing = await (
    await call(locationPath, 200, { token: rider.token, body: near })
  ).json();
  assert.equal(firstPing.rider_id, rider.id);
  assert.equal(firstPing.lat, near.lat);
  assert.equal(firstPing.lng, near.lng);
  const moved = { lat: near.lat + 0.001, lng: near.lng - 0.002 };
  const secondPing = await (
    await call(locationPath, 200, { token: rider.token, body: moved })
  ).json();
  assert.ok(
    Date.parse(secondPing.last_seen_at) >= Date.parse(firstPing.last_seen_at),
  );
  await call(locationPath, 403, { token: owner.token, body: near });
  await call(locationPath, 404, { token: actors.riders[1].token, body: near });
  const stored = await locations.getRiderLocation(rider.id);
  assert.equal(stored.riderId, rider.id);
  assert.ok(Math.abs(stored.lat - moved.lat) < 0.000005);
  assert.ok(Math.abs(stored.lng - moved.lng) < 0.000005);
  assert.equal(stored.lastSeenAt, Date.parse(secondPing.last_seen_at));
  const candidates = () =>
    findNearestEligibleRiders(prisma, locations, {
      center: near,
      radiusMetres: 1000,
      limit: 1,
    });
  assert.deepEqual(
    (await candidates()).map((r) => r.riderId),
    [rider.id],
  );
  await redis.client.zadd(
    locations.keys.lastSeen,
    stored.lastSeenAt - 60000,
    rider.id,
  );
  assert.deepEqual(await candidates(), []);
  assert.equal(await locations.cleanupStaleLocations(), 1);
  assert.equal(await locations.getRiderLocation(rider.id), null);
  await call(locationPath, 200, { token: rider.token, body: moved });
  assert.deepEqual(
    (await candidates()).map((r) => r.riderId),
    [rider.id],
  );
  console.log(
    'Rider selection, offline exclusion, cleanup and return verified',
  );
  console.log('Rider movement, ownership and heartbeat verified');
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
  assert.deepEqual(read, {
    ...placed,
    eta_minutes: null,
    eta_kind: 'unavailable',
    updated_at: read.updated_at,
  });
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

  async function transition(actor, status) {
    const res = await call(path + '/status', 200, {
      token: actor.token,
      body: { status },
    });
    const order = await res.json();
    assert.equal(order.id, placed.id);
    assert.equal(order.status, status);
    assert.equal(order.total, 450);
    assert.equal(order.payment_status, 'PAID');
    if (actor === restaurant) assert.ok(!('delivery_address' in order));
    console.log('Confirmed', status);
    return order;
  }
  const unpaid = await call(path + '/status', 409, {
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
  });
  assert.equal((await unpaid.json()).error.code, 'PAYMENT_REQUIRED');
  const orderId = placed.id;
  const body = Buffer.from(
    JSON.stringify({
      id: 'evt_' + randomUUID(),
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: placed.total },
    }) + '\n',
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', webhook.secret)
    .update(timestamp + '.')
    .update(body)
    .digest('hex');
  const notify = (status) =>
    call('/api/payments/webhook', status, {
      body,
      signature: 't=' + timestamp + ',v1=' + digest,
    });
  assert.deepEqual(await (await notify(200)).json(), {
    received: true,
    order_id: orderId,
    payment_status: 'PAID',
  });
  const paid = await (await call(path, 200, { token: owner.token })).json();
  assert.equal(paid.payment_status, 'PAID');
  assert.equal(paid.status, 'PLACED');
  const paymentState = () =>
    prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        payments: true,
        history: true,
        outboxEvents: true,
        assignment: true,
      },
    });
  const saved = await paymentState();
  assert.ok(saved.paidAt);
  assert.equal(saved.payments.length, 1);
  assert.deepEqual(saved.payments[0].processedAt, saved.paidAt);
  assert.equal(saved.history.length, 1);
  assert.equal(saved.outboxEvents.length, 0);
  assert.equal(saved.assignment, null);
  assert.equal(
    (await (await notify(409)).json()).error.code,
    'PAYMENT_EVENT_ALREADY_PROCESSED',
  );
  assert.deepEqual(await paymentState(), saved);
  await transition(restaurant, 'ACCEPTED');
  await transition(restaurant, 'READY');
  assert.equal(
    await prisma.dispatchOutbox.count({
      where: {
        orderId,
        eventType: 'ORDER_READY',
        status: 'PENDING',
        attempts: 0,
      },
    }),
    1,
  );
  assert.equal(await prisma.assignment.count({ where: { orderId } }), 0);
  const event = await prisma.dispatchOutbox.findFirstOrThrow({
    where: { orderId },
  });
  const dispatch = parseDispatchEnv({
    DISPATCH_PREFIX: 'tomato-smoke-' + randomUUID(),
    DISPATCH_POLL_MS: '100',
  });
  const observer = createDispatchQueue(env.REDIS_URL, dispatch);
  const stopDispatch = startDispatch(
    prisma,
    locations,
    env.REDIS_URL,
    dispatch,
    [orderId],
  );
  try {
    const deadline = Date.now() + 10000;
    for (;;) {
      const job = await observer.getJob(jobId(event.id));
      if (
        (await job?.getState()) === 'completed' &&
        (await prisma.dispatchOutbox.count({
          where: { id: event.id, status: 'PROCESSED' },
        }))
      )
        break;
      assert.ok(
        Date.now() < deadline,
        'Expected confirmed publication and a reserved offer',
      );
      await wait(50);
    }
    const pending = await prisma.riderOffer.findMany({
      where: { orderId, status: 'PENDING' },
    });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].riderId, rider.id);
    const path = '/api/riders/' + rider.id + '/offers';
    assert.deepEqual(
      await (await call(path, 200, { token: rider.token })).json(),
      { offers: [{ offer_id: pending[0].id, order_id: orderId }] },
    );
    await call(path, 404, { token: actors.riders[1].token });
    assert.equal(
      (await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } }))
        .reservedOfferCount,
      1,
    );
    assert.equal(await prisma.assignment.count({ where: { orderId } }), 0);
    console.log(
      'READY relayed, one offer reserved and visible only to its rider',
    );
  } finally {
    try {
      await stopDispatch();
      await observer.obliterate({ force: true });
    } finally {
      await observer.close();
    }
  }
  const riderId = rider.id;
  const pending = await prisma.riderOffer.findFirstOrThrow({
    where: { orderId, riderId, status: 'PENDING' },
  });
  const accept = '/api/riders/' + riderId + '/offers/' + pending.id + '/accept';
  const assigned = await (
    await call(accept, 200, { token: rider.token, body: {} })
  ).json();
  assert.equal(assigned.status, 'READY');
  assert.equal(assigned.id, orderId);
  await call(accept, 409, { token: rider.token, body: {} });
  const stream = await call(path + '/track', 200, { token: owner.token });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function nextEvent(type) {
    while (true) {
      const index = buffer.indexOf('\n\n');
      if (index < 0) {
        const chunk = await reader.read();
        assert.ok(!chunk.done);
        buffer += chunk.value;
        continue;
      }
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (frame.startsWith('event: ' + type + '\n'))
        return JSON.parse(frame.split('data: ')[1]);
    }
  }
  const snapshot = await nextEvent('snapshot');
  assert.equal(snapshot.rider_id, riderId);
  assert.ok(snapshot.eta_minutes > 0);
  await call(locationPath, 200, {
    token: rider.token,
    body: { lat: near.lat + 0.02, lng: near.lng },
  });
  const live = await nextEvent('location');
  assert.ok(live.eta_minutes > snapshot.eta_minutes);
  const support = await (
    await call('/api/support/ask', 200, {
      token: owner.token,
      body: { order_id: orderId, question: 'When will my order arrive?' },
    })
  ).json();
  assert.equal(support.source, 'fallback');
  assert.equal(support.eta_minutes, live.eta_minutes);
  assert.equal(support.assigned, true);
  await transition(rider, 'PICKED_UP');
  assert.equal((await nextEvent('status')).status, 'PICKED_UP');
  const delivered = await transition(rider, 'DELIVERED');
  assert.equal((await nextEvent('status')).eta_minutes, 0);
  assert.ok((await reader.read()).done);
  assert.equal(await prisma.assignment.count({ where: { orderId } }), 1);
  assert.equal(
    (await prisma.rider.findUniqueOrThrow({ where: { id: riderId } }))
      .reservedOfferCount,
    0,
  );
  const assignment = await prisma.assignment.findUniqueOrThrow({
    where: { orderId },
  });
  assert.equal(assignment.completedAt?.toISOString(), delivered.delivered_at);
  assert.equal(
    (await prisma.rider.findUniqueOrThrow({ where: { id: riderId } }))
      .activeOrderCount,
    0,
  );
  assert.deepEqual(
    await (await call(path, 200, { token: owner.token })).json(),
    { ...delivered, eta_minutes: 0, eta_kind: 'delivered' },
  );
  const retry = await call('/api/orders', 200, options);
  assert.equal(retry.headers.get('Idempotency-Replayed'), 'true');
  const current = await retry.json();
  assert.equal(current.id, orderId);
  assert.equal(current.status, 'DELIVERED');
  assert.equal(current.payment_status, 'PAID');
  assert.deepEqual((await paymentState()).payments, saved.payments);
  assert.equal(await prisma.order.count({ where }), 1);
  assert.equal(await prisma.orderItem.count({ where: { orderId } }), 2);
  assert.equal(await prisma.idempotencyRecord.count({ where }), 1);
  assert.equal(
    await prisma.orderStatusHistory.count({ where: { orderId } }),
    5,
  );
  assert.equal(await prisma.dispatchOutbox.count({ where: { orderId } }), 1);
  const separate = await (
    await call('/api/orders', 201, { ...options, key: randomUUID() })
  ).json();
  const cancellation = await call(
    '/api/orders/' + separate.id + '/status',
    200,
    {
      token: owner.token,
      body: { status: 'CANCELLED', reason: 'Change of plans' },
    },
  );
  const cancelled = await cancellation.json();
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.payment_status, 'PENDING');
  assert.equal(
    await prisma.orderStatusHistory.count({ where: { orderId: separate.id } }),
    2,
  );
  assert.equal(
    await prisma.dispatchOutbox.count({ where: { orderId: separate.id } }),
    0,
  );
  console.log('Delivered and replayed once, separate cancellation verified');
} finally {
  try {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (redis.client.status === 'ready') {
      const { geo, lastSeen } = locations.keys;
      await redis.client.del(geo, lastSeen);
      assert.equal(await redis.client.exists(geo, lastSeen), 0);
    }
    if (subjects.length) {
      const users = { in: subjects };
      const where = { customerId: users };
      await prisma.$transaction([
        prisma.paymentEvent.deleteMany({ where: { order: where } }),
        prisma.assignment.deleteMany({ where: { order: where } }),
        prisma.riderOffer.deleteMany({ where: { order: where } }),
        prisma.dispatchOutbox.deleteMany({ where: { order: where } }),
        prisma.idempotencyRecord.deleteMany({ where }),
        prisma.orderStatusHistory.deleteMany({ where: { order: where } }),
        prisma.orderItem.deleteMany({ where: { order: where } }),
        prisma.order.deleteMany({ where }),
        prisma.restaurant.deleteMany({ where: { userId: users } }),
        prisma.rider.deleteMany({ where: { userId: users } }),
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
