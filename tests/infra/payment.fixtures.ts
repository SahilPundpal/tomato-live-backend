import request from 'supertest';
import { sign } from '../payment.helper.js';
import { statusFixtures } from './status.fixtures.js';

export function paymentFixtures() {
  const fixtures = statusFixtures();
  const {
    app,
    prisma,
    webhook: { secret },
  } = fixtures;
  const post = (type = 'application/json') =>
    request(app).post('/api/payments/webhook').set('Content-Type', type);
  // Superagent forwards strings verbatim but JSON-serializes a Buffer.
  const send = (raw: string, header = sign(secret, raw)) =>
    post().set('X-Signature', header).send(raw);
  const events = (orderId: string) =>
    prisma.paymentEvent.findMany({ where: { orderId } });
  return { ...fixtures, secret, post, send, events };
}
