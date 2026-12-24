import { it, expect } from 'vitest';
import { parseWebhookEnv } from '../../src/config/env.js';
import {
  parseSignature,
  verifySignature,
} from '../../src/modules/payments/payment.signature.js';
import { newSecret, sign } from '../payment.helper.js';

const secret = ' ₹' + newSecret() + ' ';
const config = { secret, toleranceSeconds: 300 };
const now = 1798100000;
const raw = Buffer.from('{"a":1,"b":2}');
const valid = sign(secret, raw, String(now));
const invalid = { code: 'INVALID_WEBHOOK_SIGNATURE', status: 401 };

it('preserves the entire UTF-8 key and defaults to five minutes', () => {
  const result = parseWebhookEnv({ PAYMENT_WEBHOOK_SECRET: secret });
  expect(result.secret === secret).toBe(true);
  expect(result.toleranceSeconds).toBe(300);
  expect(
    parseWebhookEnv({
      PAYMENT_WEBHOOK_SECRET: '₹',
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '1',
    }).toleranceSeconds,
  ).toBe(1);
});
it.each([undefined, '', '   ', 'replace_me', 'changeme'])(
  'rejects missing or placeholder secrets case %#',
  (value) => {
    expect(() => parseWebhookEnv({ PAYMENT_WEBHOOK_SECRET: value })).toThrow(
      /PAYMENT_WEBHOOK_SECRET/,
    );
  },
);
it('rejects reuse of the JWT key', () => {
  expect(() =>
    parseWebhookEnv({ PAYMENT_WEBHOOK_SECRET: secret, JWT_SECRET: secret }),
  ).toThrow(/PAYMENT_WEBHOOK_SECRET/);
});
it.each(['', '-1', '1.5', '0', '3601', 'Infinity'])(
  'rejects invalid tolerance %s',
  (value) => {
    expect(() =>
      parseWebhookEnv({
        PAYMENT_WEBHOOK_SECRET: secret,
        PAYMENT_WEBHOOK_TOLERANCE_SECONDS: value,
      }),
    ).toThrow(/PAYMENT_WEBHOOK_TOLERANCE_SECONDS/);
  },
);
const t = 't=' + now;
const v = 'v1=' + 'a'.repeat(64);
it.each(
  [
    undefined,
    [],
    [''],
    [valid, valid],
    [t, v],
    [t],
    [v],
    ['t=,' + v],
    [t + ',v1='],
    [t + ',' + v.slice(0, -1)],
    [t + ',' + v + 'a'],
    [t + ',' + v.slice(0, -1) + 'z'],
    [t + ',' + t + ',' + v],
    [t + ',' + v + ',' + v],
    [t + ',v2=' + v.slice(3)],
    [t + ',' + v + ',other=a'],
    [t + ',,' + v],
    [t + ',' + v + ','],
    ...['-1', '1.1', '+1', '1e3', '9007199254740992', '1 1'].map((s) => [
      't=' + s + ',' + v,
    ]),
  ].map((headers) => ({ headers })),
)('rejects malformed signature case %#', ({ headers }) => {
  expect(() => parseSignature(headers)).toThrowError(
    expect.objectContaining(invalid),
  );
});
it('accepts separator whitespace, uppercase hex and signs the original timestamp digits', () => {
  const header = sign(secret, raw, '0' + now).replace(
    /,v1=(.*)/,
    (_, hex: string) => ' ,  v1=' + hex.toUpperCase(),
  );
  verifySignature([header], raw, config, now);
});
it.each([-300, 0, 300])('accepts clock offset %i', (delta) => {
  verifySignature([sign(secret, raw, String(now + delta))], raw, config, now);
});
it.each([-301, 301, -86400, 86400])('rejects clock offset %i', (delta) => {
  expect(() =>
    verifySignature([sign(secret, raw, String(now + delta))], raw, config, now),
  ).toThrowError(expect.objectContaining(invalid));
});
it('uses the configured window', () => {
  expect(() =>
    verifySignature([valid], raw, { secret, toleranceSeconds: 2 }, now + 3),
  ).toThrowError(expect.objectContaining(invalid));
});
it('rejects an incorrect digest', () => {
  expect(() => verifySignature([t + ',' + v], raw, config, now)).toThrowError(
    expect.objectContaining(invalid),
  );
});
it('rejects a different secret', () => {
  expect(() =>
    verifySignature([valid], raw, { ...config, secret: newSecret() }, now),
  ).toThrowError(expect.objectContaining(invalid));
});
it.each([
  '{ "a": 1, "b": 2 }',
  '{"b":2,"a":1}',
  '{"a":"🍅"}',
  raw.toString() + '\n',
])('authenticates the exact bytes case %#', (s) => {
  const bytes = Buffer.from(s);
  verifySignature([sign(secret, bytes, String(now))], bytes, config, now);
  expect(() => verifySignature([valid], bytes, config, now)).toThrowError(
    expect.objectContaining(invalid),
  );
});
