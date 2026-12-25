import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { LocationStore } from './rider.location.js';
import { maxGeoCandidates, nearbyQuery, riderId } from './rider.schemas.js';

const selectionQuery = nearbyQuery.extend({
  excludedRiderIds: z.array(riderId).optional(),
});
export type SelectionQuery = z.input<typeof selectionQuery>;
type Candidate = Awaited<ReturnType<LocationStore['findNearbyRiders']>>[number];

async function stillOnline(store: LocationStore, candidates: Candidate[]) {
  if (!candidates.length) return [];
  const online = await store.getOnlineLocations(
    candidates.map((r) => r.riderId),
  );
  return candidates.filter((candidate) => {
    const point = online.get(candidate.riderId);
    // Do not use a distance calculated before the rider moved to another GEO cell.
    return (
      point &&
      Math.abs(point.lat - candidate.lat) < 1e-7 &&
      Math.abs(point.lng - candidate.lng) < 1e-7
    );
  });
}

// Advisory only. A dispatch transaction must recheck eligibility and reserve the slot.
export async function findNearestEligibleRiders(
  prisma: PrismaClient,
  store: LocationStore,
  input: SelectionQuery,
) {
  const { center, radiusMetres, limit, excludedRiderIds } =
    selectionQuery.parse(input);
  const excluded = new Set(excludedRiderIds);
  // These sets live for one search. Expanding COUNT returns the previous prefix again.
  const checked = new Set<string>();
  const spare = new Set<string>();
  let count = Math.min(maxGeoCandidates, Math.max(32, limit + 1));
  while (true) {
    const nearby = await store.findNearbyRiders(center, radiusMetres, count);
    const ranked = nearby
      .filter((r) => !excluded.has(r.riderId))
      .sort(
        (a, b) =>
          a.distanceMetres - b.distanceMetres ||
          a.riderId.localeCompare(b.riderId),
      );
    const fresh = await stillOnline(store, ranked);
    const ids = fresh.map((r) => r.riderId).filter((id) => !checked.has(id));
    if (ids.length) {
      const profiles = await prisma.rider.findMany({
        where: {
          id: { in: ids },
          isActive: true,
          user: { isActive: true, role: 'RIDER' },
        },
        select: {
          id: true,
          capacity: true,
          activeOrderCount: true,
          reservedOfferCount: true,
        },
      });
      for (const id of ids) checked.add(id);
      for (const p of profiles) {
        if (p.activeOrderCount + p.reservedOfferCount < p.capacity)
          spare.add(p.id);
      }
    }
    const eligible = fresh.filter((r) => spare.has(r.riderId));
    // A heartbeat can expire while PostgreSQL is answering.
    const confirmed = ids.length
      ? await stillOnline(store, eligible)
      : eligible;
    const exhausted = nearby.length < count || count === maxGeoCandidates;
    const cutoff = confirmed[limit - 1];
    const edge = nearby.at(-1);
    // Include ties beyond COUNT before deciding which profile UUID wins.
    if (
      exhausted ||
      (cutoff && edge && cutoff.distanceMetres < edge.distanceMetres)
    ) {
      return confirmed.slice(0, limit);
    }
    count = Math.min(maxGeoCandidates, count * 2);
  }
}
