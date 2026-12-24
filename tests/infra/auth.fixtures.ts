import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterAll, afterEach } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import { Role } from '../../src/generated/prisma/enums.js';
import { newSecret } from '../payment.helper.js';

export function authFixtures() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
  const database = createDatabase(env.DATABASE_URL);
  const { prisma } = database;
  const jwt = { secret: randomBytes(32), expiresInSeconds: 3600 };
  const auth = { prisma, jwt };
  const webhook = { secret: newSecret(), toleranceSeconds: 300 };
  const app = createApp({
    webhook,
    postgres: database.check,
    redis: () => Promise.resolve(),
    auth,
  });
  const emails = new Set<string>();

  function email() {
    const value = randomUUID() + '@example.test';
    emails.add(value);
    return value;
  }

  async function account(
    role: Role,
    passwordHash: string | null = null,
    isActive = true,
  ) {
    return prisma.user.create({
      data: {
        name: 'Test account',
        email: email(),
        role,
        passwordHash,
        isActive,
        rider: role === Role.RIDER ? { create: {} } : undefined,
        restaurant:
          role === Role.RESTAURANT
            ? { create: { name: 'Cafe', latitude: 19, longitude: 73 } }
            : undefined,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        rider: { select: { id: true } },
        restaurant: { select: { id: true } },
      },
    });
  }

  afterEach(async () => {
    const users = await prisma.user.findMany({
      where: { email: { in: [...emails] } },
      select: { id: true },
    });
    for (const { id } of users) {
      await prisma.$transaction([
        prisma.rider.deleteMany({ where: { userId: id } }),
        prisma.restaurant.deleteMany({ where: { userId: id } }),
        prisma.user.delete({ where: { id } }),
      ]);
    }
    emails.clear();
  });
  afterAll(() => database.close());

  return { app, prisma, jwt, auth, email, account, webhook };
}
