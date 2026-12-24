import { z } from 'zod';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import { lockOrder, orderWriteTime } from '../orders/order.lock.js';
import type { PaymentInput } from './payment.schemas.js';

const duplicateEvent = z.object({
  modelName: z.literal('PaymentEvent'),
  driverAdapterError: z.object({
    cause: z.object({
      constraint: z.union([
        z.object({ index: z.literal('payment_events_provider_event_id_key') }),
        z.object({ fields: z.tuple([z.literal('provider_event_id')]) }),
      ]),
    }),
  }),
});

export async function processPayment(
  prisma: PrismaClient,
  event: PaymentInput,
) {
  const {
    id: providerEventId,
    type: eventType,
    data: { order_id: orderId, amount },
  } = event;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const existing = await tx.paymentEvent.findUnique({
        where: { providerEventId },
        select: { id: true },
      });
      if (existing) throw new ApiError('PAYMENT_EVENT_ALREADY_PROCESSED');
      const where = { id: orderId };
      const order = await tx.order.findUniqueOrThrow({
        where,
        select: {
          total: true,
          status: true,
          paymentStatus: true,
          paidAt: true,
        },
      });
      if (!order.total.equals(amount))
        throw new ApiError('PAYMENT_AMOUNT_MISMATCH');
      if (order.paymentStatus === 'PAID')
        throw new ApiError('ORDER_ALREADY_PAID');
      if (
        order.status !== 'PLACED' ||
        order.paymentStatus !== 'PENDING' ||
        order.paidAt !== null
      )
        throw new ApiError('PAYMENT_NOT_ALLOWED');
      const at = await orderWriteTime(tx, orderId);
      await tx.paymentEvent.create({
        data: {
          providerEventId,
          eventType,
          orderId,
          amount,
          processedAt: at,
          createdAt: at,
        },
        select: { id: true },
      });
      return tx.order.update({
        where,
        data: { paymentStatus: 'PAID', paidAt: at, updatedAt: at },
        select: { id: true, paymentStatus: true },
      });
    });
  } catch (error) {
    // Separate orders can race for one provider ID. PostgreSQL has rolled back the loser.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002' &&
      duplicateEvent.safeParse(error.meta).success
    )
      throw new ApiError('PAYMENT_EVENT_ALREADY_PROCESSED');
    throw error;
  }
}
