import { expect, it } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { parseFeatures } from '../../src/config/features.js';
import { classify, estimate, km } from '../../src/modules/tracking/facts.js';

const config = parseFeatures({});
const now = Date.now(),
  at = new Date(now);
const d = (n: number) => new Prisma.Decimal(n);
const order: Parameters<typeof estimate>[0] = {
  id: 'test',
  status: 'READY',
  total: d(200),
  paymentStatus: 'PAID',
  restaurant: { latitude: d(0), longitude: d(0) },
  deliveryLatitude: d(0),
  deliveryLongitude: d(0.01),
  assignment: { assignedAt: at, riderId: 'rider', completedAt: null },
  acceptedAt: at,
  createdAt: at,
  readyAt: at,
  pickedUpAt: null,
  paidAt: at,
  offers: [],
};
const point = { lat: 0, lng: 0.01, lastSeenAt: now };
it('uses both legs before pickup and direct delivery afterwards', () => {
  expect(km({ lat: 0, lng: 0 }, point)).toBeCloseTo(1.112, 3);
  expect(km({ lat: 0, lng: 179.99 }, { lat: 0, lng: -179.99 })).toBeCloseTo(
    2.224,
    3,
  );
  expect(estimate(order, point, config, now)).toBe(11);
  expect(estimate({ ...order, status: 'PICKED_UP' }, point, config, now)).toBe(
    1,
  );
  expect(estimate(order, { ...point, lng: 0 }, config, now)).toBe(7);
});
it('handles missing, stale and terminal ETA data', () => {
  expect(estimate(order, undefined, config, now)).toBeNull();
  expect(estimate(order, point, config, now + 60000)).toBeNull();
  expect(
    estimate({ ...order, assignment: null }, point, config, now),
  ).toBeNull();
  expect(
    estimate({ ...order, status: 'CANCELLED' }, point, config, now),
  ).toBeNull();
  expect(
    estimate({ ...order, status: 'DELIVERED' }, undefined, config, now),
  ).toBe(0);
});
it('separates missing evidence from observed delays', () => {
  const reason = (
    changes: Partial<typeof order>,
    minutes = 0,
    online: boolean | null = true,
  ) =>
    classify(
      { ...order, ...changes },
      online,
      5,
      config,
      now + minutes * 60000,
    );
  expect(reason({ paymentStatus: 'PENDING' })).toBe('PAYMENT_PENDING');
  expect(reason({ status: 'PLACED' })).toBe('RESTAURANT_CONFIRMATION_PENDING');
  expect(reason({ status: 'ACCEPTED' }, 16)).toBe(
    'RESTAURANT_PREPARATION_DELAY',
  );
  expect(reason({ assignment: null })).toBe('AWAITING_RIDER');
  expect(reason({ assignment: null }, 2)).toBe('RIDER_UNAVAILABLE');
  expect(reason({}, 0, false)).toBe('RIDER_OFFLINE');
  expect(reason({}, 0, null)).toBe('UNKNOWN');
  expect(reason({}, 11)).toBe('PICKUP_DELAY');
  expect(reason({ status: 'PICKED_UP', pickedUpAt: at }, 26)).toBe(
    'DELIVERY_DELAY',
  );
  expect(reason({})).toBe('ON_TIME');
});
