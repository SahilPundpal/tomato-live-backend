import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import { ApiError } from '../utils/apiError.js';

const windowScript = `
local hits=redis.call('INCR',KEYS[1])
if hits==1 then redis.call('EXPIRE',KEYS[1],60) end
return hits>tonumber(ARGV[1]) and math.max(1,redis.call('TTL',KEYS[1])) or 0`;

export function limit(
  redis: Redis | undefined,
  scope: string,
  max: number,
): RequestHandler {
  return async (req, res, next) => {
    if (redis) {
      const subject = req.user?.id ?? req.ip ?? 'unknown';
      const key =
        scope + ':limit:' + createHash('sha256').update(subject).digest('hex');
      // Authentication must remain available when Redis is unavailable.
      const retry = await redis.eval(windowScript, 1, key, max).catch(() => 0);
      if (typeof retry === 'number' && retry > 0) {
        res.set('Retry-After', String(retry));
        throw new ApiError('RATE_LIMITED');
      }
    }
    next();
  };
}
