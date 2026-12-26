import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { lockOrder } from '../orders/order.lock.js';
import { canBatch } from './policy.js';

export const eligibleOrder = {
  status: 'READY',
  paymentStatus: 'PAID',
  assignment: null,
  offers: { none: { status: 'PENDING' } },
} satisfies Prisma.OrderWhereInput;

export const latestReadyEvent = {
  where: { eventType: 'ORDER_READY' },
  orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  take: 1,
  select: { id: true, status: true },
} satisfies Prisma.DispatchOutboxFindManyArgs;

async function databaseTime(tx: Prisma.TransactionClient) {
  // Never round a sub-millisecond instant up across a deadline.
  const [clock] = await tx.$queryRaw<
    { at: Date }[]
  >`SELECT date_trunc('milliseconds',clock_timestamp()) AS at`;
  return clock!.at;
}

// One candidate per transaction. A failed attempt never retains a lock on a
// previous rider while trying a second rider in a different distance order.
export async function reserveOffer(
  prisma: PrismaClient,
  orderId: string,
  riderId: string,
  eventId: string,
  batching = false,
) {
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const [eligible] = await tx.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM orders o WHERE o.id=${orderId}::uuid AND o.status='READY' AND o.payment_status='PAID'
        AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.order_id=o.id)
        AND NOT EXISTS (SELECT 1 FROM rider_offers f WHERE f.order_id=o.id AND f.status='PENDING')
        AND (SELECT e.id FROM dispatch_outbox e WHERE e.order_id=o.id AND e.event_type='ORDER_READY'
          ORDER BY e.created_at DESC,e.id DESC LIMIT 1)=${eventId}::uuid`;
      if (!eligible) return 'skip';
      const [rider] = await tx.$queryRaw<{ id: string }[]>`
   SELECT r.id FROM riders r JOIN users u ON r.user_id = u.id
   WHERE r.id = ${riderId}::uuid AND r.is_active AND u.is_active AND u.role = 'RIDER'
   FOR UPDATE OF r FOR SHARE OF u`;
      if (!rider) return 'next';
      if (batching && !(await canBatch(tx, riderId, orderId))) return 'next';
      const [reserved] = await tx.$queryRaw<{ at: Date }[]>`
   UPDATE riders SET reserved_offer_count = reserved_offer_count + 1, updated_at = clock_timestamp()
   WHERE id = ${riderId}::uuid AND is_active
     AND active_order_count::bigint + reserved_offer_count < capacity
     AND (NOT ${batching} OR active_order_count::bigint + reserved_offer_count < 2)
     RETURNING date_trunc('milliseconds',clock_timestamp()) AS at`;
      if (!reserved) return 'next';
      const { at } = reserved;
      return tx.riderOffer.create({
        data: {
          orderId,
          riderId,
          status: 'PENDING',
          offeredAt: at,
          createdAt: at,
          updatedAt: at,
          expiresAt: new Date(at.getTime() + 30000),
        },
        select: { id: true, expiresAt: true },
      });
    });
  } catch (error) {
    // A competing unique pending offer rolls back the entire increment.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    )
      return 'skip';
    throw error;
  }
}

export async function expireOffer(prisma: PrismaClient, offerId: string) {
  const offer = await prisma.riderOffer.findUnique({
    where: { id: offerId },
    select: { orderId: true, status: true },
  });
  if (offer?.status !== 'PENDING') return 0;
  const { orderId } = offer;
  return prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const [pending] = await tx.$queryRaw<
      { riderId: string; expiresAt: Date }[]
    >`
   SELECT rider_id AS "riderId", expires_at AS "expiresAt" FROM rider_offers
   WHERE id = ${offerId}::uuid AND order_id = ${orderId}::uuid AND status = 'PENDING' FOR UPDATE`;
    if (!pending) return 0;
    const { riderId } = pending;
    await tx.$queryRaw`SELECT id FROM riders WHERE id=${riderId}::uuid FOR UPDATE`;
    const at = await databaseTime(tx);
    const remaining = pending.expiresAt.getTime() - at.getTime();
    if (remaining > 0) return remaining;
    const expired = await tx.riderOffer.updateMany({
      where: { id: offerId, status: 'PENDING', expiresAt: { lte: at } },
      data: { status: 'EXPIRED', updatedAt: at },
    });
    if (!expired.count) return 0;
    const released = await tx.rider.updateMany({
      where: { id: riderId, reservedOfferCount: { gt: 0 } },
      data: { reservedOfferCount: { decrement: 1 } },
    });
    if (!released.count) throw new Error('Missing reserved capacity');
    if (
      await tx.order.findFirst({
        where: { id: orderId, ...eligibleOrder },
        select: { id: true },
      })
    ) {
      await tx.dispatchOutbox.create({
        data: {
          orderId,
          eventType: 'ORDER_READY',
          createdAt: at,
          availableAt: at,
        },
      });
    }
    return 0;
  });
}
