import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { issueToken } from '../../src/utils/jwt.js';
import { statusFixtures } from './status.fixtures.js';

const { app, prisma, jwt, actor, change, scenario } = statusFixtures();
const invalid = {
  error: {
    code: 'INVALID_ORDER_TRANSITION',
    message: 'The requested order status transition is not allowed.',
  },
};
const payment = {
  error: {
    code: 'PAYMENT_REQUIRED',
    message: 'The order must be paid before acceptance.',
  },
};
const hidden = {
  error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' },
};

it('requires payment before acceptance and records the restaurant user', async () => {
  const s = await scenario();
  const original = await s.read();
  await change(s.id, s.restaurant.token, 'ACCEPTED')
    .set('X-Payment-Status', 'PAID')
    .query({ paid: true })
    .expect(409, payment);
  expect(await s.read()).toEqual(original);
  const paid = await s.pay();
  const result = await change(s.id, s.restaurant.token, 'ACCEPTED').expect(200);
  const stored = await s.read();
  expect(stored).toMatchObject({
    status: 'ACCEPTED',
    paymentStatus: 'PAID',
    paidAt: paid.paidAt,
    acceptedAt: stored.updatedAt,
    createdAt: original.createdAt,
    readyAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    cancelledAt: null,
    outboxEvents: [],
  });
  expect(result.body).toMatchObject({
    id: s.id,
    status: 'ACCEPTED',
    total: 450,
    payment_status: 'PAID',
    accepted_at: stored.updatedAt.toISOString(),
    updated_at: stored.updatedAt.toISOString(),
  });
  expect(result.body).not.toHaveProperty('delivery_address');
  expect(await s.history()).toMatchObject([
    { fromStatus: null, toStatus: 'PLACED', changedByUserId: s.customer.id },
    {
      fromStatus: 'PLACED',
      toStatus: 'ACCEPTED',
      changedByUserId: s.restaurant.id,
      createdAt: stored.acceptedAt,
    },
  ]);
  await change(s.id, s.restaurant.token, 'ACCEPTED').expect(409, invalid);
  expect(await s.read()).toEqual(stored);
  expect(await s.history()).toHaveLength(2);
});
it('lets the customer cancel a placed order without a reason', async () => {
  const s = await scenario();
  await change(s.id, s.customer.token, 'CANCELLED').expect(200);
  expect(await s.read()).toMatchObject({
    status: 'CANCELLED',
    paymentStatus: 'PENDING',
    cancellationReason: null,
    outboxEvents: [],
  });
});

it('authenticates before accepting status input and rejects forged fields', async () => {
  const s = await scenario();
  const path = '/api/orders/' + s.id + '/status';
  await request(app).post(path).send({ status: 'ACCEPTED' }).expect(401);
  await change(s.id, 'invalid', 'ACCEPTED').expect(401);
  await change(
    s.id,
    await issueToken(s.restaurant, { ...jwt, expiresInSeconds: -1 }),
    'ACCEPTED',
  ).expect(401);
  await change('bad', s.restaurant.token, 'ACCEPTED').expect(400);
  await change(randomUUID(), s.restaurant.token, 'ACCEPTED').expect(
    404,
    hidden,
  );
  for (const data of [
    {},
    { status: 'UNKNOWN' },
    { status: 'accepted' },
    { status: 1 },
    { status: null },
    [],
    { status: 'READY', reason: 'wrong' },
    { status: 'CANCELLED', reason: '  ' },
    ...[
      'customer_id',
      'restaurant_id',
      'rider_id',
      'payment_status',
      'paymentStatus',
      'acceptedAt',
      'readyAt',
      'paidAt',
      'deliveredAt',
      'changedByUserId',
      'total',
      'role',
      'admin',
    ].map((key) => ({ status: 'ACCEPTED', [key]: 'PAID' })),
  ]) {
    await request(app)
      .post(path)
      .set('Authorization', 'Bearer ' + s.restaurant.token)
      .send(data)
      .expect(400, {
        error: { code: 'VALIDATION_ERROR', message: 'Invalid request data.' },
      });
  }
  expect(await s.history()).toHaveLength(1);
  expect((await s.read()).status).toBe('PLACED');
});
it.each(['FAILED', 'REFUNDED', 'PENDING'] as const)(
  'blocks %s payment even at zero total',
  async (paymentStatus) => {
    const s = await scenario(0);
    await prisma.order.update({ where: s.where, data: { paymentStatus } });
    await change(s.id, s.restaurant.token, 'ACCEPTED').expect(409, payment);
    expect(await s.history()).toHaveLength(1);
  },
);
it('denies disallowed roles before looking up private state', async () => {
  const s = await scenario();
  const admin = await actor('ADMIN');
  for (const who of [s.customer, s.restaurant, s.rider, admin]) {
    const targets =
      who === s.restaurant
        ? ['PICKED_UP', 'DELIVERED']
        : who === s.rider
          ? ['ACCEPTED', 'READY', 'CANCELLED']
          : ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
    for (const target of targets)
      await change(s.id, who.token, target).expect(403);
  }
  for (const status of ['ACCEPTED', 'READY', 'CANCELLED']) {
    await change(s.id, (await actor('RESTAURANT')).token, status).expect(
      404,
      hidden,
    );
  }
  await change(s.id, (await actor('CUSTOMER')).token, 'CANCELLED').expect(
    404,
    hidden,
  );
  await prisma.restaurant.update({
    where: { id: s.restaurantId },
    data: { isActive: false },
  });
  await change(s.id, s.restaurant.token, 'ACCEPTED').expect(404, hidden);
  expect(await s.history()).toHaveLength(1);
});
it('cannot skip acceptance and schedules one durable event only when READY', async () => {
  const s = await scenario();
  await change(s.id, s.restaurant.token, 'READY').expect(409, invalid);
  expect((await s.read()).outboxEvents).toHaveLength(0);
  await s.advance('ACCEPTED');
  const previous = await s.read();
  await change(s.id, s.restaurant.token, 'READY').expect(200);
  const stored = await s.read();
  expect(stored).toMatchObject({
    status: 'READY',
    acceptedAt: previous.acceptedAt,
    readyAt: stored.updatedAt,
    assignment: null,
    pickedUpAt: null,
    deliveredAt: null,
    outboxEvents: [
      {
        orderId: s.id,
        eventType: 'ORDER_READY',
        status: 'PENDING',
        attempts: 0,
        leaseExpiresAt: null,
        processedAt: null,
      },
    ],
  });
  expect(await prisma.riderOffer.count({ where: { orderId: s.id } })).toBe(0);
  await change(s.id, s.restaurant.token, 'READY').expect(409, invalid);
  await change(s.id, s.restaurant.token, 'CANCELLED').expect(409, invalid);
  await change(s.id, s.restaurant.token, 'PLACED').expect(409, invalid);
  expect(await s.read()).toEqual(stored);
  expect(await s.history()).toHaveLength(3);
});
it('requires the owning active rider and a confirmed, incomplete assignment', async () => {
  const s = await scenario();
  await s.advance('READY');
  const attempt = () => change(s.id, s.rider.token, 'PICKED_UP');
  await attempt().expect(404, hidden);
  const pending = await prisma.riderOffer.create({
    data: {
      orderId: s.id,
      riderId: s.riderId,
      expiresAt: new Date(Date.now() + 30000),
    },
  });
  await attempt().expect(404, hidden);
  await prisma.riderOffer.update({
    where: { id: pending.id },
    data: { status: 'EXPIRED' },
  });
  const offer = await s.assign();
  for (const status of [
    'PENDING',
    'REJECTED',
    'EXPIRED',
    'CANCELLED',
  ] as const) {
    await prisma.riderOffer.update({
      where: { id: offer.id },
      data: { status },
    });
    await attempt().expect(404, hidden);
  }
  await prisma.riderOffer.update({
    where: { id: offer.id },
    data: { status: 'ACCEPTED' },
  });
  await change(s.id, (await actor('RIDER')).token, 'PICKED_UP').expect(
    404,
    hidden,
  );
  await change(s.id, s.rider.token, 'DELIVERED').expect(409, invalid);
  await prisma.rider.update({
    where: { id: s.riderId },
    data: { isActive: false },
  });
  await attempt().expect(404, hidden);
  await prisma.rider.update({
    where: { id: s.riderId },
    data: { isActive: true },
  });
  await prisma.assignment.update({
    where: { orderId: s.id },
    data: { completedAt: new Date() },
  });
  await attempt().expect(404, hidden);
  expect((await s.read()).status).toBe('READY');
  expect(await s.history()).toHaveLength(3);
});
it('preserves history and payment, releases one active slot, and replays current state', async () => {
  const s = await scenario();
  await s.advance('ASSIGNED');
  await prisma.rider.update({
    where: { id: s.riderId },
    data: { reservedOfferCount: 1 },
  });
  const ready = await s.read();
  const before = await s.workload();
  await change(s.id, s.rider.token, 'PICKED_UP').expect(200);
  expect(await s.workload()).toEqual(before);
  await change(s.id, s.restaurant.token, 'CANCELLED').expect(409, invalid);
  await change(s.id, (await actor('RIDER')).token, 'DELIVERED').expect(
    404,
    hidden,
  );
  const result = await change(s.id, s.rider.token, 'DELIVERED').expect(200);
  const row = await s.read();
  expect(row).toMatchObject({
    status: 'DELIVERED',
    deliveredAt: row.updatedAt,
    assignment: { completedAt: row.updatedAt },
    createdAt: ready.createdAt,
    paidAt: ready.paidAt,
    paymentStatus: 'PAID',
  });
  expect(await s.workload()).toMatchObject({
    activeOrderCount: 0,
    reservedOfferCount: 1,
  });
  expect(result.body).toMatchObject({
    id: s.id,
    status: 'DELIVERED',
    total: 450,
    accepted_at: row.acceptedAt?.toISOString(),
    ready_at: row.readyAt?.toISOString(),
    picked_up_at: row.pickedUpAt?.toISOString(),
    delivered_at: row.updatedAt.toISOString(),
  });
  await change(s.id, s.rider.token, 'DELIVERED').expect(409, invalid);
  await change(s.id, (await actor('ADMIN')).token, 'CANCELLED').expect(
    409,
    invalid,
  );
  await request(app)
    .get('/api/orders/' + s.id)
    .set('Authorization', 'Bearer ' + s.customer.token)
    .expect(200, { ...result.body, eta_minutes: 0, eta_kind: 'delivered' });
  const replay = await s
    .place()
    .expect(200)
    .expect('Idempotency-Replayed', 'true');
  expect(replay.body).toMatchObject({
    id: s.id,
    status: 'DELIVERED',
    payment_status: 'PAID',
    delivered_at: row.updatedAt.toISOString(),
  });
  const entries = await s.history();
  expect(
    entries.map((h) => [
      h.fromStatus,
      h.toStatus,
      h.changedByUserId,
      h.createdAt,
    ]),
  ).toEqual([
    [null, 'PLACED', s.customer.id, row.createdAt],
    ['PLACED', 'ACCEPTED', s.restaurant.id, row.acceptedAt],
    ['ACCEPTED', 'READY', s.restaurant.id, row.readyAt],
    ['READY', 'PICKED_UP', s.rider.id, row.pickedUpAt],
    ['PICKED_UP', 'DELIVERED', s.rider.id, row.deliveredAt],
  ]);
  expect(await s.read()).toEqual(row);
  expect(await s.workload()).toMatchObject({
    activeOrderCount: 0,
    reservedOfferCount: 1,
  });
});
it.each([0, 2])(
  'refuses inconsistent workload %i without partial delivery',
  async (activeOrderCount) => {
    const s = await scenario();
    await s.advance('PICKED_UP');
    await prisma.rider.update({
      where: { id: s.riderId },
      data: { activeOrderCount },
    });
    const before = await s.read();
    await change(s.id, s.rider.token, 'DELIVERED').expect(409);
    expect(await s.read()).toEqual(before);
    expect((await s.workload()).activeOrderCount).toBe(activeOrderCount);
    expect(await s.history()).toHaveLength(4);
  },
);
it.each([
  ['RESTAURANT', 'PLACED'],
  ['RESTAURANT', 'ACCEPTED'],
  ['ADMIN', 'PLACED'],
  ['ADMIN', 'ACCEPTED'],
] as const)(
  'permits %s cancellation of %s without refund',
  async (role, from) => {
    const s = await scenario();
    const who = role === 'ADMIN' ? await actor('ADMIN') : s.restaurant;
    if (from === 'ACCEPTED') {
      await s.advance('ACCEPTED');
      await change(s.id, s.customer.token, 'CANCELLED').expect(409, invalid);
    } else await s.pay();
    const previous = await s.read();
    const res = await request(app)
      .post('/api/orders/' + s.id + '/status')
      .set('Authorization', 'Bearer ' + who.token)
      .send({ status: 'CANCELLED', reason: '  Cannot fulfil  ' })
      .expect(200);
    const cancelled = await s.read();
    expect(res.body).toMatchObject({
      status: 'CANCELLED',
      cancelled_at: cancelled.updatedAt.toISOString(),
    });
    expect(cancelled).toMatchObject({
      status: 'CANCELLED',
      cancelledAt: cancelled.updatedAt,
      cancellationReason: 'Cannot fulfil',
      paidAt: previous.paidAt,
      paymentStatus: 'PAID',
      acceptedAt: previous.acceptedAt,
      outboxEvents: [],
    });
    await change(s.id, who.token, 'CANCELLED').expect(409, invalid);
    await change(s.id, s.restaurant.token, 'ACCEPTED').expect(409, invalid);
    const entries = await s.history();
    expect(entries).toHaveLength(from === 'PLACED' ? 2 : 3);
    expect(entries.at(-1)).toMatchObject({
      fromStatus: from,
      toStatus: 'CANCELLED',
      changedByUserId: who.id,
      createdAt: cancelled.cancelledAt,
    });
    expect(await s.read()).toEqual(cancelled);
  },
);
it.each(['history', 'outbox', 'assignment', 'capacity', 'cancellation'])(
  'rolls back an injected %s write failure',
  async (stage) => {
    const s = await scenario();
    const delivery = stage === 'assignment' || stage === 'capacity';
    if (delivery) await s.advance('PICKED_UP');
    else if (stage === 'outbox') await s.advance('ACCEPTED');
    else await s.pay();
    const before = [await s.read(), await s.history(), await s.workload()];
    const transaction = prisma.$transaction.bind(prisma);
    const fault = new Error('controlled test write failure');
    let faultObserved = false;
    const spy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((run) =>
      transaction(async (tx) => {
        if (stage === 'outbox')
          vi.spyOn(tx.dispatchOutbox, 'create').mockRejectedValueOnce(fault);
        else if (stage === 'assignment')
          vi.spyOn(tx.assignment, 'updateMany').mockRejectedValueOnce(fault);
        else if (stage === 'capacity')
          vi.spyOn(tx.rider, 'updateMany').mockRejectedValueOnce(fault);
        else
          vi.spyOn(tx.orderStatusHistory, 'create').mockRejectedValueOnce(
            fault,
          );
        try {
          return await run(tx);
        } catch (error) {
          faultObserved = error === fault;
          throw error;
        }
      }),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const action = delivery
        ? 'DELIVERED'
        : stage === 'outbox'
          ? 'READY'
          : stage === 'cancellation'
            ? 'CANCELLED'
            : 'ACCEPTED';
      await change(
        s.id,
        delivery ? s.rider.token : s.restaurant.token,
        action,
      ).expect(500, {
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
      expect(faultObserved).toBe(true);
      expect([await s.read(), await s.history(), await s.workload()]).toEqual(
        before,
      );
    } finally {
      spy.mockRestore();
      log.mockRestore();
    }
  },
);
