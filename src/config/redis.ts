import { Redis } from 'ioredis';

export function createRedis(url: URL) {
  const client = new Redis({
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 6379),
    username: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    db: Number(decodeURIComponent(url.pathname.slice(1))),
    tls: url.protocol === 'rediss:' ? { rejectUnauthorized: true } : undefined,
    lazyConnect: true,
    connectTimeout: 1_500,
    commandTimeout: 1_000,
    enableOfflineQueue: false,
    // A reconnect must not replay an old GPS write with a new ingestion time.
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (attempt) => Math.min(attempt * 250, 2_000),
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
