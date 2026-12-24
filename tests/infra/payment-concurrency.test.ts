import { expect, it, vi } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { payment, sign } from '../payment.helper.js';
import { paymentFixtures } from './payment.fixtures.js';
import { race } from './transaction-race.js';

const { scenario, prisma, events, send, secret } = paymentFixtures();

it.each([true, false])(
  'commits once for simultaneous payments with identical event ID = %s',
  async (same) => {
    const s = await scenario();
    const first = payment(s.id);
    const second = same ? first : payment(s.id);
    const raw = JSON.stringify(first);
    const header = sign(secret, raw);
    const results = await race(
      [prisma],
      [
        send(raw, header),
        same ? send(raw, header) : send(JSON.stringify(second)),
      ],
      0,
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)?.body).toMatchObject({
      error: {
        code: same ? 'PAYMENT_EVENT_ALREADY_PROCESSED' : 'ORDER_ALREADY_PAID',
      },
    });
    const row = await s.read();
    expect(row).toMatchObject({
      status: 'PLACED',
      paymentStatus: 'PAID',
      assignment: null,
      outboxEvents: [],
    });
    expect(row.paidAt).toBeInstanceOf(Date);
    const winner = results[0]?.status === 200 ? first : second;
    expect(await events(s.id)).toMatchObject([
      { providerEventId: winner.id, processedAt: row.paidAt },
    ]);
    expect(await s.history()).toHaveLength(1);
  },
  20000,
);

it.each(['insert', 'update', 'unrelated unique'])(
  'rolls back on %s failure',
  async (stage) => {
    const s = await scenario();
    const before = await s.read();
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
      await send(JSON.stringify(payment(s.id))).expect(500, {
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
