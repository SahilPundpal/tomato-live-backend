import type { RequestHandler } from 'express';
import { ApiError } from '../../utils/apiError.js';
import type { LocationStore } from './rider.location.js';
import { coordinates, riderId } from './rider.schemas.js';

export function updateLocationHandler(store: LocationStore): RequestHandler {
  return async (req, res) => {
    const id = riderId.safeParse(req.params.id);
    const point = coordinates.safeParse(req.body);
    if (!id.success || !point.success) throw new ApiError('VALIDATION_ERROR');
    if (!req.user?.riderIsActive || id.data !== req.user.riderId)
      throw new ApiError('RIDER_NOT_FOUND');
    const ms = await store.updateRiderLocation(id.data, point.data);
    res.set('Cache-Control', 'no-store').json({
      rider_id: id.data,
      ...point.data,
      last_seen_at: new Date(ms).toISOString(),
    });
  };
}
