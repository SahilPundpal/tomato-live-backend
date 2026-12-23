import { expect, it } from 'vitest';
import { localMigrationUrl } from '../../src/config/env.js';

const local = {
  DATABASE_URL: 'postgresql://localhost/tomato_live',
  REDIS_URL: 'redis://localhost',
  TEST_DATABASE_URL: 'postgresql://localhost:5433/tomato_live_test',
  TEST_REDIS_URL: 'redis://localhost:6380',
};

it('pins both migration targets to their Compose endpoints', () => {
  expect(localMigrationUrl(local, 'development')).toBe(
    'postgresql://127.0.0.1/tomato_live',
  );
  expect(localMigrationUrl(local, 'test')).toBe(
    'postgresql://127.0.0.1:5433/tomato_live_test',
  );
});

it.each([
  'postgresql://db.example.org/tomato_live',
  'postgresql://localhost:5433/tomato_live',
  'postgresql://localhost/other',
  'postgresql://localhost/tomato_live?sslmode=require',
])('rejects an unintended development migration target %s', (DATABASE_URL) => {
  expect(() =>
    localMigrationUrl({ ...local, DATABASE_URL }, 'development'),
  ).toThrow('local tomato_live');
});

it('blocks local migrations in production', () => {
  const input = { ...local, NODE_ENV: 'production' };
  expect(() => localMigrationUrl(input, 'development')).toThrow('production');
  expect(() => localMigrationUrl(input, 'test')).toThrow('production');
});

it('rejects test migration fallback even when development settings are present', () => {
  expect(() =>
    localMigrationUrl({ ...local, TEST_DATABASE_URL: undefined }, 'test'),
  ).toThrow('TEST_DATABASE_URL');
  expect(() =>
    localMigrationUrl(
      { ...local, TEST_DATABASE_URL: local.DATABASE_URL },
      'test',
    ),
  ).toThrow('separate database');
});
