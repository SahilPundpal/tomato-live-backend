import { z } from 'zod';

const integer = (value: number, max: number) =>
  z.coerce.number().int().positive().max(max).default(value);
const features = z.object({
  ETA_SPEED_KMH: z.coerce.number().min(1).max(150).default(24),
  ETA_ROAD_FACTOR: z.coerce.number().min(1).max(5).default(1.3),
  ETA_PICKUP_MINUTES: z.coerce.number().min(0).max(60).default(3),
  ETA_PREP_MINUTES: integer(15, 180),
  GROQ_API_KEY: z.string().trim().optional(),
  GROQ_MODEL: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .default('llama-3.3-70b-versatile'),
  GROQ_TIMEOUT_MS: integer(4000, 15000),
  AUTH_LIMIT_PER_MINUTE: integer(20, 10000),
  SUPPORT_LIMIT_PER_MINUTE: integer(30, 10000),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
});
export function parseFeatures(input: NodeJS.ProcessEnv) {
  const parsed = features.safeParse(input);
  if (!parsed.success)
    throw new Error(
      'Invalid feature settings ' +
        parsed.error.issues.map((i) => i.path.join('.')).join(', '),
    );
  return parsed.data;
}
export type Features = ReturnType<typeof parseFeatures>;
