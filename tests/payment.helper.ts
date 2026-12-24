import { createHmac, randomBytes, randomUUID } from 'node:crypto';

export const newSecret = () => randomBytes(32).toString('base64url');
export const nowSeconds = () => Math.floor(Date.now() / 1000);
export function sign(
  secret: string,
  raw: string | Buffer,
  time = String(nowSeconds()),
) {
  const digest = createHmac('sha256', secret)
    .update(time + '.')
    .update(raw)
    .digest('hex');
  return 't=' + time + ',v1=' + digest;
}

export function payment(
  order_id: string,
  amount = 450,
  id: string = 'evt_' + randomUUID(),
) {
  return { id, type: 'payment.succeeded', data: { order_id, amount } };
}
