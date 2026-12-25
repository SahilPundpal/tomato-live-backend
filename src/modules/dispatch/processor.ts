import { UnrecoverableError } from 'bullmq';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { LocationStore } from '../riders/rider.location.js';
import { findNearestEligibleRiders } from '../riders/rider.selection.js';

const payload = z.strictObject({ eventId: z.uuid(), orderId: z.uuid() });
export type DispatchJob = z.infer<typeof payload>;

// Publication and acknowledgement can race. Workers may see an unacknowledged event.
export function eligibleEvent(prisma: PrismaClient, eventId: string) {
  return prisma.dispatchOutbox.findFirst({
    where: {
      id: eventId,
      eventType: 'ORDER_READY',
      order: {
        status: 'READY',
        paymentStatus: 'PAID',
        assignment: null,
        offers: { none: { status: 'PENDING' } },
      },
    },
    select: {
      orderId: true,
      status: true,
      order: {
        select: { restaurant: { select: { latitude: true, longitude: true } } },
      },
    },
  });
}

export type DispatchDecision =
  | { kind: 'skip' }
  | {
      kind: 'defer';
      candidates: Awaited<ReturnType<typeof findNearestEligibleRiders>>;
    };
export function createDispatchProcessor(
  prisma: PrismaClient,
  locations: LocationStore,
) {
  return async (input: unknown): Promise<DispatchDecision> => {
    const parsed = payload.safeParse(input);
    if (!parsed.success)
      throw new UnrecoverableError('Invalid dispatch payload');
    const event = await eligibleEvent(prisma, parsed.data.eventId);
    if (!event || event.orderId !== parsed.data.orderId)
      return { kind: 'skip' };
    const { latitude, longitude } = event.order.restaurant;
    const candidates = await findNearestEligibleRiders(prisma, locations, {
      center: { lat: latitude.toNumber(), lng: longitude.toNumber() },
      radiusMetres: 5000,
      limit: 5,
    });
    // A future offer transaction must lock and recheck before acting on this snapshot.
    return { kind: 'defer', candidates };
  };
}
