import { z } from 'zod';

const base = z.object({
  ENABLE_EVAL_ENDPOINTS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  PORT: z
    .string()
    .regex(/^\d+$/)
    .default('3000')
    .transform(Number)
    .pipe(z.int().min(1).max(65535)),
});

function connectionUrl(kind: 'postgres' | 'redis') {
  return z.string().transform((value, ctx) => {
    try {
      const url = new URL(value);
      // Validate percent escapes before either client decodes credentials.
      decodeURIComponent(value);
      const postgres = kind === 'postgres';
      const protocols = postgres
        ? ['postgres:', 'postgresql:']
        : ['redis:', 'rediss:'];
      const path = decodeURIComponent(url.pathname);
      const validPath = postgres
        ? /^\/[^/\0]+$/.test(path)
        : /^\/?\d*$/.test(path) && Number.isSafeInteger(Number(path.slice(1)));
      if (
        !protocols.includes(url.protocol) ||
        !url.hostname ||
        url.port === '0' ||
        /[\s\\#]/.test(value) ||
        value.includes('%00') ||
        !validPath
      ) {
        throw new Error();
      }

      // Normalize DNS case, IDNs, IPv4 shorthand and IPv6 with the WHATWG host parser.
      const host = new URL('http://' + url.hostname).hostname.replace(
        /\.$/,
        '',
      );
      if (!host || host.startsWith('.') || host.includes('..')) {
        throw new Error();
      }
      url.hostname = host;
      for (const [key, option] of url.searchParams) {
        const allowed =
          postgres &&
          ((key === 'sslmode' && ['require', 'verify-full'].includes(option)) ||
            (key === 'channel_binding' && option === 'require'));
        if (!allowed || url.searchParams.getAll(key).length !== 1) {
          throw new Error();
        }
      }
      return url;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid service URL' });
      return z.NEVER;
    }
  });
}

const pgUrl = connectionUrl('postgres');
const redisUrl = connectionUrl('redis');

const services = z.object({ DATABASE_URL: pgUrl, REDIS_URL: redisUrl });
const testServices = services.partial().extend({
  TEST_DATABASE_URL: pgUrl,
  TEST_REDIS_URL: redisUrl,
});

const hints: Record<string, string> = {
  PAYMENT_WEBHOOK_SECRET: 'supply a separate mock provider signing secret',
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: 'use whole seconds from 1 to 3600',
  ENABLE_EVAL_ENDPOINTS: 'use true or false',
  JWT_SECRET: 'use 32 random bytes encoded as 64 hexadecimal characters',
  JWT_EXPIRES_IN: 'use a positive duration up to 7 days, such as 30m or 24h',
  NODE_ENV: 'use development, test or production',
  PORT: 'use an integer from 1 to 65535',
  DATABASE_URL:
    'provide a postgres:// or postgresql:// URL with a database name and only supported TLS options',
  REDIS_URL:
    'provide a redis:// or rediss:// URL with an optional numeric database',
};

const seconds: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
const jwtSettings = z.object({
  JWT_SECRET: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .transform((value) => Buffer.from(value, 'hex')),
  JWT_EXPIRES_IN: z
    .string()
    .regex(/^[1-9]\d{0,5}[smhd]$/)
    .default('24h')
    .transform(
      (value) => Number(value.slice(0, -1)) * (seconds[value.slice(-1)] ?? 0),
    )
    .pipe(
      z
        .int()
        .min(1)
        .max(7 * 86400),
    ),
});

// Only HTTP server startup needs a signing key. Migration tooling calls parseEnv alone.
export function parseJwtEnv(input: NodeJS.ProcessEnv) {
  const { JWT_SECRET, JWT_EXPIRES_IN } = validate(jwtSettings, input);
  return { secret: JWT_SECRET, expiresInSeconds: JWT_EXPIRES_IN };
}

export type JwtConfig = ReturnType<typeof parseJwtEnv>;

const webhookSettings = z
  .object({
    PAYMENT_WEBHOOK_SECRET: z
      .string()
      .refine(
        (value) =>
          value.trim().length > 0 &&
          !/^(?:change[_-]?me|replace[_-]?me|placeholder)$/i.test(value.trim()),
      ),
    PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z
      .string()
      .regex(/^[1-9]\d{0,3}$/)
      .default('300')
      .transform(Number)
      .pipe(z.int().max(3600)),
    JWT_SECRET: z.string().optional(),
  })
  .refine((data) => data.PAYMENT_WEBHOOK_SECRET !== data.JWT_SECRET, {
    path: ['PAYMENT_WEBHOOK_SECRET'],
  });

export function parseWebhookEnv(input: NodeJS.ProcessEnv) {
  const settings = validate(webhookSettings, input);
  return {
    secret: settings.PAYMENT_WEBHOOK_SECRET,
    toleranceSeconds: settings.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
  };
}

export type WebhookConfig = ReturnType<typeof parseWebhookEnv>;

function validate<T>(schema: z.ZodType<T>, input: NodeJS.ProcessEnv): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  // Never interpolate Zod inputs, driver errors or credentials into startup diagnostics.
  const details = result.error.issues.map(({ path }) => {
    const name = String(path[0]);
    return name + ': ' + hints[name.replace(/^TEST_/, '')];
  });
  throw new Error('Invalid configuration. ' + details.join('. '));
}

const loopback = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '[::ffff:7f00:1]',
]);

function endpoint(url: URL, defaultPort: number) {
  const host =
    loopback.has(url.hostname) || ['0.0.0.0', '[::]'].includes(url.hostname)
      ? 'localhost'
      : url.hostname;
  return host + ':' + (url.port || defaultPort);
}

function selectTestServices(input: NodeJS.ProcessEnv) {
  const {
    TEST_DATABASE_URL: db,
    TEST_REDIS_URL: redis,
    DATABASE_URL,
    REDIS_URL,
  } = validate(testServices, input);

  if (
    DATABASE_URL &&
    endpoint(db, 5432) === endpoint(DATABASE_URL, 5432) &&
    decodeURIComponent(db.pathname) ===
      decodeURIComponent(DATABASE_URL.pathname)
  ) {
    throw new Error(
      'TEST_DATABASE_URL must target a separate database from DATABASE_URL',
    );
  }
  if (REDIS_URL && endpoint(redis, 6379) === endpoint(REDIS_URL, 6379)) {
    throw new Error(
      'TEST_REDIS_URL must target a separate service from REDIS_URL',
    );
  }

  // Pin tests to the Compose listeners. Credentials and Redis DB indexes do not prove isolation.
  if (
    !loopback.has(db.hostname) ||
    db.port !== '5433' ||
    db.pathname !== '/tomato_live_test' ||
    db.search
  ) {
    throw new Error(
      'TEST_DATABASE_URL must use local port 5433 and tomato_live_test without query parameters',
    );
  }
  if (!loopback.has(redis.hostname) || redis.port !== '6380' || redis.search) {
    throw new Error(
      'TEST_REDIS_URL must use local port 6380 without query parameters',
    );
  }
  db.hostname = redis.hostname = '127.0.0.1';
  return { DATABASE_URL: db, REDIS_URL: redis };
}

export function parseEnv(input: NodeJS.ProcessEnv) {
  const config = validate(base, input);
  const urls =
    config.NODE_ENV === 'test'
      ? selectTestServices(input)
      : validate(services, input);
  return { ...config, ...urls };
}

// Prisma CLI commands may target only the two Compose databases.
export function localMigrationUrl(
  input: NodeJS.ProcessEnv,
  target: 'development' | 'test',
) {
  if (input.NODE_ENV === 'production') {
    throw new Error('Local migrations are disabled in production');
  }
  if (target === 'test') {
    return parseEnv({ ...input, NODE_ENV: 'test' }).DATABASE_URL.href;
  }
  const { NODE_ENV, DATABASE_URL: db } = parseEnv(input);
  if (
    NODE_ENV !== 'development' ||
    !loopback.has(db.hostname) ||
    (db.port || '5432') !== '5432' ||
    db.pathname !== '/tomato_live' ||
    db.search
  ) {
    throw new Error(
      'Use the local tomato_live database on port 5432 without query parameters',
    );
  }
  db.hostname = '127.0.0.1';
  return db.href;
}
