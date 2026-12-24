import { expect, it } from 'vitest';
import { OrderStatus, Role } from '../../src/generated/prisma/enums.js';
import {
  isLegalTransition,
  canRequest,
  assertTransition,
} from '../../src/modules/orders/order.transitions.js';
import { statusSchema } from '../../src/modules/orders/order.schemas.js';

const states = Object.values(OrderStatus);
const allowed = new Set([
  'PLACED:ACCEPTED',
  'PLACED:CANCELLED',
  'ACCEPTED:READY',
  'ACCEPTED:CANCELLED',
  'READY:PICKED_UP',
  'PICKED_UP:DELIVERED',
]);
it.each(states.flatMap((from) => states.map((to) => ({ from, to }))))(
  'checks $from to $to',
  ({ from, to }) => {
    expect(isLegalTransition(from, to)).toBe(allowed.has(from + ':' + to));
  },
);
it.each([
  [Role.CUSTOMER, ['CANCELLED']],
  [Role.RESTAURANT, ['ACCEPTED', 'READY', 'CANCELLED']],
  [Role.RIDER, ['PICKED_UP', 'DELIVERED']],
  [Role.ADMIN, ['CANCELLED']],
] as const)('limits actions for %s', (role, expected) => {
  expect(states.filter((status) => canRequest(role, status))).toEqual(expected);
});
it.each(['PENDING', 'REFUNDED', 'FAILED'] as const)(
  'blocks acceptance with %s payment',
  (payment) => {
    expect(() =>
      assertTransition('PLACED', 'ACCEPTED', 'RESTAURANT', payment, false),
    ).toThrowError(expect.objectContaining({ code: 'PAYMENT_REQUIRED' }));
  },
);
it.each([
  ['READY', 'PICKED_UP'],
  ['PICKED_UP', 'DELIVERED'],
] as const)('requires assignment from %s to %s', (from, to) => {
  expect(() => assertTransition(from, to, 'RIDER', 'PAID', false)).toThrowError(
    expect.objectContaining({ code: 'ORDER_NOT_FOUND' }),
  );
  expect(() => assertTransition(from, to, 'RIDER', 'PAID', true)).not.toThrow();
});
it('limits customers to cancellation before acceptance', () => {
  expect(() =>
    assertTransition('ACCEPTED', 'CANCELLED', 'CUSTOMER', 'PAID', false),
  ).toThrowError(expect.objectContaining({ code: 'INVALID_ORDER_TRANSITION' }));
});
it('trims optional cancellation reasons', () => {
  expect(
    statusSchema.parse({
      status: 'CANCELLED',
      reason: '  ' + 'a'.repeat(500) + ' ',
    }),
  ).toEqual({ status: 'CANCELLED', reason: 'a'.repeat(500) });
  expect(statusSchema.safeParse({ status: 'CANCELLED' }).success).toBe(true);
});
it.each(['', '  ', 'a'.repeat(501), 'a\tb', '\nabc', null, 12])(
  'rejects invalid cancellation reason %#',
  (reason) => {
    expect(
      statusSchema.safeParse({ status: 'CANCELLED', reason }).success,
    ).toBe(false);
  },
);
it.each(states.filter((status) => status !== 'CANCELLED'))(
  'refuses a reason with %s',
  (status) => {
    expect(statusSchema.safeParse({ status, reason: 'test' }).success).toBe(
      false,
    );
  },
);
