import { z } from 'zod';

function integer(fallback: number, min: number, max: number) {
  return z
    .string()
    .regex(/^[1-9]\d*$/)
    .default(String(fallback))
    .transform(Number)
    .pipe(z.int().min(min).max(max));
}

const settings = z.object({
  DISPATCH_PREFIX: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,80}$/)
    .default('tomato'),
  DISPATCH_CONCURRENCY: integer(4, 1, 16),
  DISPATCH_BATCH: integer(10, 1, 50),
  DISPATCH_POLL_MS: integer(1000, 100, 60000),
  DISPATCH_LEASE_MS: integer(30000, 5000, 300000),
  DISPATCH_ATTEMPTS: integer(4, 1, 10),
  DISPATCH_BACKOFF_MS: integer(1000, 100, 60000),
  DISPATCH_RADIUS_METRES: integer(5000, 1, 100000),
  DISPATCH_BATCHING: z.enum(['true', 'false']).default('false'),
  DISPATCH_SURGE: z.enum(['true', 'false']).default('false'),
});

export function parseDispatchEnv(input: NodeJS.ProcessEnv) {
  const result = settings.safeParse(input);
  if (!result.success)
    throw new Error(
      'Invalid configuration. ' +
        result.error.issues.map((issue) => issue.path.join('.')).join(', '),
    );
  const env = result.data;
  return {
    prefix: env.DISPATCH_PREFIX,
    concurrency: env.DISPATCH_CONCURRENCY,
    batch: env.DISPATCH_BATCH,
    pollMs: env.DISPATCH_POLL_MS,
    leaseMs: env.DISPATCH_LEASE_MS,
    attempts: env.DISPATCH_ATTEMPTS,
    backoffMs: env.DISPATCH_BACKOFF_MS,
    radiusMetres: env.DISPATCH_RADIUS_METRES,
    batching: env.DISPATCH_BATCHING === 'true',
    surge: env.DISPATCH_SURGE === 'true',
  };
}
export type DispatchConfig = ReturnType<typeof parseDispatchEnv>;
