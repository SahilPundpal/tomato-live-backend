import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/utils/password.js';

const password = '  ' + randomUUID() + ' !  ';

it('uses salted Argon2id with a new salt per password hash', async () => {
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  expect(first.startsWith('$argon2id$')).toBe(true);
  expect(first.includes(password)).toBe(false);
  expect(first.split('$')[4] === second.split('$')[4]).toBe(false);
});

it('only accepts the exact original password including surrounding spaces', async () => {
  const hash = await hashPassword(password);
  expect(await verifyPassword(hash, password)).toBe(true);
  expect(await verifyPassword(hash, password.trim())).toBe(false);
});

it('rejects a missing password hash', async () => {
  expect(await verifyPassword(null, password)).toBe(false);
});
