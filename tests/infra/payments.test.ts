import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { expect, it, vi } from 'vitest';
import { newSecret, nowSeconds, payment, sign } from '../payment.helper.js';
import { paymentFixtures } from './payment.fixtures.js';

const { app, scenario, change, prisma, secret, post, send, events } =
  paymentFixtures();

it('records a signed payment without JWT and unlocks restaurant acceptance', async () => {
  const s = await scenario();
  expect(await s.read()).toMatchObject({
    status: 'PLACED',
    paymentStatus: 'PENDING',
    paidAt: null,
  });
  const accept = () => change(s.id, s.restaurant.token, 'ACCEPTED');
  expect((await accept().expect(409)).body).toMatchObject({
    error: { code: 'PAYMENT_REQUIRED' },
  });
  const event = payment(s.id, 450, ' evt_🍅_' + randomUUID() + ' ');
  const raw =
    JSON.stringify(
      { type: event.type, data: event.data, id: event.id },
      null,
      2,
    ) + '\n';
  await post('application/json; charset=UTF-8')
    .set('X-Signature', sign(secret, raw))
    .send(raw)
    .expect(200, { received: true, order_id: s.id, payment_status: 'PAID' });
  const paid = await s.read();
  expect(paid).toMatchObject({
    status: 'PLACED',
    paymentStatus: 'PAID',
    acceptedAt: null,
    outboxEvents: [],
    assignment: null,
  });
  expect(paid.paidAt).toBeInstanceOf(Date);
  expect(paid.updatedAt).toEqual(paid.paidAt);
  expect(await s.history()).toHaveLength(1);
  const rows = await events(s.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    orderId: s.id,
    providerEventId: event.id,
    eventType: event.type,
    processedAt: paid.paidAt,
  });
  expect(rows[0]?.amount.toFixed(2)).toBe('450.00');
  await accept().expect(200);
  expect(await s.read()).toMatchObject({
    status: 'ACCEPTED',
    paymentStatus: 'PAID',
    paidAt: paid.paidAt,
  });
  expect(await events(s.id)).toEqual(rows);
}, 20000);

it('authenticates original bytes before parsing JSON or starting payment transactions', async () => {
  const s = await scenario();
  const before = await s.read();
  const raw = JSON.stringify(payment(s.id));
  const header = sign(secret, raw);
  const tx = vi.spyOn(prisma, '$transaction');
  try {
    for (const req of [
      post().send(raw),
      post().auth(s.customer.token, { type: 'bearer' }).send(raw),
      send(raw, header.slice(0, -1) + (header.endsWith('0') ? '1' : '0')),
      send(raw, sign(newSecret(), raw)),
      send(raw + '\n', header),
      send('{', header),
      send(raw, sign(secret, raw, String(nowSeconds() - 600))),
      send(raw, sign(secret, raw, String(nowSeconds() + 600))),
    ]) {
      const res = await req.expect(401);
      expect(res.body).toEqual({
        error: {
          code: 'INVALID_WEBHOOK_SIGNATURE',
          message: 'Invalid webhook signature or timestamp.',
        },
      });
      expect(res.headers).not.toHaveProperty('www-authenticate');
    }
    expect(tx).not.toHaveBeenCalled();
  } finally {
    tx.mockRestore();
  }
  expect(await s.read()).toEqual(before);
  expect(await events(s.id)).toEqual([]);
});

it.each([
  ['non-JSON', 'text/plain', 'identity'],
  ['legacy charset', 'application/json; charset=latin1', 'identity'],
  ['compressed', 'application/json', 'gzip'],
  [
    'duplicate charset',
    'application/json; charset=utf-8; charset=utf-8',
    'identity',
  ],
])('rejects %s transport', async (_, type, encoding) => {
  const raw = JSON.stringify(payment(randomUUID()));
  const res = await post(type)
    .set('Content-Encoding', encoding)
    .set('X-Signature', sign(secret, raw))
    .send(raw)
    .expect(415);
  expect(res.body).toMatchObject({ error: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
});
it('rejects over 64 KiB before JSON parsing', async () => {
  const res = await send(' '.repeat(65537)).expect(413);
  expect(res.body).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
});
it('distinguishes malformed signed JSON from invalid signatures', async () => {
  for (const raw of ['{', '']) {
    const res = await send(raw).expect(400);
    expect(res.body).toMatchObject({ error: { code: 'INVALID_JSON' } });
  }
});
it('rejects signed invalid UTF-8 and repeated header lines on the wire', async () => {
  // Use Node HTTP for binary bytes and physically separate header lines.
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing HTTP address');
    const s = await scenario();
    const before = await s.read();
    const raw = Buffer.from(JSON.stringify(payment(s.id)));
    const signature = sign(secret, raw);
    const invalid = Buffer.from([34, 255, 34]);
    for (const [body, headers, status, code] of [
      [invalid, [sign(secret, invalid)], 400, 'INVALID_JSON'],
      [raw, [signature, signature], 401, 'INVALID_WEBHOOK_SIGNATURE'],
      [raw, signature.split(','), 401, 'INVALID_WEBHOOK_SIGNATURE'],
    ] as const) {
      const req = request({
        host: '127.0.0.1',
        port: address.port,
        method: 'POST',
        path: '/api/payments/webhook',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': [...headers],
        },
      });
      const result = new Promise<{ status: number | undefined; text: string }>(
        (resolve, reject) => {
          req.on('error', reject).on('response', (res) => {
            let text = '';
            res
              .setEncoding('utf8')
              .on('data', (chunk: string) => {
                text += chunk;
              })
              .on('end', () => resolve({ status: res.statusCode, text }))
              .on('error', reject);
          });
        },
      );
      req.end(body);
      const response = await result;
      expect(response.status).toBe(status);
      expect(JSON.parse(response.text)).toMatchObject({ error: { code } });
    }
    expect(await s.read()).toEqual(before);
    expect(await events(s.id)).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
it('rejects an unknown order', async () => {
  const res = await send(JSON.stringify(payment(randomUUID()))).expect(404);
  expect(res.body).toMatchObject({ error: { code: 'ORDER_NOT_FOUND' } });
});
const example = payment(randomUUID());
it.each(
  [
    null,
    [],
    {},
    { ...example, id: undefined },
    { ...example, id: '' },
    { ...example, id: '  ' },
    { ...example, id: 'evt\u0000' },
    { ...example, id: 'x'.repeat(256) },
    { ...example, id: 123 },
    { ...example, id: '\ud800' },
    { ...example, type: undefined },
    { ...example, type: 'payment.failed' },
    { ...example, data: undefined },
    { ...example, data: { amount: 450 } },
    { ...example, data: { ...example.data, order_id: 'bad' } },
    ...[
      'paymentStatus',
      'orderStatus',
      'customerId',
      'restaurantId',
      'paidAt',
      'processedAt',
    ].flatMap((field) => [
      { ...example, [field]: true },
      { ...example, data: { ...example.data, [field]: true } },
    ]),
  ].map((value) => ({ value })),
)('rejects invalid signed payload case %#', async ({ value }) => {
  const res = await send(JSON.stringify(value)).expect(400);
  expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
});
it.each([
  'null',
  '-0.01',
  '"450"',
  '0.001',
  '1e999',
  '1e-999',
  '450.000000000000000001',
  '10000000000',
  '9007199254740993',
  'true',
  '',
])('rejects invalid amount literal %s', async (literal) => {
  const s = await scenario();
  const before = await s.read();
  const raw = JSON.stringify(payment(s.id)).replace(
    ',"amount":450',
    literal ? ',"amount":' + literal : '',
  );
  const res = await send(raw).expect(400);
  expect(res.body).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
  expect(await s.read()).toEqual(before);
  expect(await events(s.id)).toEqual([]);
});

it.each([0, 0.3, 9999999999.99])(
  'matches exactly %s rupees',
  async (amount) => {
    const s =
      amount === 9999999999.99
        ? await scenario(0, [
            { name: 'Bulk', quantity: 999, unit_price: 9999999.99 },
            { name: 'Extra', quantity: 1, unit_price: 9999999.99 },
            { name: 'Small', quantity: 1, unit_price: 9.99 },
          ])
        : await scenario(amount === 0 ? 0 : 0.1);
    await send(JSON.stringify(payment(s.id, amount))).expect(200);
    const row = await s.read();
    expect(row.paymentStatus).toBe('PAID');
    expect((await events(s.id))[0]?.amount.equals(row.total)).toBe(true);
  },
);

it.each([449.99, 450.01])(
  'rejects a one-paisa discrepancy at %s',
  async (amount) => {
    const s = await scenario();
    const before = await s.read();
    const event = payment(s.id, amount);
    const res = await send(JSON.stringify(event)).expect(409);
    expect(res.body).toMatchObject({
      error: { code: 'PAYMENT_AMOUNT_MISMATCH' },
    });
    expect(await s.read()).toEqual(before);
    expect(await events(s.id)).toEqual([]);
    await send(JSON.stringify(payment(s.id, 450, event.id))).expect(200);
  },
);

it('rejects exact, re-signed and altered replays and preserves both orders', async () => {
  const s = await scenario();
  const other = await scenario();
  const initial = await other.read();
  const event = payment(s.id);
  const raw = JSON.stringify(event);
  const header = sign(secret, raw, String(nowSeconds() - 5));
  await send(raw, header).expect(200);
  const paid = await s.read();
  const rows = await events(s.id);
  expect(rows).toHaveLength(1);
  for (const req of [
    send(raw, header),
    send(raw),
    send(JSON.stringify(payment(s.id, 449, event.id))),
    send(JSON.stringify(payment(other.id, 450, event.id))),
  ]) {
    const resp = await req.expect(409);
    expect(resp.body).toEqual({
      error: {
        code: 'PAYMENT_EVENT_ALREADY_PROCESSED',
        message: 'This payment event has already been processed.',
      },
    });
  }
  const res = await send(JSON.stringify(payment(s.id))).expect(409);
  expect(res.body).toMatchObject({ error: { code: 'ORDER_ALREADY_PAID' } });
  expect(await s.read()).toEqual(paid);
  expect(await events(s.id)).toEqual(rows);
  expect(await other.read()).toEqual(initial);
  expect(await events(other.id)).toEqual([]);
});
it.each([
  'CANCELLED',
  'REFUNDED',
  'FAILED',
  'DELIVERED',
  'existing timestamp',
] as const)('never overwrites %s', async (state) => {
  const s = await scenario();
  if (state === 'CANCELLED')
    await change(s.id, s.customer.token, 'CANCELLED').expect(200);
  else
    await prisma.order.update({
      where: s.where,
      data:
        state === 'existing timestamp'
          ? { paidAt: new Date() }
          : state === 'DELIVERED'
            ? { status: state }
            : { paymentStatus: state },
    });
  const before = await s.read();
  const history = await s.history();
  const res = await send(JSON.stringify(payment(s.id))).expect(409);
  expect(res.body).toMatchObject({ error: { code: 'PAYMENT_NOT_ALLOWED' } });
  expect(await s.read()).toEqual(before);
  expect(await s.history()).toEqual(history);
  expect(await events(s.id)).toEqual([]);
});

it('preserves successful payment on a later allowed cancellation', async () => {
  const s = await scenario();
  await send(JSON.stringify(payment(s.id))).expect(200);
  const { paidAt } = await s.read();
  await change(s.id, s.customer.token, 'CANCELLED').expect(200);
  expect(await s.read()).toMatchObject({
    status: 'CANCELLED',
    paymentStatus: 'PAID',
    paidAt,
  });
  expect(await events(s.id)).toHaveLength(1);
});
