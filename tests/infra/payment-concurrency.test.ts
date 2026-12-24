import { expect, it, vi } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { nowSeconds, payment, sign } from '../payment.helper.js';
import { paymentFixtures } from './payment.fixtures.js';
import { orderedRace, race } from './transaction-race.js';

const { scenario, prisma, events, send, secret, change, withInstance } =
  paymentFixtures();

type Scenario = Awaited<ReturnType<typeof scenario>>;
const replayError = {
  error: {
    code: 'PAYMENT_EVENT_ALREADY_PROCESSED',
    message: 'This payment event has already been processed.',
  },
};

async function verifyPayment(s: Scenario, providerEventId: string) {
  const row = await s.read();
  expect(row).toMatchObject({
    paymentStatus: 'PAID',
    assignment: null,
    outboxEvents: [],
  });
  expect(row.paidAt).toBeInstanceOf(Date);
  const rows = await events(s.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    providerEventId,
    orderId: s.id,
    eventType: 'payment.succeeded',
    createdAt: row.paidAt,
    processedAt: row.paidAt,
  });
  expect(rows[0]?.amount.equals(row.total)).toBe(true);
  return row;
}

it.each([
  [true, 2],
  [false, 2],
  [true, 10],
] as const)(
  'commits once for identical event ID = %s across %i simultaneous payments',
  async (same, count) => {
    const s = await scenario();
    const before = await s.read();
    const history = await s.history();
    const first = payment(s.id);
    const second = same ? first : payment(s.id);
    const raw = JSON.stringify(first);
    const header = sign(secret, raw);
    const results = await race(
      [prisma],
      Array.from({ length: count }, (_, i) =>
        same || i === 0 ? send(raw, header) : send(JSON.stringify(second)),
      ),
      0,
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const conflicts = results.filter((r) => r.status === 409);
    expect(conflicts).toHaveLength(count - 1);
    for (const r of conflicts) {
      if (same) expect(r.body).toEqual(replayError);
      else
        expect(r.body).toMatchObject({ error: { code: 'ORDER_ALREADY_PAID' } });
    }
    const winner = results[0]?.status === 200 ? first : second;
    const row = await verifyPayment(s, winner.id);
    expect(row.status).toBe('PLACED');
    expect(row.paidAt).toEqual(row.updatedAt);
    expect(row.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(history).toHaveLength(1);
    expect(await s.history()).toEqual(history);
  },
  20000,
);

it.each(['insert', 'update', 'unrelated unique'])(
  'rolls back on %s failure',
  async (stage) => {
    const s = await scenario();
    const before = await s.read();
    const history = await s.history();
    const event = payment(s.id);
    const raw = JSON.stringify(event);
    const transaction = prisma.$transaction.bind(prisma);
    const fault =
      stage === 'unrelated unique'
        ? new Prisma.PrismaClientKnownRequestError('test failure', {
            code: 'P2002',
            clientVersion: Prisma.prismaVersion.client,
            meta: {
              modelName: 'PaymentEvent',
              driverAdapterError: {
                cause: {
                  originalCode: '23505',
                  constraint: { fields: ['id'] },
                },
              },
            },
          })
        : new Error('injected payment failure');
    let observed = false;
    let inserted = 0;
    const spy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((run) =>
      transaction(async (tx) => {
        if (stage === 'update')
          vi.spyOn(tx.order, 'update').mockRejectedValueOnce(fault);
        else vi.spyOn(tx.paymentEvent, 'create').mockRejectedValueOnce(fault);
        try {
          return await run(tx);
        } catch (error) {
          observed = error === fault;
          inserted = await tx.paymentEvent.count({ where: { orderId: s.id } });
          throw error;
        }
      }),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await send(raw).expect(500, {
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
      expect(observed).toBe(true);
      expect(inserted).toBe(stage === 'update' ? 1 : 0);
      expect(await s.read()).toEqual(before);
      expect(await events(s.id)).toEqual([]);
      expect(await s.history()).toHaveLength(1);
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
    if (stage === 'update') {
      await send(raw).expect(200);
      expect((await verifyPayment(s, event.id)).status).toBe('PLACED');
      expect(await s.history()).toEqual(history);
    }
  },
);

it('maps a real provider-key collision after a missed lookup to a safe conflict', async () => {
  const first = await scenario();
  const second = await scenario();
  const event = payment(first.id);
  await send(JSON.stringify(event)).expect(200);
  const paid = await first.read();
  const before = await second.read();
  const transaction = prisma.$transaction.bind(prisma);
  let collision = false;
  const spy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((run) =>
    transaction(async (tx) => {
      // Simulate a stale lookup across orders. The actual insert hits PostgreSQL uniqueness.
      vi.spyOn(tx.paymentEvent, 'findUnique').mockResolvedValueOnce(null);
      try {
        return await run(tx);
      } catch (error) {
        collision =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002';
        throw error;
      }
    }),
  );
  try {
    const resp = await send(
      JSON.stringify(payment(second.id, 450, event.id)),
    ).expect(409);
    expect(resp.body).toMatchObject({
      error: { code: 'PAYMENT_EVENT_ALREADY_PROCESSED' },
    });
    expect(collision).toBe(true);
    expect(await first.read()).toEqual(paid);
    expect(await events(first.id)).toHaveLength(1);
    expect(await second.read()).toEqual(before);
    expect(await events(second.id)).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});

it('commits a shared provider ID on only one of two different orders', async () => {
  const a = await scenario();
  const b = await scenario(100);
  const beforeA = await a.read();
  const beforeB = await b.read();
  const event = payment(a.id);
  const [left, right] = await race(
    [prisma],
    [
      send(JSON.stringify(event)),
      send(JSON.stringify(payment(b.id, 300, event.id))),
    ],
    'shared provider ID',
  );
  expect([left?.status, right?.status].sort()).toEqual([200, 409]);
  const [winner, loser, original] =
    left?.status === 200 ? [a, b, beforeB] : [b, a, beforeA];
  expect((left?.status === 409 ? left : right)?.body).toEqual(replayError);
  expect((await verifyPayment(winner, event.id)).status).toBe('PLACED');
  expect(
    await prisma.paymentEvent.count({ where: { providerEventId: event.id } }),
  ).toBe(1);
  expect(await loser.read()).toEqual(original);
  expect(original).toMatchObject({
    paymentStatus: 'PENDING',
    paidAt: null,
    status: 'PLACED',
  });
  expect(await events(loser.id)).toEqual([]);
  for (const order of [winner, loser])
    expect(await order.history()).toHaveLength(1);
}, 20000);

it.each([true, false])(
  'serializes customer cancellation with payment first = %s',
  async (paymentFirst) => {
    const s = await scenario();
    const event = payment(s.id);
    const raw = JSON.stringify(event);
    const notification = send(raw);
    const cancel = change(s.id, s.customer.token, 'CANCELLED');
    const [first, second] = paymentFirst
      ? await orderedRace(notification, cancel)
      : await orderedRace(cancel, notification);
    const [webhook, cancellation] = paymentFirst
      ? [first, second]
      : [second, first];
    expect(cancellation.status).toBe(200);
    expect(cancellation.body).toMatchObject({
      status: 'CANCELLED',
      payment_status: paymentFirst ? 'PAID' : 'PENDING',
    });
    const final = await s.read();
    expect(final).toMatchObject({
      status: 'CANCELLED',
      cancelledAt: final.updatedAt,
      assignment: null,
      outboxEvents: [],
    });
    expect(await s.history()).toMatchObject([
      { fromStatus: null, toStatus: 'PLACED' },
      {
        fromStatus: 'PLACED',
        toStatus: 'CANCELLED',
        changedByUserId: s.customer.id,
        createdAt: final.cancelledAt,
      },
    ]);
    if (paymentFirst) {
      expect(webhook.status).toBe(200);
      const paid = await verifyPayment(s, event.id);
      expect(paid.paidAt?.getTime()).toBeLessThan(final.updatedAt.getTime());
    } else {
      expect(webhook.status).toBe(409);
      expect(webhook.body).toMatchObject({
        error: { code: 'PAYMENT_NOT_ALLOWED' },
      });
      expect(final).toMatchObject({ paymentStatus: 'PENDING', paidAt: null });
      await send(raw).expect(409);
      expect(await s.read()).toEqual(final);
      expect(await events(s.id)).toEqual([]);
    }
  },
  20000,
);

it.each([true, false])(
  'serializes restaurant acceptance with payment first = %s',
  async (paymentFirst) => {
    const s = await scenario();
    const event = payment(s.id);
    const notification = send(JSON.stringify(event));
    const accept = () => change(s.id, s.restaurant.token, 'ACCEPTED');
    const [first, second] = paymentFirst
      ? await orderedRace(notification, accept())
      : await orderedRace(accept(), notification);
    const [webhook, acceptance] = paymentFirst
      ? [first, second]
      : [second, first];
    expect(webhook.status).toBe(200);
    if (paymentFirst) {
      expect(acceptance.status).toBe(200);
      expect(acceptance.body).toMatchObject({
        status: 'ACCEPTED',
        payment_status: 'PAID',
      });
    } else {
      expect(acceptance.status).toBe(409);
      expect(acceptance.body).toMatchObject({
        error: { code: 'PAYMENT_REQUIRED' },
      });
      expect(await s.history()).toHaveLength(1);
      expect(await s.read()).toMatchObject({
        status: 'PLACED',
        paymentStatus: 'PAID',
        acceptedAt: null,
      });
      await accept().expect(200);
    }
    const final = await verifyPayment(s, event.id);
    expect(final).toMatchObject({
      status: 'ACCEPTED',
      acceptedAt: final.updatedAt,
    });
    expect(final.paidAt?.getTime()).toBeLessThan(final.updatedAt.getTime());
    expect(await s.history()).toMatchObject([
      { fromStatus: null, toStatus: 'PLACED' },
      {
        fromStatus: 'PLACED',
        toStatus: 'ACCEPTED',
        changedByUserId: s.restaurant.id,
        createdAt: final.acceptedAt,
      },
    ]);
  },
  20000,
);

it('rejects a newly signed replay after closing and recreating the webhook app and pool', async () => {
  const s = await scenario();
  const event = payment(s.id);
  const raw = JSON.stringify(event);
  const earlier = String(nowSeconds() - 10);
  await withInstance(async (server) => {
    await send(raw, sign(secret, raw, earlier), server).expect(200);
  });
  const paid = await verifyPayment(s, event.id);
  const original = await events(s.id);
  await withInstance(async (server) => {
    const fresh = String(nowSeconds());
    expect(fresh).not.toBe(earlier);
    await send(raw, sign(secret, raw, fresh), server).expect(409, replayError);
  });
  expect(await s.read()).toEqual(paid);
  expect(await events(s.id)).toEqual(original);
  expect(await s.history()).toHaveLength(1);
}, 20000);

it('commits one payment through two Express apps with separate PostgreSQL pools', async () => {
  const s = await scenario();
  const event = payment(s.id);
  const raw = JSON.stringify(event);
  const header = sign(secret, raw);
  await withInstance(async (server, client) => {
    const responses = await race(
      [prisma, client],
      [send(raw, header), send(raw, header, server)],
      0,
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(responses.find((r) => r.status === 409)?.body).toEqual(replayError);
  });
  expect((await verifyPayment(s, event.id)).status).toBe('PLACED');
  expect(await s.history()).toHaveLength(1);
}, 20000);
