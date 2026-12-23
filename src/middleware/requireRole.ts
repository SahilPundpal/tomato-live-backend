import type { RequestHandler } from 'express';
import type { Role } from '../generated/prisma/enums.js';
import { ApiError } from '../utils/apiError.js';

export function requireRole(...allowed: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new ApiError('UNAUTHORIZED');
    if (!allowed.includes(req.user.role)) throw new ApiError('FORBIDDEN');
    next();
  };
}
