import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookConfig } from '../../config/env.js';
import { ApiError } from '../../utils/apiError.js';

function invalid(): never {
  throw new ApiError('INVALID_WEBHOOK_SIGNATURE');
}

export function parseSignature(headers: string[] | undefined) {
  if (headers?.length !== 1) return invalid();
  const parts = headers[0]?.split(',');
  if (parts?.length !== 2) return invalid();
  let timestamp: string | undefined;
  let hex: string | undefined;
  for (const part of parts) {
    const field = part.replace(/^[ \t]+|[ \t]+$/g, '');
    if (/^t=\d+$/.test(field)) timestamp = field.slice(2);
    else if (/^v1=[a-fA-F0-9]{64}$/.test(field)) hex = field.slice(3);
    else return invalid();
  }
  if (!timestamp || !hex || !Number.isSafeInteger(Number(timestamp)))
    return invalid();
  return { timestamp, digest: Buffer.from(hex, 'hex') };
}

export function verifySignature(
  headers: string[] | undefined,
  body: Buffer,
  config: WebhookConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
) {
  const { timestamp, digest } = parseSignature(headers);
  if (Math.abs(nowSeconds - Number(timestamp)) > config.toleranceSeconds)
    invalid();
  const expected = createHmac('sha256', config.secret)
    .update(timestamp + '.', 'ascii')
    .update(body)
    .digest();
  if (digest.length !== expected.length || !timingSafeEqual(digest, expected))
    invalid();
}
