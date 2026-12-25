import { z } from 'zod';
import { createDatabase } from './config/database.js';
import { parseEnv } from './config/env.js';
import { parseDispatchEnv } from './modules/dispatch/config.js';
import {
  createDispatchQueue,
  recoverDispatch,
} from './modules/dispatch/queue.js';

async function recover() {
  const eventId = z.uuid().parse(process.argv[2]).toLowerCase();
  const env = parseEnv(process.env);
  const config = parseDispatchEnv(process.env);
  const database = createDatabase(env.DATABASE_URL);
  const queue = createDispatchQueue(env.REDIS_URL, config);
  const timeout = setTimeout(() => {
    void queue.close().catch(() => {});
  }, 10000);
  try {
    await queue.waitUntilReady();
    console.log(
      'Dispatch recovery',
      await recoverDispatch(database.prisma, queue, eventId),
    );
  } finally {
    clearTimeout(timeout);
    await Promise.all([queue.close(), database.close()]);
  }
}
recover().catch(() => {
  console.error(
    'Dispatch recovery failed. Check the event UUID, configuration and services.',
  );
  process.exitCode = 1;
});
