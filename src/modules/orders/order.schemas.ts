import { z } from 'zod';
import { OrderStatus, Prisma } from '../../generated/prisma/client.js';

export const maxItems = 100;
export const maxAddressLength = 500;
export const maxUnitPrice = 9999999.99;
export const maxKeyLength = 128;
export const keyPattern = /^[\x20-\x2b\x2d-\x7e]+$/; // Printable ASCII except comma (combined headers).
export const keySchema = z.tuple([
  z.string().regex(keyPattern).trim().min(1).max(maxKeyLength),
]);
export const orderIdSchema = z.uuid();

function textField(max: number) {
  return z
    .string()
    .regex(/^\P{Cc}+$/u)
    .trim()
    .min(1)
    .max(max);
}

export const maxReasonLength = 500;
export const statusSchema = z
  .strictObject({
    status: z.enum(OrderStatus),
    reason: textField(maxReasonLength).optional(),
  })
  .refine(
    ({ status, reason }) =>
      status === OrderStatus.CANCELLED || reason === undefined,
  );
export type StatusInput = z.infer<typeof statusSchema>;

export const orderSchema = z.strictObject({
  restaurant_id: z.uuid(),
  items: z
    .array(
      z.strictObject({
        name: textField(150),
        quantity: z.int().min(1).max(999),
        unit_price: z
          .number()
          .min(0)
          .max(maxUnitPrice)
          .refine((value) => new Prisma.Decimal(value).decimalPlaces() <= 2),
      }),
    )
    .min(1)
    .max(maxItems),
  delivery_location: z.strictObject({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  delivery_address: textField(maxAddressLength),
});

export type OrderInput = z.infer<typeof orderSchema>;

// Node's JSON reviver exposes the original literal. Reject precision loss
// before Zod sees a rounded number (e.g. 1.00000000000000001 becoming 1).
export function orderReviver(
  _key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (typeof value !== 'number' || !context?.source) return value;
  const source = context.source;
  if (value === 0 && /[1-9]/.test(source.split(/e/i)[0] ?? '')) return null;
  return new Prisma.Decimal(source).equals(value) ? value : null;
}
