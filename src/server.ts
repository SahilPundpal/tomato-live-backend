import { createApp } from './app.js';
import { createDatabase } from './config/database.js';
import { parseEnv, parseJwtEnv, parseWebhookEnv } from './config/env.js';
import { createRedis } from './config/redis.js';
import { createLocationStore } from './modules/riders/rider.location.js';
import { startLocationCleanup } from './modules/riders/rider.cleanup.js';

const env = parseEnv(process.env);
const jwt = parseJwtEnv(process.env);
const webhook = parseWebhookEnv(process.env);
const database = createDatabase(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const locations = createLocationStore(redis.client);
const app = createApp({
  postgres: database.check,
  redis: redis.check,
  locations,
  auth: { prisma: database.prisma, jwt },
  webhook,
  enableEvalEndpoints: env.ENABLE_EVAL_ENDPOINTS,
});

// Listen without waiting for dependencies. The pool connects on demand and
// ioredis keeps retrying in the background after a failed first attempt.
redis.connect().catch(() => {
  console.warn('Redis initially unavailable, retrying');
});
const server = app.listen(env.PORT, () => {
  console.log(`Tomato Live listening on port ${env.PORT}`);
});
const stopCleanup = startLocationCleanup(locations);

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  const drained = stopCleanup();

  const deadline = setTimeout(() => {
    console.error('Shutdown timed out');
    process.exit(1);
  }, 10_000);
  deadline.unref();

  server.close((error) => {
    void Promise.allSettled([
      database.close(),
      drained.then(() => redis.close()),
    ]).then((results) => {
      if (error || results.some((result) => result.status === 'rejected')) {
        console.error('Shutdown failed');
        process.exitCode = 1;
      } else {
        console.log('HTTP, PostgreSQL and Redis closed');
      }
    });
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
