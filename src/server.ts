import { createApp } from './app.js';
import { parseFeatures } from './config/features.js';
import { createFacts } from './modules/tracking/facts.js';
import { trackingHub } from './modules/tracking/stream.js';
import { createDatabase } from './config/database.js';
import { parseEnv, parseJwtEnv, parseWebhookEnv } from './config/env.js';
import { createRedis } from './config/redis.js';
import { parseDispatchEnv } from './modules/dispatch/config.js';
import { startDispatch } from './modules/dispatch/runtime.js';
import { createLocationStore } from './modules/riders/rider.location.js';
import { startLocationCleanup } from './modules/riders/rider.cleanup.js';

const env = parseEnv(process.env);
const jwt = parseJwtEnv(process.env);
const webhook = parseWebhookEnv(process.env);
const dispatch = parseDispatchEnv(process.env);
const features = parseFeatures(process.env);
const database = createDatabase(env.DATABASE_URL);
const redis = createRedis(env.REDIS_URL);
const locations = createLocationStore(redis.client);
const tracking = trackingHub(
  createFacts(database.prisma, locations, features),
  redis.client,
  dispatch.prefix,
);
const app = createApp({
  tracking,
  client: redis.client,
  namespace: dispatch.prefix,
  features,
  batching: dispatch.batching,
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
const server = app.listen(env.PORT, '0.0.0.0', () => {
  console.log(`Tomato Live listening on port ${env.PORT}`);
});
const stopCleanup = startLocationCleanup(locations);
const stopDispatch = startDispatch(
  database.prisma,
  locations,
  env.REDIS_URL,
  dispatch,
);

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  const drained = Promise.allSettled([
    tracking.close(),
    stopCleanup(),
    stopDispatch(),
  ]);

  const deadline = setTimeout(() => {
    console.error('Shutdown timed out');
    process.exit(1);
  }, 30_000);
  deadline.unref();

  server.close((error) => {
    void drained.then(async (background) => {
      const results = [
        ...background,
        ...(await Promise.allSettled([database.close(), redis.close()])),
      ];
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
