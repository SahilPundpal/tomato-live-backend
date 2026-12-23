import { describe, expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';

const dev = {
  DATABASE_URL: 'postgresql://localhost/tomato_live',
  REDIS_URL: 'redis://127.0.0.1',
};
const test = {
  NODE_ENV: 'test',
  TEST_DATABASE_URL: 'postgres://localhost:5433/tomato_live_test',
  TEST_REDIS_URL: 'redis://[::1]:6380',
};

describe('environment validation', () => {
  it('defaults to development on port 3000 and uses the development services', () => {
    const env = parseEnv({ ...test, ...dev, NODE_ENV: undefined });
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(3000);
    expect(env.DATABASE_URL.href).toBe(dev.DATABASE_URL);
    expect(env.REDIS_URL.href).toBe(dev.REDIS_URL);
  });

  it('accepts TLS service URLs and an explicit port in production without test settings', () => {
    const config = {
      NODE_ENV: 'production',
      PORT: '8080',
      DATABASE_URL:
        'postgresql://db.example.org/orders?sslmode=require&channel_binding=require',
      REDIS_URL: 'rediss://cache.example.org:6380/1',
    };
    const env = parseEnv(config);
    expect(env.PORT).toBe(8080);
    expect(env.DATABASE_URL.href).toBe(config.DATABASE_URL);
    expect(env.REDIS_URL.href).toBe(config.REDIS_URL);
  });

  it.each([
    ['NODE_ENV', 'staging'],
    ['PORT', ''],
    ['PORT', '0'],
    ['PORT', '65536'],
    ['PORT', '3.5'],
    ['PORT', '1e3'],
    ['DATABASE_URL', 'https://localhost/db'],
    ['DATABASE_URL', 'postgresql:///missing-host'],
    ['DATABASE_URL', 'postgres://./db'],
    ['DATABASE_URL', 'postgres://localhost/db%00'],
    ['DATABASE_URL', 'postgres://localhost/'],
    ['DATABASE_URL', 'postgres://localhost/db?sslmode=no-verify'],
    ['REDIS_URL', 'http://localhost'],
    ['REDIS_URL', 'redis://localhost:0'],
    ['REDIS_URL', 'rediss://localhost/invalid'],
    ['REDIS_URL', 'redis://localhost/987654321987654321'],
  ])('rejects invalid %s (%s)', (key, value) => {
    expect(() => parseEnv({ ...dev, [key]: value })).toThrow(key);
  });

  it.each(['DATABASE_URL', 'REDIS_URL'])(
    'requires %s outside test mode',
    (key) => {
      expect(() => parseEnv({ ...dev, [key]: undefined })).toThrow(key);
    },
  );

  it('names invalid settings without echoing hosts, credentials or input values', () => {
    const invalid = {
      DATABASE_URL: 'invalid://alice:private-value@internal.example/db',
      REDIS_URL: 'invalid://bob:secret-value@private.example',
    };
    expect(() => parseEnv(invalid)).toThrow(/DATABASE_URL.*REDIS_URL/);
    expect(() => parseEnv(invalid)).not.toThrow(
      /alice|private|internal|secret|invalid:|bob/,
    );
  });
});

describe('infrastructure test isolation', () => {
  it('uses only the local test targets and pins loopback aliases to the Compose bindings', () => {
    const env = parseEnv({ ...dev, ...test });
    expect(env.DATABASE_URL.href).toBe(
      'postgres://127.0.0.1:5433/tomato_live_test',
    );
    expect(env.REDIS_URL.href).toBe('redis://127.0.0.1:6380');
    expect(parseEnv(test).DATABASE_URL.href).toBe(env.DATABASE_URL.href);
  });

  it.each(['TEST_DATABASE_URL', 'TEST_REDIS_URL'])(
    'never falls back when %s is missing',
    (key) => {
      expect(() => parseEnv({ ...dev, ...test, [key]: undefined })).toThrow(
        key,
      );
    },
  );

  it('compares decoded database names across aliases, protocols and different credentials', () => {
    expect(() =>
      parseEnv({
        ...test,
        DATABASE_URL:
          'postgresql://another:sample@[::1]:5433/tomato_live_%74est',
      }),
    ).toThrow('separate database');
  });

  it('compares the PostgreSQL default port with an explicit port', () => {
    expect(() =>
      parseEnv({
        ...dev,
        ...test,
        TEST_DATABASE_URL: 'postgres://127.0.0.1:5432/tomato_live',
      }),
    ).toThrow('separate database');
  });

  it('rejects the same Redis service across logical databases, credentials and aliases', () => {
    expect(() =>
      parseEnv({
        ...test,
        REDIS_URL: 'rediss://another:sample@LOCALHOST.:6380/5',
      }),
    ).toThrow('separate service');
  });

  it('compares the Redis default port with an explicit port', () => {
    expect(() =>
      parseEnv({
        ...dev,
        ...test,
        TEST_REDIS_URL: 'redis://[::1]:6379/3',
      }),
    ).toThrow('separate service');
  });

  it.each([
    ['TEST_DATABASE_URL', 'postgres://remote.example:5433/tomato_live_test'],
    ['TEST_DATABASE_URL', 'postgres://localhost:5433/tomato_live'],
    ['TEST_DATABASE_URL', 'postgres://127.0.0.1:5432/tomato_live_test'],
    ['TEST_DATABASE_URL', test.TEST_DATABASE_URL + '?host=remote.example'],
    ['TEST_DATABASE_URL', test.TEST_DATABASE_URL + '?port=5432'],
    ['TEST_DATABASE_URL', test.TEST_DATABASE_URL + '?sslmode=require'],
    ['TEST_REDIS_URL', 'redis://remote.example:6380'],
    ['TEST_REDIS_URL', 'redis://localhost:6379'],
    ['TEST_REDIS_URL', test.TEST_REDIS_URL + '?path=socket'],
    ['TEST_REDIS_URL', test.TEST_REDIS_URL + '?host=remote.example'],
  ])('rejects unsafe %s (%s)', (key, value) => {
    expect(() => parseEnv({ ...test, [key]: value })).toThrow(key);
  });
});
