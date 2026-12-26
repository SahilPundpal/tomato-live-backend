import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import type { LocationStore } from '../riders/rider.location.js';
import type { Coordinates } from '../riders/rider.schemas.js';
import { findNearestEligibleRiders } from '../riders/rider.selection.js';
import { km, destination, restaurantPoint } from '../tracking/facts.js';

const routeFields = {
  id: true,
  status: true,
  restaurant: { select: { latitude: true, longitude: true } },
  deliveryLatitude: true,
  deliveryLongitude: true,
} satisfies Prisma.OrderSelect;
type Stop = Prisma.OrderGetPayload<{ select: typeof routeFields }>;

export function compatibleRoute(a: Stop, b: Stop) {
  if (
    a.status !== 'READY' ||
    b.status !== 'READY' ||
    km(restaurantPoint(a), restaurantPoint(b)) > 0.75 ||
    km(destination(a), destination(b)) > 1.5
  )
    return null;
  // Pick up the older reservation first. Check each order's extra distance
  // from pickup to drop-off against the same absolute detour budget.
  const first = restaurantPoint(a),
    second = restaurantPoint(b);
  const between = km(first, second),
    drops = km(destination(a), destination(b));
  const directA = km(first, destination(a)),
    directB = km(second, destination(b));
  const viaA = km(second, destination(a));
  const routes = [
    {
      distance: between + viaA + drops,
      detour: Math.max(between + viaA - directA, viaA + drops - directB),
      dropoffs: [a.id, b.id],
    },
    {
      distance: between + directB + drops,
      detour: between + directB + drops - directA,
      dropoffs: [b.id, a.id],
    },
  ];
  const best = routes
    .filter((r) => r.detour <= 1.5)
    .sort((x, y) => x.distance - y.distance)[0];
  return best ? { pickups: [a.id, b.id], dropoffs: best.dropoffs } : null;
}

// The caller owns the candidate rider lock. Never take a second order lock.
// The previous order cannot gain or release this rider's capacity in parallel.
export async function canBatch(
  tx: Prisma.TransactionClient,
  riderId: string,
  orderId: string,
) {
  const work = await tx.order.findMany({
    where: {
      OR: [
        { assignment: { riderId, completedAt: null } },
        { offers: { some: { riderId, status: 'PENDING' } } },
      ],
    },
    take: 2,
    select: routeFields,
  });
  if (!work.length) return true;
  if (work.length !== 1) return false;
  const added = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: routeFields,
  });
  return !!compatibleRoute(work[0]!, added);
}

export async function assignedRoute(
  tx: Prisma.TransactionClient,
  riderId: string,
) {
  const rows = await tx.riderOffer.findMany({
    where: {
      riderId,
      status: 'ACCEPTED',
      assignments: { some: { completedAt: null } },
    },
    orderBy: [{ offeredAt: 'asc' }, { id: 'asc' }],
    take: 3,
    select: { order: { select: routeFields } },
  });
  return rows.length === 2
    ? compatibleRoute(rows[0]!.order, rows[1]!.order)
    : null;
}

export async function surgeRadius(
  prisma: PrismaClient,
  store: LocationStore,
  center: Coordinates,
  base: number,
) {
  const waiting = await prisma.order.findMany({
    where: {
      status: 'READY',
      paymentStatus: 'PAID',
      assignment: null,
      offers: { none: { status: 'PENDING' } },
    },
    take: 250,
    orderBy: [{ readyAt: 'asc' }, { id: 'asc' }],
    select: { restaurant: routeFields.restaurant },
  });
  const demand = waiting.filter(
    (o) => km(center, restaurantPoint(o)) * 1000 <= base,
  ).length;
  if (!demand) return base;
  const local = await findNearestEligibleRiders(prisma, store, {
    center,
    radiusMetres: base,
    limit: Math.min(demand, 250),
  });
  const profiles = await prisma.rider.findMany({
    where: { id: { in: local.map((r) => r.riderId) } },
    select: {
      capacity: true,
      activeOrderCount: true,
      reservedOfferCount: true,
    },
  });
  const slots = profiles.reduce(
    (n, r) => n + r.capacity - r.activeOrderCount - r.reservedOfferCount,
    0,
  );
  return demand > slots ? Math.min(100000, Math.ceil(base * 1.5)) : base;
}
