import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { Prisma } from '../../src/generated/prisma/client.js';
import { orderSchema } from '../../src/modules/orders/order.schemas.js';
import { calculateTotal } from '../../src/modules/orders/order.money.js';
import { serializeOrder } from '../../src/modules/orders/order.serializer.js';

const line = (unit_price: number, quantity = 1) => ({
  name: 'Dish',
  unit_price,
  quantity,
});
const body = {
  restaurant_id: randomUUID(),
  items: [line(0)],
  delivery_location: { lat: 0, lng: 0 },
  delivery_address: 'A',
};
const maximum = [line(9999999.99, 999), line(9999999.99), line(9.99)];

it.each([
  { items: [line(180, 2), line(30, 3)], expected: '450.00' },
  { items: [line(0.1), line(0.2)], expected: '0.30' },
  { items: [line(0.1, 3)], expected: '0.30' },
  { items: [line(0.29, 999)], expected: '289.71' },
  { items: [line(0)], expected: '0.00' },
  { items: [line(9999999.99)], expected: '9999999.99' },
  { items: maximum, expected: '9999999999.99' },
])('calculates $expected exactly', ({ items, expected }) => {
  const input = orderSchema.parse({ ...body, items });
  expect(calculateTotal(input.items).toFixed(2)).toBe(expected);
});
it('rejects one cent over the aggregate limit', () => {
  const input = orderSchema.parse({ ...body, items: [...maximum, line(0.01)] });
  expect(() => calculateTotal(input.items)).toThrowError(
    expect.objectContaining({ code: 'ORDER_TOTAL_OVERFLOW' }),
  );
});
it.each([
  -1,
  -0.001,
  0.001,
  1.005,
  0.30000000000000004,
  10000000,
  Number.MAX_SAFE_INTEGER,
  Infinity,
  NaN,
])('rejects invalid price %s before rounding', (price) => {
  expect(orderSchema.safeParse({ ...body, items: [line(price)] }).success).toBe(
    false,
  );
});
it('accepts inclusive text, item and coordinate limits', () => {
  expect(
    orderSchema.safeParse({
      ...body,
      items: Array.from({ length: 100 }, () => ({
        ...line(0),
        name: 'a'.repeat(150),
      })),
      delivery_address: 'a'.repeat(500),
      delivery_location: { lat: 90, lng: -180 },
    }).success,
  ).toBe(true);
});
it('serializes exact persisted values as public JSON numbers and ISO times', () => {
  const now = new Date();
  const id = randomUUID();
  const result = serializeOrder(
    {
      id,
      restaurantId: body.restaurant_id,
      status: 'PLACED',
      paymentStatus: 'PENDING',
      total: new Prisma.Decimal('0.30'),
      items: [
        { name: 'Dish', unitPrice: new Prisma.Decimal('0.10'), quantity: 3 },
      ],
      deliveryLatitude: new Prisma.Decimal(0),
      deliveryLongitude: new Prisma.Decimal(0),
      deliveryAddress: 'A',
      createdAt: now,
      updatedAt: now,
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
    },
    'CUSTOMER',
  );
  expect(result).toEqual({
    ...body,
    id,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: 0.3,
    items: [line(0.1, 3)],
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  });
});
