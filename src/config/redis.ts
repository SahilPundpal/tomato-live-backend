import { Redis } from 'ioredis';

export function redisOptions(url: URL) {
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 6379),
    username: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    db: Number(decodeURIComponent(url.pathname.slice(1))),
    tls: url.protocol === 'rediss:' ? { rejectUnauthorized: true } : undefined,
    connectTimeout: 1_500,
    retryStrategy: (attempt: number) => Math.min(attempt * 250, 2_000),
  };
}

export function createRedis(url: URL) {
  const client = new Redis({
    ...redisOptions(url),
    lazyConnect: true,
    commandTimeout: 1_000,
    enableOfflineQueue: false,
    // A reconnect must not replay an old GPS write with a new ingestion time.
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 1,
  });

  client.on('error', () => {
    console.error('Redis connection error');
  });

  return {
    client,
    connect: () => client.connect(),
    check: async () => {
      if ((await client.ping()) !== 'PONG') {
        throw new Error('Redis ping failed');
      }
    },
    async close() {
      try {
        if (client.status === 'ready') await client.quit();
      } finally {
        // Also cancel a pending reconnect when Redis is unavailable.
        client.disconnect();
      }
    },
  };
}
