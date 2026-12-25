import { expect, it } from 'vitest';
import {
  coordinates,
  nearbyQuery,
} from '../../src/modules/riders/rider.schemas.js';

it.each([
  [0, 0],
  [-45, -122],
  [85.05112878, 180],
  [-85.05112878, -180],
])('accepts latitude %s and longitude %s', (lat, lng) => {
  expect(coordinates.parse({ lat, lng })).toEqual({ lat, lng });
});
it.each([
  {},
  { lng: 1 },
  { lat: 1 },
  { lat: null, lng: 1 },
  { lat: 1, lng: null },
  { lat: '1', lng: 2 },
  { lat: 2, lng: '1' },
  { lat: NaN, lng: 1 },
  { lat: 1, lng: Infinity },
  { lat: 85.05112879, lng: 0 },
  { lat: -85.05112879, lng: 0 },
  { lat: 0, lng: -180.01 },
  { lat: 0, lng: 180.01 },
  ...[
    'riderId',
    'rider_id',
    'lastSeen',
    'last_seen_at',
    'isAvailable',
    'capacity',
  ].map((field) => ({ lat: 1, lng: 2, [field]: true })),
])('rejects invalid location %#', (point) => {
  expect(coordinates.safeParse(point).success).toBe(false);
});
it.each([
  [0, 10],
  [-1, 10],
  [Infinity, 10],
  [100001, 1],
  [100, 0],
  [100, 1.5],
  [100, 10001],
])('rejects radius %s or limit %s', (radiusMetres, limit) => {
  expect(
    nearbyQuery.safeParse({ center: { lat: 0, lng: 0 }, radiusMetres, limit })
      .success,
  ).toBe(false);
});
