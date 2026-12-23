import type { EvaluationInput } from './evaluation.schemas.js';

const radians = Math.PI / 180;
const earthRadius = 6_371_000;

export function nearby(near: EvaluationInput['near'], random = Math.random) {
  // Sample uniformly by area. Leave a few metres for coordinate rounding.
  const distance = (495 * Math.sqrt(random())) / earthRadius;
  const bearing = random() * 2 * Math.PI;
  const latitude = near.lat * radians;

  // Rotate a point on the unit sphere. This avoids division by cos(latitude)
  // at the poles and lets atan2 handle crossings of the antimeridian.
  const north = Math.sin(distance) * Math.cos(bearing);
  const east = Math.sin(distance) * Math.sin(bearing);
  const radial = Math.cos(distance);
  const x = radial * Math.cos(latitude) - north * Math.sin(latitude);
  const z = radial * Math.sin(latitude) + north * Math.cos(latitude);
  const longitude = near.lng + Math.atan2(east, x) / radians;

  return {
    latitude: Math.atan2(z, Math.hypot(x, east)) / radians,
    longitude: ((longitude + 540) % 360) - 180,
  };
}
