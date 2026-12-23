import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect, it } from 'vitest';
import { authFixtures } from './auth.fixtures.js';

const { app, prisma, email } = authFixtures();
const password = '  spaces & symbols !  ';
const register = (data: object) =>
  request(app).post('/api/auth/register').send(data);
const conflict = {
  error: { code: 'EMAIL_ALREADY_EXISTS', message: 'Email already exists.' },
};

it('registers a normalized customer with only public fields and no profiles', async () => {
  const address = email();
  const result = await register({
    name: '  Test Customer ',
    email: ' ' + address.toUpperCase() + ' ',
    password,
  }).expect(201);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { rider: true, restaurant: true },
  });
  expect(result.body).toEqual({
    user: {
      id: user.id,
      name: 'Test Customer',
      email: address,
      role: 'CUSTOMER',
    },
  });
  expect(user.passwordHash?.startsWith('$argon2id$')).toBe(true);
  expect(user.passwordHash === password).toBe(false);
  expect(user.rider).toBeNull();
  expect(user.restaurant).toBeNull();
  expect(user.isActive).toBe(true);
});

it('rejects both exact and case-insensitive duplicates', async () => {
  const data = { name: 'Customer', email: email(), password };
  await register(data).expect(201);
  await register(data).expect(409, conflict);
  await register({ ...data, email: data.email.toUpperCase() }).expect(
    409,
    conflict,
  );
});

it('allows exactly one of two concurrent registrations for the same email', async () => {
  const data = { name: 'Customer', email: email(), password };
  const results = await Promise.all([register(data), register(data)]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(results.find((r) => r.status === 409)?.body).toEqual(conflict);
  expect(await prisma.user.count({ where: { email: data.email } })).toBe(1);
});

it.each([
  ['missing name', { name: undefined }],
  ['missing email', { email: undefined }],
  ['missing password', { password: undefined }],
  ['empty name', { name: '' }],
  ['blank name', { name: '    ' }],
  ['embedded control character', { name: 'Test\u0000Customer' }],
  ['long name', { name: 'x'.repeat(101) }],
  ['invalid email', { email: 'not-an-email' }],
  ['empty password', { password: '' }],
  ['blank password', { password: ' '.repeat(12) }],
  ['short password', { password: 'short' }],
  ['long password', { password: 'x'.repeat(129) }],
  ['non-string name', { name: 1 }],
  ['non-string email', { email: [] }],
  ['non-string password', { password: {} }],
  ['extra field', { extra: 1 }],
  ['admin role', { role: 'ADMIN' }],
  ['rider role', { role: 'RIDER' }],
  ['restaurant role', { role: 'RESTAURANT' }],
  ['explicit customer role', { role: 'CUSTOMER' }],
  ['isActive', { isActive: true }],
  ['passwordHash', { passwordHash: 'invalid' }],
  ['internal ID', { id: randomUUID() }],
] as const)('rejects %s and persists no account', async (_, invalid) => {
  const address = email();
  await register({
    name: 'Customer',
    email: address,
    password,
    ...invalid,
  }).expect(400, {
    error: { code: 'VALIDATION_ERROR', message: 'Invalid request data.' },
  });
  expect(await prisma.user.count({ where: { email: address } })).toBe(0);
});
