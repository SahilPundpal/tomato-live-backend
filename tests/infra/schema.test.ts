import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
const database = createDatabase(env.DATABASE_URL);

beforeAll(async () => {
  const rows = await database.prisma.$queryRaw<
    { name: string }[]
  >`SELECT current_database() AS name`;
  expect(rows).toEqual([{ name: 'tomato_live_test' }]);
  // The very first query went through Prisma. It should have used our pool.
  expect(database.pool.totalCount).toBe(1);
});

afterAll(async () => {
  await database.close();
  expect(database.pool.totalCount).toBe(0);
});

// SQL probes use one private transaction per case so even a failed assertion
// leaves no fixtures behind. Errors are checked by SQLSTATE and constraint name.
let db: PoolClient;
beforeEach(async () => {
  db = await database.pool.connect();
  await db.query('BEGIN');
  return async () => {
    try {
      await db.query('ROLLBACK');
    } finally {
      db.release();
    }
  };
});

async function rejected(
  operation: Promise<unknown>,
  code: '23505' | '23503' | '23514',
  constraint: string,
) {
  await expect(operation).rejects.toMatchObject({ code, constraint });
}

async function user(role = 'CUSTOMER') {
  const id = randomUUID();
  await db.query(
    "INSERT INTO users(id,name,email,role) VALUES ($1,'Test',$2,$3)",
    [id, id + '@example.test', role],
  );
  return id;
}

async function rider() {
  const id = randomUUID();
  await db.query('INSERT INTO riders(id,user_id) VALUES ($1,$2)', [
    id,
    await user('RIDER'),
  ]);
  return id;
}

async function order(customer?: string) {
  const restaurant = randomUUID();
  const id = randomUUID();
  await db.query(
    "INSERT INTO restaurants(id,user_id,name,latitude,longitude) VALUES ($1,$2,'Cafe',19,73)",
    [restaurant, await user('RESTAURANT')],
  );
  await db.query(
    "INSERT INTO orders(id,customer_id,restaurant_id,total,delivery_latitude,delivery_longitude,delivery_address) VALUES ($1,$2,$3,125.50,19,73,'Test')",
    [id, customer ?? (await user()), restaurant],
  );
  return id;
}

async function offer(orderId: string, riderId: string, status = 'PENDING') {
  const id = randomUUID();
  await db.query(
    `INSERT INTO rider_offers(id, order_id, rider_id, status, expires_at)
    VALUES ($1,$2,$3,$4,now() + interval '30 seconds')`,
    [id, orderId, riderId, status],
  );
  return id;
}

function assign(orderId: string, riderId: string, offerId: string) {
  return db.query(
    'INSERT INTO assignments(order_id,rider_id,offer_id) VALUES ($1,$2,$3)',
    [orderId, riderId, offerId],
  );
}

it('creates and reads a customer and related order through Prisma, then rolls back', async () => {
  const email = randomUUID() + '@example.test';
  const rollback = new Error('fixture rollback');
  await expect(
    database.prisma.$transaction(async (tx) => {
      const customer = await tx.user.create({
        data: { name: 'Customer', email },
      });
      expect(customer).toMatchObject({
        role: 'CUSTOMER',
        isActive: true,
        passwordHash: null,
      });
      const restaurant = await tx.restaurant.create({
        data: {
          name: 'Cafe',
          latitude: '19.123456',
          longitude: '73.123456',
          user: {
            create: {
              name: 'Owner',
              email: randomUUID() + '@example.test',
              role: 'RESTAURANT',
            },
          },
        },
        include: { user: true },
      });
      expect(restaurant.user.id).toBe(restaurant.userId);
      const placed = await tx.order.create({
        data: {
          customerId: customer.id,
          restaurantId: restaurant.id,
          deliveryLatitude: 19,
          deliveryLongitude: 73,
          deliveryAddress: 'Test',
          total: '125.50',
          items: { create: { name: 'Meal', quantity: 2, unitPrice: '62.75' } },
          history: { create: { toStatus: 'PLACED' } },
        },
        include: { items: true, history: true },
      });
      expect(placed).toMatchObject({
        status: 'PLACED',
        paymentStatus: 'PENDING',
      });
      expect(placed.total.toFixed(2)).toBe('125.50');
      expect(placed.items[0]?.unitPrice.toFixed(2)).toBe('62.75');
      expect(placed.history[0]).toMatchObject({
        fromStatus: null,
        changedByUserId: null,
      });
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  expect(
    await database.prisma.user.findUnique({ where: { email } }),
  ).toBeNull();
});

it('rejects duplicate email identities', async () => {
  const id = await user();
  await rejected(
    db.query("INSERT INTO users(name,email) VALUES ('Other',$1)", [
      id + '@example.test',
    ]),
    '23505',
    'users_email_key',
  );
});

it('rejects unnormalized email identities', async () => {
  await rejected(
    db.query("INSERT INTO users(name,email) VALUES ('Test',$1)", [
      randomUUID() + '@EXAMPLE.test',
    ]),
    '23514',
    'users_normalized_email',
  );
});

it('rejects a rider without a user', async () => {
  await rejected(
    db.query('INSERT INTO riders(user_id) VALUES ($1)', [randomUUID()]),
    '23503',
    'riders_user_id_fkey',
  );
});

it('rejects a restaurant without a user', async () => {
  await rejected(
    db.query(
      "INSERT INTO restaurants(user_id,name,latitude,longitude) VALUES ($1,'Cafe',0,0)",
      [randomUUID()],
    ),
    '23503',
    'restaurants_user_id_fkey',
  );
});

it.each([
  [91, 0, 'restaurants_latitude_range'],
  [0, -181, 'restaurants_longitude_range'],
] as const)(
  'rejects restaurant coordinates %s, %s',
  async (lat, lon, constraint) => {
    await rejected(
      db.query(
        "INSERT INTO restaurants(user_id,name,latitude,longitude) VALUES ($1,'Cafe',$2,$3)",
        [await user('RESTAURANT'), lat, lon],
      ),
      '23514',
      constraint,
    );
  },
);

it('links a rider to its user with two free slots and accepts one active and one reserved', async () => {
  const id = await rider();
  const result = await db.query(
    'SELECT role,capacity,active_order_count,reserved_offer_count FROM riders JOIN users ON users.id=riders.user_id WHERE riders.id=$1',
    [id],
  );
  expect(result.rows).toEqual([
    {
      role: 'RIDER',
      capacity: 2,
      active_order_count: 0,
      reserved_offer_count: 0,
    },
  ]);
  const update = await db.query(
    'UPDATE riders SET active_order_count=1,reserved_offer_count=1 WHERE id=$1',
    [id],
  );
  expect(update.rowCount).toBe(1);
});

it.each([
  [-1, 0, 0, 'riders_capacity_positive'],
  [0, 0, 0, 'riders_capacity_positive'],
  [2, -1, 0, 'riders_active_nonnegative'],
  [2, 0, -1, 'riders_reserved_nonnegative'],
  [2, 1, 2, 'riders_workload_limit'],
] as const)(
  'rejects capacity %i with %i active and %i reserved',
  async (capacity, active, reserved, constraint) => {
    await rejected(
      db.query(
        'UPDATE riders SET capacity=$1,active_order_count=$2,reserved_offer_count=$3 WHERE id=$4',
        [capacity, active, reserved, await rider()],
      ),
      '23514',
      constraint,
    );
  },
);

it.each([
  ['-1', 0, 0, 'orders_total_nonnegative'],
  ['NaN', 0, 0, 'orders_total_nonnegative'],
  ['1', -91, 0, 'orders_latitude_range'],
  ['1', 0, 181, 'orders_longitude_range'],
] as const)(
  'rejects order total %s or coordinates %s, %s',
  async (total, lat, lon, constraint) => {
    await rejected(
      db.query(
        'UPDATE orders SET total=$1,delivery_latitude=$2,delivery_longitude=$3 WHERE id=$4',
        [total, lat, lon, await order()],
      ),
      '23514',
      constraint,
    );
  },
);

it.each([
  [0, 1, 'order_items_quantity_range'],
  [-1, 1, 'order_items_quantity_range'],
  [1000, 1, 'order_items_quantity_range'],
  [1, -1, 'order_items_price_nonnegative'],
] as const)(
  'rejects item quantity %i or price %i',
  async (quantity, price, constraint) => {
    await rejected(
      db.query(
        "INSERT INTO order_items(order_id,name,quantity,unit_price) VALUES ($1,'Meal',$2,$3)",
        [await order(), quantity, price],
      ),
      '23514',
      constraint,
    );
  },
);

const payment =
  "INSERT INTO payment_events(order_id,provider_event_id,event_type,amount) VALUES ($1,$2,'paid',$3)";

it('deduplicates arbitrary provider event IDs across orders', async () => {
  const event = 'provider:event/' + randomUUID();
  await db.query(payment, [await order(), event, 10]);
  await rejected(
    db.query(payment, [await order(), event, 10]),
    '23505',
    'payment_events_provider_event_id_key',
  );
});

it('rejects a negative payment amount', async () => {
  await rejected(
    db.query(payment, [await order(), randomUUID(), -1]),
    '23514',
    'payment_events_amount_nonnegative',
  );
});

it('preserves expired offers and allows a new 30-second offer for a different rider', async () => {
  const id = await order();
  await offer(id, await rider(), 'EXPIRED');
  await offer(id, await rider(), 'EXPIRED');
  await offer(id, await rider());
  const rows = await db.query(
    "SELECT status FROM rider_offers WHERE order_id=$1 AND expires_at-offered_at=interval '30 seconds' ORDER BY status",
    [id],
  );
  expect(rows.rows).toEqual([
    { status: 'PENDING' },
    { status: 'EXPIRED' },
    { status: 'EXPIRED' },
  ]);
});

it.each(['PENDING', 'ACCEPTED'])(
  'prevents two %s offers on one order',
  async (status) => {
    const id = await order();
    await offer(id, await rider(), status);
    await rejected(
      offer(id, await rider(), status),
      '23505',
      'rider_offers_one_' + status.toLowerCase(),
    );
  },
);

it('rejects an expiry before the offer was made', async () => {
  await rejected(
    db.query(
      "INSERT INTO rider_offers(order_id,rider_id,expires_at) VALUES ($1,$2,now()-interval '1 second')",
      [await order(), await rider()],
    ),
    '23514',
    'rider_offers_expiry_after_offer',
  );
});

it('allows a rider to hold two assignments for distinct orders', async () => {
  const r = await rider();
  for (const id of [await order(), await order()]) {
    await assign(id, r, await offer(id, r, 'ACCEPTED'));
  }
  const active = await db.query(
    'SELECT id FROM assignments WHERE rider_id=$1 AND completed_at IS NULL',
    [r],
  );
  expect(active.rowCount).toBe(2);
});

it('rejects a second assignment on one order even with another offer', async () => {
  const id = await order();
  const first = await rider();
  const second = await rider();
  await assign(id, first, await offer(id, first, 'ACCEPTED'));
  await rejected(
    assign(id, second, await offer(id, second, 'EXPIRED')),
    '23505',
    'assignments_order_id_key',
  );
});

it('rejects reuse of an already assigned offer on a different order', async () => {
  const id = await order();
  const r = await rider();
  const accepted = await offer(id, r, 'ACCEPTED');
  await assign(id, r, accepted);
  await rejected(
    assign(await order(), r, accepted),
    '23505',
    'assignments_offer_id_key',
  );
});

it.each(['order', 'rider'])(
  'rejects a mismatched assignment %s even with valid individual IDs',
  async (mismatch) => {
    const id = await order();
    const r = await rider();
    const accepted = await offer(id, r, 'ACCEPTED');
    await rejected(
      assign(
        mismatch === 'order' ? await order() : id,
        mismatch === 'rider' ? await rider() : r,
        accepted,
      ),
      '23503',
      'assignments_offer_id_order_id_rider_id_fkey',
    );
  },
);

const record =
  'INSERT INTO idempotency_records(customer_id,key,request_hash,order_id) VALUES ($1,$2,$3,$4)';

it('allows the same key for different customers and rejects reuse by the original customer', async () => {
  const first = await user();
  const key = randomUUID();
  for (const customer of [first, await user()]) {
    await db.query(record, [
      customer,
      key,
      'a'.repeat(64),
      await order(customer),
    ]);
  }
  await rejected(
    db.query(record, [first, key, 'b'.repeat(64), await order(first)]),
    '23505',
    'idempotency_records_customer_id_key_key',
  );
});

it('rejects an idempotency record linked to another customer’s order', async () => {
  await rejected(
    db.query(record, [
      await user(),
      randomUUID(),
      'a'.repeat(64),
      await order(),
    ]),
    '23503',
    'idempotency_records_order_id_customer_id_fkey',
  );
});

it('rejects a support log for another customer’s order', async () => {
  await rejected(
    db.query(
      "INSERT INTO support_logs(order_id,customer_id,intent,response_source) VALUES ($1,$2,'OTHER','FALLBACK')",
      [await order(), await user()],
    ),
    '23503',
    'support_logs_order_id_customer_id_fkey',
  );
});

it('creates multiple independently claimable outbox events per order', async () => {
  const id = await order();
  const events = await db.query(
    "INSERT INTO dispatch_outbox(order_id,event_type) VALUES ($1,'READY'),($1,'REDISPATCH') RETURNING id,status,attempts",
    [id],
  );
  expect(events.rows).toMatchObject([
    { status: 'PENDING', attempts: 0 },
    { status: 'PENDING', attempts: 0 },
  ]);
  const claimed = await db.query(
    "UPDATE dispatch_outbox SET status='PROCESSING',lease_expires_at=now()+interval '30 seconds' WHERE order_id=$1",
    [id],
  );
  expect(claimed.rowCount).toBe(2);
});

it('rejects a negative outbox attempt count', async () => {
  await rejected(
    db.query(
      "INSERT INTO dispatch_outbox(order_id,event_type,attempts) VALUES ($1,'READY',-1)",
      [await order()],
    ),
    '23514',
    'outbox_attempts_nonnegative',
  );
});

it('requires a recovery lease on a processing event', async () => {
  await rejected(
    db.query(
      "INSERT INTO dispatch_outbox(order_id,event_type,status) VALUES ($1,'READY','PROCESSING')",
      [await order()],
    ),
    '23514',
    'outbox_processing_lease',
  );
});
