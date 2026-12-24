import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import {
  Prisma,
  type PrismaClient,
} from '../../src/generated/prisma/client.js';
import { issueToken } from '../../src/utils/jwt.js';
import { authFixtures } from './auth.fixtures.js';

const { app, account, prisma, jwt } = authFixtures();
const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
const customerIds: string[] = [];
async function customer() {
  const user = await account('CUSTOMER');
  customerIds.push(user.id);
  return { id: user.id, token: await issueToken(user, jwt) };
}
let owner: Awaited<ReturnType<typeof customer>>;
let restaurantId: string;
beforeEach(async () => {
  owner = await customer();
  const restaurant = await account('RESTAURANT');
  if (!restaurant.restaurant) throw new Error('Missing restaurant fixture');
  restaurantId = restaurant.restaurant.id;
});
afterEach(async () => {
  const where = { customerId: { in: customerIds } };
  await prisma.$transaction([
    prisma.idempotencyRecord.deleteMany({ where }),
    prisma.orderStatusHistory.deleteMany({ where: { order: where } }),
    prisma.orderItem.deleteMany({ where: { order: where } }),
    prisma.order.deleteMany({ where }),
  ]);
  customerIds.length = 0;
});

function body() {
  return {
    restaurant_id: restaurantId,
    items: [
      { name: 'Thali', quantity: 2, unit_price: 100.25 },
      { name: 'Chai', quantity: 1, unit_price: 15 },
    ],
    delivery_location: { lat: 21.2514, lng: 81.6296 },
    delivery_address: 'Main Gate',
  };
}
function send(key: string, server = app, who = owner, input = body()) {
  return request(server)
    .post('/api/orders')
    .set('Authorization', 'Bearer ' + who.token)
    .set('Idempotency-Key', key)
    .send(input);
}
const response = z.object({
  id: z.uuid(),
  status: z.literal('PLACED'),
  total: z.literal(215.5),
  created_at: z.iso.datetime(),
});
async function verifyRows(ids: string[], customers = customerIds) {
  const where = { customerId: { in: customers } };
  const rows = await prisma.order.findMany({
    where,
    include: {
      items: { orderBy: { id: 'asc' } },
      idempotencyRecords: true,
      history: true,
      outboxEvents: true,
      offers: true,
      payments: true,
    },
  });
  expect(rows.map((row) => row.id).sort()).toEqual([...ids].sort());
  for (const row of rows) {
    expect(row.total.toFixed(2)).toBe('215.50');
    expect(
      row.items.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        unit_price: i.unitPrice.toNumber(),
      })),
    ).toEqual(body().items);
    expect(row.idempotencyRecords).toMatchObject([
      { customerId: row.customerId, orderId: row.id },
    ]);
    expect(row.history).toMatchObject([
      { fromStatus: null, toStatus: 'PLACED', changedByUserId: row.customerId },
    ]);
    expect(row.outboxEvents).toHaveLength(0);
    expect(row.offers).toHaveLength(0);
    expect(row.payments).toHaveLength(0);
  }
  return rows;
}

// Every participant must open a real transaction before any participant can write.
// This forces all initial lookups to miss. No SQL or constraint result is simulated.
async function race(
  clients: PrismaClient[],
  calls: ReturnType<typeof send>[],
  expectedCollisions: number,
) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrivals = 0;
  const collisions: string[] = [];
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    release();
  }, 6000);
  const spies = clients.map((client) => {
    const transaction = client.$transaction.bind(client);
    return vi.spyOn(client, '$transaction').mockImplementation((run) =>
      transaction(async (tx) => {
        if (++arrivals === calls.length) {
          clearTimeout(deadline);
          release();
        }
        await gate;
        try {
          return await run(tx);
        } catch (error) {
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002'
          ) {
            const metadata = z
              .object({
                modelName: z.string(),
                driverAdapterError: z.object({
                  cause: z.object({ originalCode: z.literal('23505') }),
                }),
              })
              .safeParse(error.meta);
            if (metadata.success) collisions.push(metadata.data.modelName);
          }
          throw error;
        }
      }),
    );
  });
  try {
    const results = await Promise.all(calls);
    expect(timedOut).toBe(false);
    expect(arrivals).toBe(calls.length);
    expect(collisions).toEqual(
      Array.from({ length: expectedCollisions }, () => 'IdempotencyRecord'),
    );
    return results;
  } finally {
    clearTimeout(deadline);
    release();
    for (const spy of spies) spy.mockRestore();
  }
}

async function withInstance<T>(
  work: (server: typeof app, client: PrismaClient) => Promise<T>,
) {
  const db = createDatabase(env.DATABASE_URL);
  try {
    return await work(
      createApp({
        postgres: db.check,
        redis: () => Promise.resolve(),
        auth: { prisma: db.prisma, jwt },
      }),
      db.prisma,
    );
  } finally {
    await db.close();
    expect(db.pool.totalCount).toBe(0);
  }
}

it('resolves ten overlapping placements to one creation and nine replays', async () => {
  const key = randomUUID();
  const results = await race(
    [prisma],
    Array.from({ length: 10 }, () => send(key)),
    9,
  );
  expect(results.map((r) => r.status).sort()).toEqual([
    ...Array.from({ length: 9 }, () => 200),
    201,
  ]);
  const winner = results.find((r) => r.status === 201);
  const original = response.parse(winner?.body);
  for (const r of results) {
    expect(r.body).toEqual(winner?.body);
    expect(r.headers['idempotency-replayed']).toBe(
      r.status === 200 ? 'true' : undefined,
    );
  }
  await verifyRows([original.id]);
}, 20000);

it('returns a conflict for whichever different payload loses the race', async () => {
  const key = randomUUID();
  const inputs = [body(), { ...body(), delivery_address: 'South Gate' }];
  const results = await race(
    [prisma],
    inputs.map((input) => send(key, app, owner, input)),
    1,
  );
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  const winner = results.findIndex((r) => r.status === 201);
  const original = response.parse(results[winner]?.body);
  expect(results[1 - winner]?.body).toEqual({
    error: {
      code: 'IDEMPOTENCY_CONFLICT',
      message:
        'This idempotency key has already been used with a different request.',
    },
  });
  const [stored] = await verifyRows([original.id]);
  expect(stored?.deliveryAddress).toBe(inputs[winner]?.delivery_address);
  expect(results[winner]?.body).toMatchObject(inputs[winner] ?? {});
}, 20000);

it('isolates simultaneous customers using one key', async () => {
  const key = randomUUID();
  const people = [owner, await customer(), await customer()];
  const results = await race(
    [prisma],
    people.map((who) => send(key, app, who)),
    0,
  );
  expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
  const ids = results.map((r) => response.parse(r.body).id);
  expect(new Set(ids).size).toBe(3);
  const rows = await verifyRows(ids);
  for (const [index, who] of people.entries()) {
    expect(rows.find((row) => row.id === ids[index])?.customerId).toBe(who.id);
  }
}, 20000);

it('allows simultaneous orders under distinct keys at the same restaurant', async () => {
  const keys = Array.from({ length: 5 }, () => randomUUID());
  const results = await race(
    [prisma],
    keys.map((key) => send(key)),
    0,
  );
  expect(results.every((r) => r.status === 201)).toBe(true);
  const ids = results.map((r) => response.parse(r.body).id);
  expect(new Set(ids).size).toBe(keys.length);
  await verifyRows(ids);
}, 20000);

it('coordinates independent Express apps and pools through PostgreSQL', async () => {
  await withInstance(async (server, client) => {
    const key = randomUUID();
    const results = await race(
      [prisma, client],
      [send(key), send(key, server)],
      1,
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(results[0]?.body).toEqual(results[1]?.body);
    await verifyRows([response.parse(results[0]?.body).id]);
  });
}, 20000);

it('replays after closing the original pool and recreating the app and client', async () => {
  const key = randomUUID();
  const first = await withInstance(
    async (server) => (await send(key, server).expect(201)).body as unknown,
  );
  await withInstance(async (server) => {
    const retry = await send(key, server)
      .expect(200)
      .expect('Idempotency-Replayed', 'true');
    expect(retry.body).toEqual(first);
  });
  await verifyRows([response.parse(first).id]);
}, 20000);
