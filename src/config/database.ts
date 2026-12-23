import { Pool } from 'pg';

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
    connectionTimeoutMillis: 1_000,
    query_timeout: 1_000,
  });

  pool.on('error', () => {
    console.error('An idle PostgreSQL connection failed');
  });

  return {
    pool,
    check: async () => {
      await pool.query('SELECT 1');
    },
    close: () => pool.end(),
  };
}
