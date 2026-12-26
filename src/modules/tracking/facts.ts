import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { Features } from '../../config/features.js';
import type { LocationStore } from '../riders/rider.location.js';
import type { Coordinates } from '../riders/rider.schemas.js';

export function km(a: Coordinates, b: Coordinates) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((a.lng - b.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}
export const deliveryFields = {
  id: true,
  status: true,
  paymentStatus: true,
  total: true,
  createdAt: true,
  paidAt: true,
  acceptedAt: true,
  readyAt: true,
  pickedUpAt: true,
  deliveryLatitude: true,
  deliveryLongitude: true,
  restaurant: { select: { latitude: true, longitude: true } },
  assignment: {
    select: { riderId: true, assignedAt: true, completedAt: true },
  },
  offers: {
    select: { status: true, expiresAt: true },
    orderBy: { offeredAt: 'desc' },
    take: 1,
  },
} satisfies Prisma.OrderSelect;
type Delivery = Prisma.OrderGetPayload<{ select: typeof deliveryFields }>;
type Point = Coordinates & { lastSeenAt: number };
export const restaurantPoint = (o: Pick<Delivery, 'restaurant'>) => ({
  lat: Number(o.restaurant.latitude),
  lng: Number(o.restaurant.longitude),
});
export const destination = (
  o: Pick<Delivery, 'deliveryLatitude' | 'deliveryLongitude'>,
) => ({ lat: Number(o.deliveryLatitude), lng: Number(o.deliveryLongitude) });

export function estimate(
  order: Delivery,
  rider: Point | undefined,
  config: Features,
  now: number,
) {
  if (order.status === 'DELIVERED') return 0;
  if (
    !rider ||
    !order.assignment ||
    order.assignment.completedAt ||
    order.status === 'CANCELLED' ||
    now - rider.lastSeenAt >= 60000
  )
    return null;
  const pickup = restaurantPoint(order),
    end = destination(order);
  const collected = order.status === 'PICKED_UP';
  const route = collected
    ? km(rider, end)
    : km(rider, pickup) + km(pickup, end);
  const prep =
    order.status === 'ACCEPTED'
      ? Math.max(
          0,
          config.ETA_PREP_MINUTES -
            (now - (order.acceptedAt ?? order.createdAt).getTime()) / 60000,
        )
      : 0;
  const minutes =
    ((route * config.ETA_ROAD_FACTOR) / config.ETA_SPEED_KMH) * 60 +
    prep +
    (collected ? 0 : config.ETA_PICKUP_MINUTES);
  return Number.isFinite(minutes) ? Math.max(1, Math.ceil(minutes)) : null;
}

export function classify(
  o: Delivery,
  online: boolean | null,
  eta: number | null,
  config: Features,
  now: number,
) {
  const elapsed = (when: Date | null) =>
    when ? (now - when.getTime()) / 60000 : 0;
  if (o.status === 'CANCELLED') return 'UNKNOWN';
  if (o.status === 'DELIVERED') return 'ON_TIME';
  if (o.paymentStatus !== 'PAID') return 'PAYMENT_PENDING';
  if (o.status === 'PLACED') return 'RESTAURANT_CONFIRMATION_PENDING';
  if (o.status === 'ACCEPTED')
    return elapsed(o.acceptedAt) > config.ETA_PREP_MINUTES
      ? 'RESTAURANT_PREPARATION_DELAY'
      : 'ON_TIME';
  if (!o.assignment) {
    const latest = o.offers[0];
    if (o.status !== 'READY') return 'UNKNOWN';
    return elapsed(o.readyAt) >= 1 &&
      (!latest ||
        latest.status === 'EXPIRED' ||
        latest.expiresAt.getTime() <= now)
      ? 'RIDER_UNAVAILABLE'
      : 'AWAITING_RIDER';
  }
  if (online === null) return 'UNKNOWN';
  if (!online) return 'RIDER_OFFLINE';
  if (o.status === 'READY' && elapsed(o.assignment.assignedAt) > 10)
    return 'PICKUP_DELAY';
  if (
    o.status === 'PICKED_UP' &&
    eta !== null &&
    elapsed(o.pickedUpAt) + eta > 30
  )
    return 'DELIVERY_DELAY';
  return 'ON_TIME';
}

export async function factsFor(
  rows: Delivery[],
  locations: LocationStore | undefined,
  config: Features,
) {
  const ids = [
    ...new Set(
      rows.flatMap((o) =>
        o.assignment && !o.assignment.completedAt ? [o.assignment.riderId] : [],
      ),
    ),
  ];
  const points = ids.length
    ? await locations?.getOnlineLocations(ids).catch(() => undefined)
    : undefined;
  const now = Date.now();
  return rows.map((o) => {
    const active =
      o.assignment &&
      !o.assignment.completedAt &&
      ['READY', 'PICKED_UP'].includes(o.status)
        ? o.assignment
        : null;
    const point = active ? points?.get(active.riderId) : undefined;
    const fresh = point && now - point.lastSeenAt < 60000 ? point : undefined;
    const eta = estimate(o, fresh, config, now);
    return {
      id: o.id,
      status: o.status,
      total: Number(o.total),
      payment_status: o.paymentStatus,
      assigned: !!o.assignment,
      rider_id: active?.riderId ?? null,
      location: fresh
        ? {
            lat: fresh.lat,
            lng: fresh.lng,
            last_seen_at: new Date(fresh.lastSeenAt).toISOString(),
          }
        : null,
      eta_minutes: eta,
      eta_kind:
        eta === null ? 'unavailable' : eta === 0 ? 'delivered' : 'estimate',
      delay_reason: classify(o, points ? !!fresh : null, eta, config, now),
    };
  });
}
export type Facts = Awaited<ReturnType<typeof factsFor>>[number];
export function createFacts(
  prisma: PrismaClient,
  locations: LocationStore | undefined,
  config: Features,
) {
  return async (where: Prisma.OrderWhereInput, take = 1, skip = 0) => {
    const rows = await prisma.order.findMany({
      where,
      select: deliveryFields,
      take,
      skip,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return factsFor(rows, locations, config);
  };
}
export type FactReader = ReturnType<typeof createFacts>;
