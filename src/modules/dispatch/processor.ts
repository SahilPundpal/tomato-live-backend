import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { LocationStore } from '../riders/rider.location.js';
import { findNearestEligibleRiders } from '../riders/rider.selection.js';
import { maxGeoCandidates } from '../riders/rider.schemas.js';
import { surgeRadius } from './policy.js';
import {
  eligibleOrder,
  expireOffer,
  reserveOffer,
  latestReadyEvent,
} from './offers.js';

const payload = z.strictObject({ eventId: z.uuid(), orderId: z.uuid() });
export type DispatchJob = z.infer<typeof payload>;
const expiration = z.strictObject({ offerId: z.uuid() });
export type ExpirationJob = z.infer<typeof expiration>;

// Publication and acknowledgement can race. Workers may see an unacknowledged event.
export async function eligibleEvent(prisma: PrismaClient, eventId: string) {
  const event = await prisma.dispatchOutbox.findFirst({
    where: {
      id: eventId,
      eventType: 'ORDER_READY',
      order: eligibleOrder,
    },
    select: {
      orderId: true,
      status: true,
      order: {
        select: {
          outboxEvents: latestReadyEvent,
          restaurant: { select: { latitude: true, longitude: true } },
        },
      },
    },
  });
  return event?.order.outboxEvents[0]?.id === eventId ? event : null;
}

export type DispatchDecision =
  | { kind: 'skip' }
  | { kind: 'defer'; delayMs?: number }
  | { kind: 'offered'; offerId: string; expiresAt: Date };
export function createDispatchProcessor(
  prisma: PrismaClient,
  locations: LocationStore,
  radiusMetres = 5000,
  policy = { batching: false, surge: false },
) {
  return async (input: unknown): Promise<DispatchDecision> => {
    const timer = expiration.safeParse(input);
    if (timer.success) {
      const delayMs = await expireOffer(prisma, timer.data.offerId);
      return delayMs ? { kind: 'defer', delayMs } : { kind: 'skip' };
    }
    const parsed = payload.safeParse(input);
    if (!parsed.success)
      throw new UnrecoverableError('Invalid dispatch payload');
    const event = await eligibleEvent(prisma, parsed.data.eventId);
    if (!event || event.orderId !== parsed.data.orderId)
      return { kind: 'skip' };
    const { latitude, longitude } = event.order.restaurant;
    const { orderId } = event;
    const history = await prisma.riderOffer.findMany({
      where: { orderId },
      select: { riderId: true },
      orderBy: { offeredAt: 'desc' },
      take: maxGeoCandidates,
    });
    const recent = [...new Set(history.map((row) => row.riderId))];
    const center = { lat: latitude.toNumber(), lng: longitude.toNumber() };
    const search = {
      center,
      radiusMetres: policy.surge
        ? await surgeRadius(prisma, locations, center, radiusMetres)
        : radiusMetres,
    };
    let candidates = await findNearestEligibleRiders(prisma, locations, {
      ...search,
      limit: 10,
      excludedRiderIds: recent,
    });
    // When every available rider has had a turn, rotate least recently offered first.
    if (!candidates.length && recent.length) {
      const rank = new Map(recent.map((id, index) => [id, index]));
      candidates = await findNearestEligibleRiders(prisma, locations, {
        ...search,
        limit: maxGeoCandidates,
      });
      candidates.sort(
        (a, b) =>
          (rank.get(b.riderId) ?? Infinity) - (rank.get(a.riderId) ?? Infinity),
      );
    }
    for (const candidate of candidates.slice(0, 10)) {
      // Reconfirm the same in-radius GEO cell and heartbeat immediately before locking.
      const { riderId, lat, lng } = candidate;
      const live = (await locations.getOnlineLocations([riderId])).get(riderId);
      if (
        !live ||
        Math.abs(live.lat - lat) >= 1e-7 ||
        Math.abs(live.lng - lng) >= 1e-7
      )
        continue;
      const offer = await reserveOffer(
        prisma,
        orderId,
        riderId,
        parsed.data.eventId,
        policy.batching,
      );
      if (offer === 'skip') return { kind: 'skip' };
      if (offer !== 'next')
        return {
          kind: 'offered',
          offerId: offer.id,
          expiresAt: offer.expiresAt,
        };
    }
    return { kind: 'defer' };
  };
}
