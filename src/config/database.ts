import { Pool } from 'pg';
import { createPrisma } from './prisma.js';

const probe = { text: 'SELECT 1', query_timeout: 1_000 };

export function createDatabase(url: URL) {
  const pool = new Pool({
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    ssl: url.searchParams.has('sslmode') ? { rejectUnauthorized: true } : false,
    enableChannelBinding: url.searchParams.get('channel_binding') === 'require',
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 3_000,
    statement_timeout: 10_000,
  });

  pool.on('error', () => {
    console.error('An idle PostgreSQL connection failed');
  });

  const prisma = createPrisma(pool);
  return {
    pool,
    prisma,
    check: async () => {
      await pool.query(probe);
    },
    async close() {
      try {
        await prisma.$disconnect();
      } finally {
        await pool.end();
      }
    },
  };
}
