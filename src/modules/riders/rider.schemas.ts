import { z } from 'zod';

export const maxLatitude = 85.05112878;
export const coordinates = z.strictObject({
  lat: z.number().min(-maxLatitude).max(maxLatitude),
  lng: z.number().min(-180).max(180),
});
export type Coordinates = z.infer<typeof coordinates>;
export const riderId = z.uuid().transform((id) => id.toLowerCase());

export const maxGeoCandidates = 10_000;
export const nearbyQuery = z.strictObject({
  center: coordinates,
  radiusMetres: z.number().positive().max(100_000),
  limit: z.int().min(1).max(maxGeoCandidates),
});
