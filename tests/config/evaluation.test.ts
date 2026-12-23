import { expect, it } from 'vitest';
import { parseEnv } from '../../src/config/env.js';

const env = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://localhost/tomato_live',
  REDIS_URL: 'redis://localhost',
};

it.each([
  [undefined, false],
  ['false', false],
  ['true', true],
] as const)(
  'parses evaluation flag %s explicitly in production',
  (value, expected) => {
    expect(
      parseEnv({ ...env, ENABLE_EVAL_ENDPOINTS: value }).ENABLE_EVAL_ENDPOINTS,
    ).toBe(expected);
  },
);

it.each(['', '1', '0', 'yes', 'TRUE', ' false '])(
  'rejects invalid evaluation flag %s',
  (value) => {
    expect(() => parseEnv({ ...env, ENABLE_EVAL_ENDPOINTS: value })).toThrow(
      'ENABLE_EVAL_ENDPOINTS',
    );
  },
);
