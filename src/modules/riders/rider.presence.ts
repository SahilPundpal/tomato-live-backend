import { z } from 'zod';
import { coordinates } from './rider.schemas.js';

export const offlineAfterMs = 60_000;

export function isFreshHeartbeat(nowMs: number, lastSeenMs: number) {
  return (
    Number.isSafeInteger(lastSeenMs) &&
    lastSeenMs >= 0 &&
    lastSeenMs <= nowMs &&
    nowMs - lastSeenMs < offlineAfterMs
  );
}

const presenceSnapshot = z.tuple([
  z.array(z.tuple([z.string(), z.string()]).nullable()),
  z.array(z.string().nullable()),
  z.tuple([z.coerce.number().int(), z.coerce.number().int()]),
]);

// GEOPOS and ZMSCORE preserve input order, including nulls for missing members.
export function onlineLocations(ids: string[], replies: unknown) {
  const [positions, scores, [seconds, micros]] =
    presenceSnapshot.parse(replies);
  const now = seconds * 1000 + Math.floor(micros / 1000);
  const online = new Map<
    string,
    { lat: number; lng: number; lastSeenAt: number }
  >();
  for (const [i, id] of ids.entries()) {
    const position = positions[i];
    const score = scores[i];
    if (!position || !score) continue;
    const lastSeenAt = Number(score);
    if (!isFreshHeartbeat(now, lastSeenAt)) continue;
    const point = coordinates.safeParse({
      lng: Number(position[0]),
      lat: Number(position[1]),
    });
    if (point.success) online.set(id, { ...point.data, lastSeenAt });
  }
  return online;
}
