import request from 'supertest';
import { expect } from 'vitest';
import { createApp } from '../../src/app.js';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { sign } from '../payment.helper.js';
import { statusFixtures } from './status.fixtures.js';

export function paymentFixtures() {
  const fixtures = statusFixtures();
  const {
    app,
    prisma,
    webhook: { secret },
  } = fixtures;
  const post = (type = 'application/json', server = app) =>
    request(server).post('/api/payments/webhook').set('Content-Type', type);
  // Superagent forwards strings verbatim but JSON-serializes a Buffer.
  const send = (raw: string, header = sign(secret, raw), server = app) =>
    post('application/json', server).set('X-Signature', header).send(raw);
  const events = (orderId: string) =>
    prisma.paymentEvent.findMany({ where: { orderId } });
  async function withInstance(
    work: (server: typeof app, client: PrismaClient) => Promise<void>,
  ) {
    const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
    const db = createDatabase(env.DATABASE_URL);
    try {
      const server = createApp({
        postgres: db.check,
        redis: () => Promise.resolve(),
        auth: { prisma: db.prisma, jwt: fixtures.jwt },
        webhook: { ...fixtures.webhook },
      });
      await work(server, db.prisma);
    } finally {
      await db.close();
      expect(db.pool.totalCount).toBe(0);
    }
  }
  return { ...fixtures, secret, post, send, events, withInstance };
}
