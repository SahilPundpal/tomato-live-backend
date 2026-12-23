import { z } from 'zod';

export const maxActors = 1_000;
export const maxCapacity = 100;
const count = z.int().min(0).max(maxActors);

export const evaluationSchema = z.strictObject({
  riders: count,
  restaurants: count,
  customers: count,
  near: z.strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.int().min(1).max(maxCapacity),
});

export type EvaluationInput = z.infer<typeof evaluationSchema>;
