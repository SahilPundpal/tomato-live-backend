import type { Redis } from 'ioredis';
import { z } from 'zod';
import { ApiError } from '../../utils/apiError.js';
import {
  coordinates,
  nearbyQuery,
  riderId,
  type Coordinates,
} from './rider.schemas.js';

// Redis scripts isolate operations but cannot roll back a runtime error.
// Validate arguments in the store and check both key types before either mutation.
const update = `
local geo = redis.call('TYPE', KEYS[1]).ok
local seen = redis.call('TYPE', KEYS[2]).ok
if (geo ~= 'none' and geo ~= 'zset') or (seen ~= 'none' and seen ~= 'zset') then
  return redis.error_reply('WRONGTYPE rider location index')
end
local now = redis.call('TIME')
local ms = now[1] * 1000 + math.floor(now[2] / 1000)
redis.call('GEOADD', KEYS[1], ARGV[1], ARGV[2], ARGV[3])
redis.call('ZADD', KEYS[2], ms, ARGV[3])
return ms
`;

// A single snapshot prevents a concurrent ping from changing half the result.
const read = `
local pos = redis.call('GEOPOS', KEYS[1], ARGV[1])[1]
local seen = redis.call('ZSCORE', KEYS[2], ARGV[1])
if not pos or not seen then return nil end
return {pos[1], pos[2], seen}
`;

const numberString = z.string().transform(Number).pipe(z.number());
const snapshot = z.tuple([
  numberString,
  numberString,
  numberString.pipe(z.int().nonnegative()),
]);
const candidates = z.array(
  z.tuple([riderId, numberString, z.tuple([numberString, numberString])]),
);

function unavailable(error: unknown) {
  if (!(error instanceof Error)) return false;
  return (
    error.message === 'Command timed out' ||
    error.message === 'Connection is closed.' ||
    error.message.includes('enableOfflineQueue options is false') ||
    error.name === 'MaxRetriesPerRequestError' ||
    ('code' in error &&
      [
        'ECONNRESET',
        'ECONNREFUSED',
        'ETIMEDOUT',
        'EPIPE',
        'ENETUNREACH',
        'EHOSTUNREACH',
        'EAI_AGAIN',
      ].includes(String(error.code))) ||
    /^(?:LOADING|CLUSTERDOWN|TRYAGAIN|MASTERDOWN) /.test(error.message)
  );
}

export function createLocationStore(client: Redis, namespace = 'tomato') {
  const prefix = namespace + ':{riders}:';
  const keys = { geo: prefix + 'geo', lastSeen: prefix + 'last_seen' } as const;
  async function command(run: () => Promise<unknown>) {
    if (client.status !== 'ready')
      throw new ApiError('LOCATION_SERVICE_UNAVAILABLE');
    try {
      return await run();
    } catch (error) {
      if (unavailable(error))
        throw new ApiError('LOCATION_SERVICE_UNAVAILABLE');
      throw error;
    }
  }
  return {
    keys,
    async updateRiderLocation(id: string, point: Coordinates) {
      const member = riderId.parse(id);
      const { lat, lng } = coordinates.parse(point);
      const result = await command(() =>
        client.eval(update, 2, keys.geo, keys.lastSeen, lng, lat, member),
      );
      return z.int().nonnegative().parse(result);
    },
    async getRiderLocation(id: string) {
      const member = riderId.parse(id);
      const result = await command(() =>
        client.eval(read, 2, keys.geo, keys.lastSeen, member),
      );
      if (result === null) return null;
      const [lng, lat, lastSeenAt] = snapshot.parse(result);
      return { riderId: member, lng, lat, lastSeenAt };
    },
    async findNearbyRiders(
      center: Coordinates,
      radiusMetres: number,
      limit = 100,
    ) {
      nearbyQuery.parse({ center, radiusMetres, limit });
      const result = await command(() =>
        client.call(
          'GEOSEARCH',
          keys.geo,
          'FROMLONLAT',
          center.lng,
          center.lat,
          'BYRADIUS',
          radiusMetres,
          'm',
          'ASC',
          'COUNT',
          limit,
          'WITHDIST',
          'WITHCOORD',
        ),
      );
      return candidates
        .parse(result)
        .map(([riderId, distanceMetres, [lng, lat]]) => ({
          riderId,
          distanceMetres,
          lng,
          lat,
        }));
    },
  };
}

export type LocationStore = ReturnType<typeof createLocationStore>;
