import type { RequestHandler } from 'express';
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import { lockOrder } from '../orders/order.lock.js';
import { riderId } from './rider.schemas.js';
import { assignedRoute } from '../dispatch/policy.js';

export function acceptHandler(
  prisma: PrismaClient,
  notify: (orderId: string) => void,
  batching: boolean,
): RequestHandler {
  return async (req, res) => {
    const rider = riderId.safeParse(req.params.id);
    const offer = riderId.safeParse(req.params.offerId);
    if (!rider.success || !offer.success)
      throw new ApiError('VALIDATION_ERROR');
    if (!req.user?.riderIsActive || req.user.riderId !== rider.data)
      throw new ApiError('RIDER_NOT_FOUND');
    const result = await acceptOffer(
      prisma,
      req.user.id,
      rider.data,
      offer.data,
      batching,
    );
    notify(result.id);
    res.set('Cache-Control', 'no-store').json(result);
  };
}

async function acceptOffer(
  prisma: PrismaClient,
  userId: string,
  rider: string,
  id: string,
  batching: boolean,
) {
  // Discovery only. All decisions are made again after locking in expiry order.
  const found = await prisma.riderOffer.findFirst({
    where: { id, riderId: rider },
    select: { orderId: true },
  });
  if (!found) throw new ApiError('OFFER_NOT_FOUND');
  const { orderId } = found;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockOrder(tx, orderId);
      const [locked] = await tx.$queryRaw<{ id: string }[]>`
 SELECT id FROM rider_offers WHERE id=${id}::uuid AND order_id=${orderId}::uuid
 AND rider_id=${rider}::uuid AND status='PENDING' FOR UPDATE`;
      if (!locked) throw new ApiError('OFFER_UNAVAILABLE');
      const [profile] = await tx.$queryRaw<{ id: string }[]>`
 SELECT r.id FROM riders r JOIN users u ON u.id=r.user_id
 WHERE r.id=${rider}::uuid AND u.id=${userId}::uuid AND r.is_active AND u.is_active AND u.role='RIDER'
 FOR UPDATE OF r FOR SHARE OF u`;
      if (!profile) throw new ApiError('RIDER_NOT_FOUND');
      const order = await tx.order.findFirst({
        where: {
          id: orderId,
          status: 'READY',
          paymentStatus: 'PAID',
          assignment: null,
        },
        select: { status: true, total: true },
      });
      if (!order) throw new ApiError('OFFER_UNAVAILABLE');
      // One database instant after waiting for every lock. Equality is already too late.
      const [win] = await tx.$queryRaw<{ at: Date }[]>`
 WITH instant AS MATERIALIZED (SELECT clock_timestamp() AS at)
 UPDATE rider_offers SET status='ACCEPTED',responded_at=date_trunc('milliseconds',instant.at),updated_at=instant.at
 FROM instant WHERE id=${id}::uuid AND status='PENDING' AND expires_at>instant.at
 RETURNING responded_at AS at`;
      if (!win) throw new ApiError('OFFER_UNAVAILABLE');
      const slot = await tx.rider.updateMany({
        where: { id: rider, reservedOfferCount: { gt: 0 } },
        data: {
          reservedOfferCount: { decrement: 1 },
          activeOrderCount: { increment: 1 },
        },
      });
      if (slot.count !== 1) throw new ApiError('RIDER_WORKLOAD_CONFLICT');
      const assignment = await tx.assignment.create({
        data: { orderId, riderId: rider, offerId: id, assignedAt: win.at },
      });
      const route = batching ? await assignedRoute(tx, rider) : null;
      return {
        id: orderId,
        order_id: orderId,
        status: order.status,
        total: order.total.toNumber(),
        offer_id: id,
        assignment_id: assignment.id,
        ...(route ? { route } : {}),
      };
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    )
      throw new ApiError('OFFER_UNAVAILABLE');
    throw error;
  }
}
