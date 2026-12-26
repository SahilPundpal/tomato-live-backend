import type { RequestHandler } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import type { LocationStore } from './rider.location.js';
import { coordinates, riderId } from './rider.schemas.js';

export function listOffersHandler(prisma: PrismaClient): RequestHandler {
  return async (req, res) => {
    const id = riderId.safeParse(req.params.id);
    if (!id.success) throw new ApiError('VALIDATION_ERROR');
    if (!req.user?.riderIsActive || id.data !== req.user.riderId)
      throw new ApiError('RIDER_NOT_FOUND');
    const offers = await prisma.$queryRaw<
      { offer_id: string; order_id: string }[]
    >`
   SELECT id AS offer_id, order_id FROM rider_offers
   WHERE rider_id=${id.data}::uuid AND status='PENDING' AND expires_at>clock_timestamp()
   ORDER BY expires_at,id`;
    res.set('Cache-Control', 'no-store').json({ offers });
  };
}

export function updateLocationHandler(
  store: LocationStore,
  notify: (id: string) => void,
): RequestHandler {
  return async (req, res) => {
    const id = riderId.safeParse(req.params.id);
    const point = coordinates.safeParse(req.body);
    if (!id.success || !point.success) throw new ApiError('VALIDATION_ERROR');
    if (!req.user?.riderIsActive || id.data !== req.user.riderId)
      throw new ApiError('RIDER_NOT_FOUND');
    const ms = await store.updateRiderLocation(id.data, point.data);
    notify(id.data);
    res.set('Cache-Control', 'no-store').json({
      rider_id: id.data,
      ...point.data,
      last_seen_at: new Date(ms).toISOString(),
    });
  };
}
