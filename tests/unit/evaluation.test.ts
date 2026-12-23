import { expect, it } from 'vitest';
import { evaluationSchema } from '../../src/modules/evaluation/evaluation.schemas.js';
import { nearby } from '../../src/modules/evaluation/nearby.js';

const radians = Math.PI / 180;
it.each([
  [90, 180],
  [-90, -180],
  [89.99999, 179.9999],
  [-89.99999, -179.9999],
  [0, 179.9999],
  [0, -179.9999],
  [21.2514, 81.6296],
])('places restaurants within 500 metres of %s, %s', (lat, lng) => {
  for (const bearing of [0, 0.25, 0.5, 0.75]) {
    const values = [0.999999, bearing];
    const point = nearby({ lat, lng }, () => values.shift() ?? 0);
    expect(Math.abs(point.latitude)).toBeLessThanOrEqual(90);
    expect(Math.abs(point.longitude)).toBeLessThanOrEqual(180);
    const a =
      Math.sin(((point.latitude - lat) * radians) / 2) ** 2 +
      Math.cos(lat * radians) *
        Math.cos(point.latitude * radians) *
        Math.sin(((point.longitude - lng) * radians) / 2) ** 2;
    const metres = 2 * 6371000 * Math.asin(Math.sqrt(a));
    expect(metres).toBeGreaterThan(480);
    expect(metres).toBeLessThan(500);
  }
});

it('accepts maximum counts and rejects non-finite coordinates', () => {
  const request = {
    riders: 1000,
    restaurants: 1000,
    customers: 1000,
    rider_capacity: 100,
    near: { lat: -90, lng: 180 },
  };
  expect(evaluationSchema.safeParse(request).success).toBe(true);
  for (const invalid of [Infinity, -Infinity, NaN]) {
    expect(
      evaluationSchema.safeParse({ ...request, near: { lat: invalid, lng: 0 } })
        .success,
    ).toBe(false);
    expect(
      evaluationSchema.safeParse({ ...request, near: { lat: 0, lng: invalid } })
        .success,
    ).toBe(false);
  }
});
