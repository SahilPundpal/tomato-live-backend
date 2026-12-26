import { randomBytes, randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import request from 'supertest';
import { beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Role } from '../../src/generated/prisma/enums.js';
import { hashPassword } from '../../src/utils/password.js';
import { issueToken } from '../../src/utils/jwt.js';
import { authFixtures } from './auth.fixtures.js';

const { app, prisma, jwt, email, account } = authFixtures();
const password = '  ' + randomUUID() + ' ! ';
let hash: string;
beforeAll(async () => {
  hash = await hashPassword(password);
});
const login = (data: object) => request(app).post('/api/auth/login').send(data);
const me = (token: string) =>
  request(app)
    .get('/api/auth/me')
    .set('Authorization', 'Bearer ' + token);
const unauthorized = {
  error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
};
const invalid = {
  error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' },
};

it.each(Object.values(Role))(
  'logs in a %s and retrieves the correct user and distinct profile IDs',
  async (role) => {
    const { rider, restaurant, ...user } = await account(role, hash);
    const result = await login({
      email: ' ' + user.email.toUpperCase() + ' ',
      password,
    }).expect(200);
    const body = z
      .strictObject({ token: z.string().min(1), user: z.unknown() })
      .parse(result.body);
    expect(body.user).toEqual(user);
    const profile =
      role === Role.RIDER
        ? { riderId: rider?.id }
        : role === Role.RESTAURANT
          ? { restaurantId: restaurant?.id }
          : {};
    if (role === Role.RIDER || role === Role.RESTAURANT) {
      const profileId = rider?.id ?? restaurant?.id;
      expect(profileId).toBeDefined();
      expect(profileId).not.toBe(user.id);
    }
    await me(body.token).expect(200, { user: { ...user, ...profile } });
  },
);

it('uses the password exactly as registered, including spaces and special characters', async () => {
  const data = { email: email(), password };
  await request(app)
    .post('/api/auth/register')
    .send({ ...data, name: 'Customer' })
    .expect(201);
  await login(data).expect(200);
  await login({ ...data, password: password.trim() }).expect(401, invalid);
});

it.each(['wrong password', 'unknown email', 'inactive', 'no login hash'])(
  'uses identical credential errors for %s',
  async (reason) => {
    const address =
      reason === 'unknown email'
        ? email()
        : (
            await account(
              Role.CUSTOMER,
              reason === 'no login hash' ? null : hash,
              reason !== 'inactive',
            )
          ).email;
    await login({
      email: address,
      password: reason === 'wrong password' ? randomUUID() : password,
    }).expect(401, invalid);
  },
);

it.each([
  { email: 'invalid' },
  { email: undefined },
  { password: undefined },
  { password: 'short' },
  { password: ' '.repeat(9) },
  { password: 12 },
  { password: 'x'.repeat(129) },
  { role: 'ADMIN' },
])('rejects invalid login input %#', async (patch) => {
  await login({ email: email(), password, ...patch }).expect(400, {
    error: { code: 'VALIDATION_ERROR', message: 'Invalid request data.' },
  });
});

it('accepts an explicitly issued token for a non-login actor and returns the current name', async () => {
  const { id, email, role } = await account(Role.CUSTOMER);
  const token = await issueToken({ id, role }, jwt);
  await prisma.user.update({ where: { id }, data: { name: 'Updated' } });
  await me(token).expect(200, { user: { id, email, name: 'Updated', role } });
});

it.each(['deleted', 'deactivated', 'role changed'])(
  'rejects a previously valid token after account is %s',
  async (change) => {
    const user = await account(Role.CUSTOMER);
    const token = await issueToken(user, jwt);
    const where = { id: user.id };
    if (change === 'deleted') await prisma.user.delete({ where });
    else
      await prisma.user.update({
        where,
        data:
          change === 'deactivated' ? { isActive: false } : { role: Role.ADMIN },
      });
    await me(token).expect(401, unauthorized);
  },
);

it.each([
  undefined,
  'Bearer',
  'Bearer ',
  'Bearer invalid',
  'Basic invalid',
  'Bearer one two',
  'invalid',
])('rejects invalid authorization header %#', async (header) => {
  const req = request(app).get('/api/auth/me');
  if (header !== undefined) req.set('Authorization', header);
  await req.expect(401, unauthorized);
});

it('rejects expired and incorrectly signed tokens at the route', async () => {
  const user = await account(Role.CUSTOMER);
  const token = await new SignJWT({ role: user.role })
    .setSubject(user.id)
    .setIssuer('tomato-live-backend')
    .setAudience('tomato-live-api')
    .setIssuedAt(1)
    .setExpirationTime(2)
    .setProtectedHeader({ alg: 'HS256' })
    .sign(jwt.secret);
  await me(token).expect(401, unauthorized);
  await me(await issueToken(user, { ...jwt, secret: randomBytes(32) })).expect(
    401,
    unauthorized,
  );
});

it('returns a generic 500 for database failures in registration, login and identity lookup', async () => {
  const token = await issueToken(
    { id: randomUUID(), role: Role.CUSTOMER },
    jwt,
  );
  const error = new Error('private database details');
  const expected = {
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  };
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.spyOn(prisma.user, 'findUnique').mockRejectedValue(error);
    vi.spyOn(prisma.user, 'create').mockRejectedValue(error);
    vi.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(error);
    await me(token).expect(500, expected);
    await login({ email: email(), password }).expect(500, expected);
    await request(app)
      .post('/api/auth/register')
      .send({ name: 'Customer', email: email(), password })
      .expect(500, expected);
    expect(JSON.stringify(logs.mock.calls)).not.toContain(
      'private database details',
    );
  } finally {
    vi.restoreAllMocks();
  }
});
