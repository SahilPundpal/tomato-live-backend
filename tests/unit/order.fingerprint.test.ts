import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  orderFingerprint,
  matchesFingerprint,
} from '../../src/modules/orders/order.fingerprint.js';
import { orderSchema } from '../../src/modules/orders/order.schemas.js';

const paneer = { name: 'Paneer Butter Masala', quantity: 2, unit_price: 180.5 };
const naan = { name: 'Butter Naan', quantity: 3, unit_price: 30 };
const body = {
  restaurant_id: '8c8e96d3-a4a1-4f44-b633-0d32261b69ab',
  items: [paneer, naan],
  delivery_location: { lat: 21.2514, lng: 81.6296 },
  delivery_address: 'NIT Raipur, Chhattisgarh',
};
const fingerprint = (input: unknown) =>
  orderFingerprint(orderSchema.parse(input));

it('produces deterministic lowercase SHA-256 and retains the previous validated JSON format', () => {
  const previous = createHash('sha256')
    .update(JSON.stringify(body))
    .digest('hex');
  expect(fingerprint(body)).toMatch(/^[0-9a-f]{64}$/);
  expect(fingerprint(body)).toBe(previous);
  expect(fingerprint(structuredClone(body))).toBe(previous);
});
it('accepts existing hashes made with the original UUID spelling', () => {
  const original = { ...body, restaurant_id: body.restaurant_id.toUpperCase() };
  const previous = createHash('sha256')
    .update(JSON.stringify(original))
    .digest('hex');
  expect(
    matchesFingerprint(
      previous,
      orderSchema.parse(original),
      fingerprint(original),
    ),
  ).toBe(true);
  expect(matchesFingerprint(previous, body, fingerprint(body))).toBe(true);
});
it('defines nested and top-level property order independently of the caller', () => {
  expect(
    orderFingerprint({
      delivery_address: body.delivery_address,
      delivery_location: { lng: 81.6296, lat: 21.2514 },
      items: [{ unit_price: 180.5, quantity: 2, name: paneer.name }, naan],
      restaurant_id: body.restaurant_id,
    }),
  ).toBe(fingerprint(body));
});
it('normalizes equivalent JSON numbers', () => {
  const json = JSON.stringify(body)
    .replace('180.5', '180.50')
    .replace('"quantity":2', '"quantity":2e0');
  expect(fingerprint(JSON.parse(json))).toBe(fingerprint(body));
});
it.each([
  { restaurant_id: body.restaurant_id.toUpperCase() },
  { delivery_address: '  ' + body.delivery_address + ' ' },
  { items: [{ ...paneer, name: ' ' + paneer.name + '  ' }, naan] },
])('matches normalized input %#', (patch) => {
  expect(fingerprint({ ...body, ...patch })).toBe(fingerprint(body));
});
it.each([
  { restaurant_id: '7c8e96d3-a4a1-4f44-b633-0d32261b69ab' },
  { items: [{ ...paneer, quantity: 3 }, naan] },
  { items: [{ ...paneer, unit_price: 180.51 }, naan] },
  { items: [{ ...paneer, name: 'Palak Paneer' }, naan] },
  { delivery_location: { ...body.delivery_location, lat: 21.2514001 } },
  { delivery_location: { ...body.delivery_location, lng: 81.6296001 } },
  { delivery_address: 'North Gate' },
  { items: [paneer, naan, naan] },
  { items: [paneer] },
  { items: [naan, paneer] },
])('distinguishes a business change %#', (patch) => {
  expect(fingerprint({ ...body, ...patch })).not.toBe(fingerprint(body));
});
