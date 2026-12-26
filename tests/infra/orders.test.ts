import { createHash, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Prisma } from '../../src/generated/prisma/client.js';
import { issueToken } from '../../src/utils/jwt.js';
import { authFixtures } from './auth.fixtures.js';

const { app, account, prisma, jwt } = authFixtures();
const path = '/api/orders';
const items = [
  { name: 'Paneer Butter Masala', quantity: 2, unit_price: 180 },
  { name: 'Butter Naan', quantity: 3, unit_price: 30 },
];
const order = z.strictObject({
  id: z.uuid(),
  status: z.literal('PLACED'),
  payment_status: z.literal('PENDING'),
  total: z.number(),
  restaurant_id: z.uuid(),
  items: z.array(
    z.strictObject({
      name: z.string(),
      quantity: z.number(),
      unit_price: z.number(),
    }),
  ),
  delivery_location: z.strictObject({ lat: z.number(), lng: z.number() }),
  delivery_address: z.string(),
  created_at: z.iso.datetime(),
});
const missing = {
  error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' },
};
const invalid = {
  error: { code: 'VALIDATION_ERROR', message: 'Invalid request data.' },
};
async function actor(role: Parameters<typeof account>[0]) {
  const user = await account(role);
  return { ...user, token: await issueToken(user, jwt) };
}
type Actor = Awaited<ReturnType<typeof actor>>;
let customer: Actor, restaurant: Actor;
const customerIds: string[] = [];
beforeEach(async () => {
  customer = await actor('CUSTOMER');
  customerIds.push(customer.id);
  restaurant = await actor('RESTAURANT');
});
afterEach(async () => {
  const where = { customerId: { in: customerIds } };
  const related = { order: where };
  await prisma.$transaction([
    prisma.assignment.deleteMany({ where: related }),
    prisma.riderOffer.deleteMany({ where: related }),
    prisma.idempotencyRecord.deleteMany({ where }),
    prisma.orderStatusHistory.deleteMany({ where: related }),
    prisma.orderItem.deleteMany({ where: related }),
    prisma.order.deleteMany({ where }),
  ]);
  customerIds.length = 0;
});
function input() {
  if (!restaurant.restaurant) throw new Error('Missing fixture profile');
  return {
    restaurant_id: restaurant.restaurant.id,
    items,
    delivery_location: { lat: 21.2514, lng: 81.6296 },
    delivery_address: 'NIT Raipur, Chhattisgarh',
  };
}
function post(token = customer.token, key: string = randomUUID()) {
  return request(app)
    .post(path)
    .set('Authorization', 'Bearer ' + token)
    .set('Idempotency-Key', key);
}
function get(id: string, who = customer) {
  return request(app)
    .get(path + '/' + id)
    .set('Authorization', 'Bearer ' + who.token);
}
async function place(body = input()) {
  const result = await post().send(body).expect(201);
  return order.parse(result.body);
}
async function updatedAt(id: string) {
  const stored = await prisma.order.findUniqueOrThrow({
    where: { id },
    select: { updatedAt: true },
  });
  return stored.updatedAt.toISOString();
}
async function expectNoWrites() {
  const where = { customerId: customer.id };
  expect(await prisma.order.count({ where })).toBe(0);
  expect(await prisma.idempotencyRecord.count({ where })).toBe(0);
  expect(
    await prisma.orderStatusHistory.count({
      where: { changedByUserId: customer.id },
    }),
  ).toBe(0);
  expect(await prisma.orderItem.count({ where: { order: where } })).toBe(0);
}

it('creates a customer order with persisted items, history and a scoped key', async () => {
  const key = randomUUID();
  const res = await post(customer.token, key).send(input()).expect(201);
  const result = order.parse(res.body);
  expect(result).toMatchObject({ ...input(), total: 450 });
  const stored = await prisma.order.findUniqueOrThrow({
    where: { id: result.id },
    include: {
      items: { orderBy: { id: 'asc' } },
      history: true,
      idempotencyRecords: true,
      offers: true,
      outboxEvents: true,
      payments: true,
      assignment: true,
    },
  });
  expect(stored).toMatchObject({
    customerId: customer.id,
    restaurantId: input().restaurant_id,
    status: 'PLACED',
    paymentStatus: 'PENDING',
    paidAt: null,
    history: [
      { fromStatus: null, toStatus: 'PLACED', changedByUserId: customer.id },
    ],
    idempotencyRecords: [{ customerId: customer.id, key, orderId: result.id }],
    offers: [],
    outboxEvents: [],
    payments: [],
    assignment: null,
  });
  expect(stored.idempotencyRecords[0]?.requestHash).toMatch(/^[a-f0-9]{64}$/);
  expect(stored.total.toFixed(2)).toBe('450.00');
  expect(stored.createdAt.toISOString()).toBe(result.created_at);
  expect(
    stored.items.map((row) => ({
      name: row.name,
      quantity: row.quantity,
      unit_price: row.unitPrice.toNumber(),
    })),
  ).toEqual(items);
  await get(result.id).expect(200, {
    ...result,
    eta_minutes: null,
    eta_kind: 'unavailable',
    updated_at: stored.updatedAt.toISOString(),
  });
});

it.each([
  [0, 0, -90, 180],
  [0.1, 0.3, 90, -180],
] as const)(
  'persists single-line price %s and boundary coordinates',
  async (price, total, lat, lng) => {
    const result = await place({
      ...input(),
      delivery_address: '  Campus  ',
      delivery_location: { lat, lng },
      items: [{ name: '  Dish  ', quantity: 3, unit_price: price }],
    });
    expect(result).toMatchObject({
      total,
      delivery_address: 'Campus',
      delivery_location: { lat, lng },
      items: [{ name: 'Dish', quantity: 3, unit_price: price }],
    });
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: result.id },
    });
    expect(row.total.toNumber()).toBe(total);
    await get(result.id).expect(200, {
      ...result,
      eta_minutes: null,
      eta_kind: 'unavailable',
      updated_at: row.updatedAt.toISOString(),
    });
  },
);
it('stores the exact maximum total and returns a JSON number', async () => {
  const result = await place({
    ...input(),
    items: [
      { name: 'Bulk', quantity: 999, unit_price: 9999999.99 },
      { name: 'Extra', quantity: 1, unit_price: 9999999.99 },
      { name: 'Small', quantity: 1, unit_price: 9.99 },
    ],
  });
  const row = await prisma.order.findUniqueOrThrow({
    where: { id: result.id },
  });
  expect(row.total.toFixed(2)).toBe('9999999999.99');
  expect(result.total).toBe(9999999999.99);
  await get(result.id).expect(200, {
    ...result,
    eta_minutes: null,
    eta_kind: 'unavailable',
    updated_at: row.updatedAt.toISOString(),
  });
});
it('rejects aggregate overflow before writing', async () => {
  await post()
    .send({
      ...input(),
      items: Array.from({ length: 2 }, () => ({
        name: 'Large',
        quantity: 999,
        unit_price: 9999999.99,
      })),
    })
    .expect(400, {
      error: {
        code: 'ORDER_TOTAL_OVERFLOW',
        message: 'Order total exceeds the supported limit.',
      },
    });
  await expectNoWrites();
});
it.each(['RIDER', 'RESTAURANT', 'ADMIN'] as const)(
  'denies placement to %s',
  async (role) => {
    const who = role === 'RESTAURANT' ? restaurant : await actor(role);
    await post(who.token).send(input()).expect(403);
    expect(await prisma.order.count({ where: { customerId: who.id } })).toBe(0);
  },
);
it('requires valid current credentials for placement and retrieval', async () => {
  await request(app)
    .post(path)
    .set('Idempotency-Key', randomUUID())
    .send(input())
    .expect(401);
  await request(app)
    .get(path + '/' + randomUUID())
    .expect(401);
  const expired = await issueToken(customer, { ...jwt, expiresInSeconds: -1 });
  await post(expired).send(input()).expect(401);
  await get(randomUUID(), { ...customer, token: expired }).expect(401);
  await prisma.user.update({
    where: { id: customer.id },
    data: { isActive: false },
  });
  for (const token of ['bad', customer.token]) {
    await post(token).send(input()).expect(401);
    await get(randomUUID(), { ...customer, token }).expect(401);
  }
  await expectNoWrites();
});
it('requires a restaurant profile ID', async () => {
  for (const restaurant_id of [randomUUID(), restaurant.id]) {
    await post()
      .send({ ...input(), restaurant_id })
      .expect(404, {
        error: {
          code: 'RESTAURANT_NOT_FOUND',
          message: 'Restaurant not found.',
        },
      });
  }
  await expectNoWrites();
});
it.each(['profile', 'account', 'role'])(
  'rejects unavailable restaurant %s',
  async (target) => {
    if (target === 'profile')
      await prisma.restaurant.update({
        where: { id: input().restaurant_id },
        data: { isActive: false },
      });
    else
      await prisma.user.update({
        where: { id: restaurant.id },
        data: target === 'account' ? { isActive: false } : { role: 'CUSTOMER' },
      });
    await post()
      .send(input())
      .expect(409, {
        error: {
          code: 'RESTAURANT_UNAVAILABLE',
          message: 'Restaurant unavailable.',
        },
      });
    await expectNoWrites();
  },
);

const item = { name: 'Dish', unit_price: 1, quantity: 1 };
it.each([
  ...[
    'customer_id',
    'customerId',
    'status',
    'payment_status',
    'paymentStatus',
    'total',
    'rider_id',
    'assignmentId',
    'createdAt',
    'id',
    'order_id',
    'extra',
  ].map((field) => ({ [field]: 1 })),
  ...[undefined, 'not-a-uuid', 123].map((restaurant_id) => ({ restaurant_id })),
  ...[
    undefined,
    null,
    {},
    [],
    Array.from({ length: 101 }, () => item),
    [null],
    [false],
  ].map((items) => ({ items })),
  ...[
    undefined,
    123,
    '',
    '   ',
    'a'.repeat(151),
    'bad\u0000name',
    '\tDish',
  ].map((name) => ({ items: [{ ...item, name }] })),
  ...[undefined, 0, -1, 0.5, 1000, '2'].map((quantity) => ({
    items: [{ ...item, quantity }],
  })),
  ...[undefined, null, '2', -1, 1.005, 10000000].map((unit_price) => ({
    items: [{ ...item, unit_price }],
  })),
  { items: [{ ...item, id: randomUUID() }] },
  ...[
    undefined,
    null,
    [],
    { lat: 0 },
    { lng: 0 },
    { lat: 91, lng: 0 },
    { lat: 0, lng: -181 },
    { lat: '0', lng: 1 },
    { lat: 1, lng: 0, extra: 2 },
  ].map((delivery_location) => ({ delivery_location })),
  ...[undefined, null, '', ' ', 'a'.repeat(501), 'line\nbreak'].map(
    (delivery_address) => ({ delivery_address }),
  ),
])(
  'rejects invalid or server-controlled field %# without writes',
  async (patch) => {
    await post()
      .send({ ...input(), ...patch })
      .expect(400, invalid);
    await expectNoWrites();
  },
);
it('rejects JSON literals that lose precision during parsing', async () => {
  for (const literal of ['180.00000000000000001', '1e-400', '1e400']) {
    await post()
      .type('json')
      .send(
        JSON.stringify(input()).replace(
          '"unit_price":180',
          '"unit_price":' + literal,
        ),
      )
      .expect(400, invalid);
  }
  await expectNoWrites();
});
it('rejects missing, blank, oversized and ambiguous keys', async () => {
  const send = () =>
    request(app)
      .post(path)
      .set('Authorization', 'Bearer ' + customer.token);
  await send()
    .send(input())
    .expect(400, {
      error: {
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Idempotency-Key is required.',
      },
    });
  for (const value of [
    '',
    '   ',
    'k'.repeat(129),
    'first, second',
    'a\tb',
    'café',
    ['one', 'two'],
  ]) {
    await send()
      .set({ 'Idempotency-Key': value })
      .send(input())
      .expect(400, {
        error: {
          code: 'INVALID_IDEMPOTENCY_KEY',
          message: 'Invalid Idempotency-Key.',
        },
      });
  }
  await expectNoWrites();
});
it('replays an identical request while allowing the same key for a different customer', async () => {
  const key = 'a key:01'.padEnd(128, 'x');
  const other = await actor('CUSTOMER');
  customerIds.push(other.id);
  const first = await post(customer.token, key).send(input()).expect(201);
  expect(first.headers).not.toHaveProperty('idempotency-replayed');
  const original = order.parse(first.body);
  await post(customer.token, key)
    .send(input())
    .expect(200, original)
    .expect('Idempotency-Replayed', 'true');
  await post(customer.token, key)
    .send({ ...input(), delivery_address: 'Another address' })
    .expect(409, {
      error: {
        code: 'IDEMPOTENCY_CONFLICT',
        message:
          'This idempotency key has already been used with a different request.',
      },
    });
  const where = { customerId: customer.id };
  expect(await prisma.order.count({ where })).toBe(1);
  expect(await prisma.orderItem.count({ where: { order: where } })).toBe(2);
  expect(
    await prisma.orderStatusHistory.count({ where: { order: where } }),
  ).toBe(1);
  expect(await prisma.idempotencyRecord.count({ where })).toBe(1);
  const second = await post(other.token, key)
    .set('X-Customer-Id', customer.id)
    .send(input())
    .expect(201);
  expect(order.parse(second.body).id).not.toBe(original.id);
  await get(original.id, other).expect(404, missing);
  expect(
    await prisma.idempotencyRecord.count({
      where: { key, customerId: { in: customerIds } },
    }),
  ).toBe(2);
});

it.each([
  ['items', '23514'],
  ['history', '23503'],
  ['unrelated unique constraint', '23505'],
] as const)(
  'rolls back on a real PostgreSQL failure in %s',
  async (stage, expectedSqlState) => {
    const transaction = prisma.$transaction.bind(prisma);
    let orderId: string | undefined;
    let databaseError: string | undefined;
    const spy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((run) =>
      transaction(async (tx) => {
        const insert = tx.orderItem.createMany.bind(tx.orderItem);
        vi.spyOn(tx.orderItem, 'createMany').mockImplementationOnce((args) => {
          if (!args) throw new Error('Missing item batch');
          const rows = [args.data].flat();
          orderId = rows[0]?.orderId;
          if (stage === 'items')
            return insert({
              data: rows.map((row) => ({ ...row, quantity: 0 })),
            });
          if (stage === 'unrelated unique constraint') {
            const id = randomUUID();
            return insert({ data: rows.map((row) => ({ ...row, id })) });
          }
          return insert(args);
        });
        if (stage === 'history') {
          const history = tx.orderStatusHistory.create.bind(
            tx.orderStatusHistory,
          );
          vi.spyOn(tx.orderStatusHistory, 'create').mockImplementationOnce(
            (args) => {
              if (!args.data.orderId) throw new Error('Missing order ID');
              return history({
                data: {
                  orderId: args.data.orderId,
                  toStatus: args.data.toStatus,
                  changedByUserId: randomUUID(),
                },
              });
            },
          );
        }
        try {
          return await run(tx);
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError) {
            const meta = z
              .object({
                driverAdapterError: z.object({
                  cause: z.object({ originalCode: z.string() }),
                }),
              })
              .safeParse(error.meta);
            databaseError = meta.data?.driverAdapterError.cause.originalCode;
          }
          throw error;
        }
      }),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const key = randomUUID();
    try {
      await post(customer.token, key)
        .send(input())
        .expect(500, {
          error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
        });
      if (!orderId) throw new Error('Item write was not attempted');
      expect(databaseError).toBe(expectedSqlState);
      await expectNoWrites();
      expect(await prisma.orderItem.count({ where: { orderId } })).toBe(0);
      expect(
        await prisma.orderStatusHistory.count({ where: { orderId } }),
      ).toBe(0);
      expect(await prisma.idempotencyRecord.count({ where: { orderId } })).toBe(
        0,
      );
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
    const retry = await post(customer.token, key).send(input()).expect(201);
    const saved = order.parse(retry.body);
    expect(
      await prisma.order.count({ where: { customerId: customer.id } }),
    ).toBe(1);
    expect(
      await prisma.idempotencyRecord.count({
        where: { customerId: customer.id, key, orderId: saved.id },
      }),
    ).toBe(1);
  },
);

it('replays normalized input, trims header padding and keeps key casing significant', async () => {
  const key = 'Case-' + randomUUID();
  const first = await post(customer.token, key).send(input()).expect(201);
  const original = order.parse(first.body);
  const normalized = {
    delivery_address: '  ' + input().delivery_address + ' ',
    delivery_location: { lng: 81.6296, lat: 21.2514 },
    items: items.map(({ name, quantity, unit_price }) => ({
      unit_price,
      quantity,
      name: ' ' + name + ' ',
    })),
    restaurant_id: input().restaurant_id.toUpperCase(),
  };
  await post(customer.token, '  ' + key + '  ')
    .type('json')
    .send(
      JSON.stringify(normalized).replace(
        '"unit_price":180',
        '"unit_price":180.00',
      ),
    )
    .expect(200, original);
  const distinct = await post(customer.token, key.toUpperCase())
    .send(input())
    .expect(201);
  expect(order.parse(distinct.body).id).not.toBe(original.id);
  expect(await prisma.order.count({ where: { customerId: customer.id } })).toBe(
    2,
  );
});

it('can replay a previous uppercase UUID fingerprint without modifying it', async () => {
  const key = randomUUID();
  const first = await post(customer.token, key).send(input()).expect(201);
  const legacy = {
    ...input(),
    restaurant_id: input().restaurant_id.toUpperCase(),
  };
  const requestHash = createHash('sha256')
    .update(JSON.stringify(legacy))
    .digest('hex');
  const where = { customerId_key: { customerId: customer.id, key } };
  await prisma.idempotencyRecord.update({ where, data: { requestHash } });
  await post(customer.token, key)
    .send(input())
    .expect(200, order.parse(first.body));
  expect(
    (await prisma.idempotencyRecord.findUniqueOrThrow({ where })).requestHash,
  ).toBe(requestHash);
});

it.each(['ACCEPTED', 'CANCELLED'] as const)(
  'replays existing %s orders after restaurant deactivation without writes',
  async (status) => {
    const key = randomUUID();
    const first = order.parse(
      (await post(customer.token, key).send(input()).expect(201)).body,
    );
    const where = { id: first.id };
    const stored = await prisma.order.update({
      where,
      data: {
        status,
        paymentStatus: 'PAID',
        paidAt: new Date(),
        history: {
          create: {
            fromStatus: 'PLACED',
            toStatus: status,
            changedByUserId: restaurant.id,
          },
        },
      },
    });
    await prisma.restaurant.update({
      where: { id: first.restaurant_id },
      data: { isActive: false },
    });
    await prisma.user.update({
      where: { id: restaurant.id },
      data: { isActive: false },
    });
    await post(customer.token, key)
      .send(input())
      .expect(200, { ...first, status, payment_status: 'PAID' })
      .expect('Idempotency-Replayed', 'true');
    await post(customer.token, key)
      .send({ ...input(), items: [...items].reverse() })
      .expect(409, {
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message:
            'This idempotency key has already been used with a different request.',
        },
      });
    expect(await prisma.order.findUniqueOrThrow({ where })).toEqual(stored);
    const orderId = first.id;
    expect(await prisma.orderStatusHistory.count({ where: { orderId } })).toBe(
      2,
    );
    expect(await prisma.dispatchOutbox.count({ where: { orderId } })).toBe(0);
    expect(await prisma.orderItem.count({ where: { orderId } })).toBe(2);
    expect(await prisma.idempotencyRecord.count({ where: { orderId } })).toBe(
      1,
    );
  },
);

it('still requires a valid customer, body and key for a replay', async () => {
  const key = randomUUID();
  await post(customer.token, key).send(input()).expect(201);
  await post(restaurant.token, key).send(input()).expect(403);
  await post('bad', key).send(input()).expect(401);
  await post(customer.token, key)
    .send({ ...input(), items: [] })
    .expect(400, invalid);
  await prisma.user.update({
    where: { id: customer.id },
    data: { isActive: false },
  });
  await post(customer.token, key).send(input()).expect(401);
});

it('fails closed on a missing winner, inconsistent order reference or lookup failure', async () => {
  const key = randomUUID();
  await post(customer.token, key).send(input()).expect(201);
  const other = await actor('CUSTOMER');
  customerIds.push(other.id);
  const foreign = order.parse(
    (await post(other.token, key).send(input()).expect(201)).body,
  );
  const record = await prisma.idempotencyRecord.findUniqueOrThrow({
    where: { customerId_key: { customerId: customer.id, key } },
  });
  const lookup = vi.spyOn(prisma.idempotencyRecord, 'findUnique');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const check = () =>
    post(customer.token, key)
      .send(input())
      .expect(500, {
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
  try {
    lookup.mockResolvedValueOnce({ ...record, orderId: foreign.id });
    await check();
    lookup.mockResolvedValueOnce({ ...record, orderId: randomUUID() });
    await check();
    lookup.mockRejectedValueOnce(new Error('lookup unavailable'));
    await check();
    // Let the real insert hit the existing constraint, then hide the winner.
    lookup.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await check();
    expect(lookup).toHaveBeenCalledTimes(5);
    expect(
      await prisma.order.count({ where: { customerId: customer.id } }),
    ).toBe(1);
  } finally {
    log.mockRestore();
    lookup.mockRestore();
  }
});

it('conceals missing and other customers’ orders and permits admins', async () => {
  const result = await place();
  await get('bad').expect(400, invalid);
  await get(randomUUID()).expect(404, missing);
  await get(result.id, await actor('CUSTOMER')).expect(404, missing);
  await get(result.id, await actor('ADMIN')).expect(200, {
    ...result,
    eta_minutes: null,
    eta_kind: 'unavailable',
    updated_at: await updatedAt(result.id),
  });
});
it('excludes the address for the active owning restaurant and denies others', async () => {
  const result = await place();
  const view = await get(result.id, restaurant).expect(200);
  expect(view.body).toEqual({
    ...result,
    delivery_address: undefined,
    eta_minutes: null,
    eta_kind: 'unavailable',
    updated_at: await updatedAt(result.id),
  });
  expect(view.body).not.toHaveProperty('delivery_address');
  await get(result.id, await actor('RESTAURANT')).expect(404, missing);
  await prisma.restaurant.update({
    where: { id: result.restaurant_id },
    data: { isActive: false },
  });
  await get(result.id, restaurant).expect(404, missing);
});
it('allows only the active assigned rider', async () => {
  const result = await place();
  const rider = await actor('RIDER');
  if (!rider.rider) throw new Error('Missing rider fixture');
  await get(result.id, rider).expect(404, missing);
  const relation = { orderId: result.id, riderId: rider.rider.id };
  const offer = await prisma.riderOffer.create({
    data: {
      ...relation,
      status: 'ACCEPTED',
      expiresAt: new Date(Date.now() + 60000),
    },
  });
  await get(result.id, rider).expect(404, missing);
  await prisma.assignment.create({ data: { ...relation, offerId: offer.id } });
  await get(result.id, rider).expect(200, {
    ...result,
    eta_minutes: null,
    eta_kind: 'unavailable',
    updated_at: await updatedAt(result.id),
  });
  await get(result.id, await actor('RIDER')).expect(404, missing);
  await prisma.rider.update({
    where: { id: rider.rider.id },
    data: { isActive: false },
  });
  await get(result.id, rider).expect(404, missing);
});
