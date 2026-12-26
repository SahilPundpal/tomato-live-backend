import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';
import { localMigrationUrl, parseEnv } from './src/config/env.js';

// Only these npm scripts supply a datasource. Generation and validation work offline.
function datasource() {
  const script = process.env.npm_lifecycle_event;
  if (script === 'db:production:deploy') {
    if (process.env.NODE_ENV !== 'production')
      throw new Error('Production environment required');
    return { url: parseEnv(process.env).DATABASE_URL.href };
  }
  const test = script === 'db:test:deploy' || script === 'db:test:status';
  if (
    !test &&
    !['db:deploy', 'db:status', 'db:migrate'].includes(script ?? '')
  ) {
    return undefined;
  }
  if (existsSync('.env')) process.loadEnvFile('.env');
  return { url: localMigrationUrl(process.env, test ? 'test' : 'development') };
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: datasource(),
});
