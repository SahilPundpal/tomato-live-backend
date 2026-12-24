import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import { exactNumberReviver } from '../../utils/exactNumberReviver.js';
import { maxTotal } from '../orders/order.money.js';

export const maxEventIdLength = 255;
const paymentSchema = z.strictObject({
  id: z
    .string()
    .max(maxEventIdLength)
    .regex(/^[^\p{Cc}\p{Cs}]+$/u)
    .refine((value) => value.trim().length > 0),
  type: z.literal('payment.succeeded'),
  data: z.strictObject({
    order_id: z.uuid(),
    amount: z
      .number()
      .min(0)
      .transform((value) => new Prisma.Decimal(value))
      .refine((amount) => amount.lte(maxTotal) && amount.decimalPlaces() <= 2),
  }),
});
export type PaymentInput = z.infer<typeof paymentSchema>;

export function parsePayment(body: Buffer) {
  let payload: unknown;
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(body);
    payload = JSON.parse(text, exactNumberReviver);
  } catch {
    throw new ApiError('INVALID_JSON');
  }
  const result = paymentSchema.safeParse(payload);
  if (!result.success) throw new ApiError('VALIDATION_ERROR');
  return result.data;
}
