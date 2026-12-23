import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';
import { localMigrationUrl } from './src/config/env.js';

// Only these npm scripts supply a datasource. Generation and validation work offline.
function datasource() {
  const script = process.env.npm_lifecycle_event;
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
