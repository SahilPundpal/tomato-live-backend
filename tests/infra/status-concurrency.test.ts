import { randomUUID } from 'node:crypto';
import { it, expect } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import { statusFixtures } from './status.fixtures.js';
import { race } from './transaction-race.js';

const { app, prisma, jwt, scenario, change } = statusFixtures();
const env = parseEnv({ ...process.env, NODE_ENV: 'test' });

it.each([
  ['accept twice', 'PLACED', 'ACCEPTED', 'ACCEPTED', 2],
  ['ready ten times', 'ACCEPTED', 'READY', 'READY', 10],
  [
    'customer cancellation versus acceptance',
    'PLACED',
    'CANCELLED',
    'ACCEPTED',
    2,
  ],
  [
    'restaurant cancellation versus readiness',
    'ACCEPTED',
    'CANCELLED',
    'READY',
    2,
  ],
  ['pickup twice', 'ASSIGNED', 'PICKED_UP', 'PICKED_UP', 2],
  ['delivery ten times', 'PICKED_UP', 'DELIVERED', 'DELIVERED', 10],
] as const)(
  'commits exactly one transition for %s',
  async (_label, start, first, other, count) => {
    const s = await scenario();
    if (start === 'PLACED') await s.pay();
    else await s.advance(start);
    const history = await s.history();
    const original = await s.read();
    const targets = Array.from({ length: count }, (_, i) =>
      i ? other : first,
    );
    const results = await race(
      [prisma],
      targets.map((target) => {
        const who =
          start === 'PICKED_UP' || start === 'ASSIGNED'
            ? s.rider
            : target === 'CANCELLED' && start === 'PLACED'
              ? s.customer
              : s.restaurant;
        return change(s.id, who.token, target);
      }),
      0,
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(count - 1);
    const winner = results.findIndex((r) => r.status === 200);
    const final = await s.read();
    expect(final.status).toBe(targets[winner]);
    expect(results[winner]?.body).toMatchObject({
      id: s.id,
      status: final.status,
    });
    const entries = await s.history();
    expect(entries).toHaveLength(history.length + 1);
    expect(entries.at(-1)).toMatchObject({
      fromStatus: original.status,
      toStatus: final.status,
    });
    expect(final.outboxEvents).toHaveLength(
      ['READY', 'PICKED_UP', 'DELIVERED'].includes(final.status) ? 1 : 0,
    );
    if (start === 'ASSIGNED' || start === 'PICKED_UP') {
      expect(final.assignment?.completedAt).toEqual(
        start === 'PICKED_UP' ? final.deliveredAt : null,
      );
      expect((await s.workload()).activeOrderCount).toBe(
        start === 'PICKED_UP' ? 0 : 1,
      );
    } else expect(final.assignment).toBeNull();
  },
  20000,
);

it('releases two slots for two concurrent deliveries by one rider', async () => {
  const s = await scenario();
  await s.advance('PICKED_UP');
  const second = z
    .object({ id: z.uuid() })
    .parse((await s.place(randomUUID()).expect(201)).body).id;
  await s.advance('PICKED_UP', second);
  expect((await s.workload()).activeOrderCount).toBe(2);
  const ids = [s.id, second];
  const results = await race(
    [prisma],
    ids.map((id) => change(id, s.rider.token, 'DELIVERED')),
    0,
  );
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect((await s.workload()).activeOrderCount).toBe(0);
  for (const id of ids) {
    const row = await prisma.order.findUniqueOrThrow({
      where: { id },
      include: { assignment: true },
    });
    expect(row.status).toBe('DELIVERED');
    expect(row.deliveredAt).toBeInstanceOf(Date);
    expect(row.assignment?.completedAt).toEqual(row.deliveredAt);
    expect(
      await prisma.orderStatusHistory.count({
        where: { orderId: id, toStatus: 'DELIVERED' },
      }),
    ).toBe(1);
  }
}, 20000);

it('serializes READY through independent applications and connection pools', async () => {
  const s = await scenario();
  await s.advance('ACCEPTED');
  const db = createDatabase(env.DATABASE_URL);
  try {
    const other = createApp({
      auth: { jwt, prisma: db.prisma },
      postgres: db.check,
      redis: () => Promise.resolve(),
    });
    const results = await race(
      [prisma, db.prisma],
      [app, other].map((server) =>
        change(s.id, s.restaurant.token, 'READY', server),
      ),
      0,
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await s.read()).outboxEvents).toHaveLength(1);
    expect(
      (await s.history()).filter((h) => h.toStatus === 'READY'),
    ).toHaveLength(1);
  } finally {
    await db.close();
    expect(db.pool.totalCount).toBe(0);
  }
}, 20000);
