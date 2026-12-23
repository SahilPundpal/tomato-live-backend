import { randomBytes, randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT, UnsecuredJWT } from 'jose';
import { expect, it } from 'vitest';
import { parseJwtEnv } from '../../src/config/env.js';
import { Role } from '../../src/generated/prisma/enums.js';
import { issueToken, verifyToken } from '../../src/utils/jwt.js';

const config = { secret: randomBytes(32), expiresInSeconds: 3600 };
const user = { id: randomUUID(), role: Role.RIDER };
const now = Math.floor(Date.now() / 1000);
const claims = {
  sub: user.id,
  role: user.role,
  iat: now,
  exp: now + 3600,
  iss: 'tomato-live-backend',
  aud: 'tomato-live-api',
};

it('verifies a signed user UUID and role with the configured lifetime and only expected claims', async () => {
  const token = await issueToken(user, config);
  const payload = await verifyToken(token, config);
  const signed = await jwtVerify(token, config.secret, {
    algorithms: ['HS256'],
  });
  expect(Object.keys(signed.payload).sort()).toEqual(
    Object.keys(claims).sort(),
  );
  expect(payload).toEqual({ ...claims, iat: payload.iat, exp: payload.exp });
  expect(payload.exp - payload.iat).toBe(3600);
});

it('rejects a token signed by an unrelated key', async () => {
  const token = await issueToken(user, config);
  await expect(
    verifyToken(token, { ...config, secret: randomBytes(32) }),
  ).rejects.toThrow();
});

it.each([
  ['expired', { iat: now - 200, exp: now - 10 }],
  ['future issuance', { iat: now + 120 }],
  ['invalid role', { role: 'SUPERUSER' }],
  ['invalid subject', { sub: 'rider' }],
  ['missing subject', { sub: undefined }],
  ['missing role', { role: undefined }],
  ['missing expiration', { exp: undefined }],
  ['missing issuance', { iat: undefined }],
  ['invalid issuer', { iss: 'other' }],
  ['invalid audience', { aud: 'other' }],
  ['missing issuer', { iss: undefined }],
  ['missing audience', { aud: undefined }],
] as const)('rejects signed tokens with %s', async (_, patch) => {
  const token = await new SignJWT({ ...claims, ...patch })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(config.secret);
  await expect(verifyToken(token, config)).rejects.toThrow();
});

it('rejects algorithms outside the HS256 allowlist', async () => {
  const token = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS384' })
    .sign(config.secret);
  await expect(verifyToken(token, config)).rejects.toThrow();
});

it('rejects unsigned and malformed tokens', async () => {
  await expect(
    verifyToken(new UnsecuredJWT(claims).encode(), config),
  ).rejects.toThrow();
  await expect(verifyToken('invalid', config)).rejects.toThrow();
});

it('decodes a hex key, defaults to 24 hours and accepts a custom duration', () => {
  const JWT_SECRET = randomBytes(32).toString('hex');
  const parsed = parseJwtEnv({ JWT_SECRET });
  expect(parsed.expiresInSeconds).toBe(86400);
  expect(parsed.secret.length).toBe(32);
  expect(
    parseJwtEnv({ JWT_SECRET, JWT_EXPIRES_IN: '15m' }).expiresInSeconds,
  ).toBe(900);
});

it.each([undefined, '', randomBytes(31).toString('hex'), 'z'.repeat(64)])(
  'rejects missing or invalid key material without echoing it',
  (JWT_SECRET) => {
    const parse = () => parseJwtEnv({ JWT_SECRET });
    expect(parse).toThrow('JWT_SECRET');
    if (JWT_SECRET) expect(parse).not.toThrow(JWT_SECRET);
  },
);

it.each(['0s', '1.5h', 'forever', '8d', '-1h', ''])(
  'rejects invalid lifetime %s',
  (JWT_EXPIRES_IN) => {
    expect(() =>
      parseJwtEnv({
        JWT_SECRET: randomBytes(32).toString('hex'),
        JWT_EXPIRES_IN,
      }),
    ).toThrow('JWT_EXPIRES_IN');
  },
);
