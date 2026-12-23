import type { RequestHandler } from 'express';
import {
  currentIdentity,
  type AuthDependencies,
} from '../modules/auth/auth.service.js';
import { ApiError } from '../utils/apiError.js';
import { verifyToken } from '../utils/jwt.js';

export function authenticate({
  prisma,
  jwt,
}: AuthDependencies): RequestHandler {
  return async (req, _res, next) => {
    const token = /^Bearer +([^\s,]+)$/i.exec(
      req.get('Authorization') ?? '',
    )?.[1];
    if (!token) throw new ApiError('UNAUTHORIZED');
    const { sub, role } = await verifyToken(token, jwt);
    req.user = await currentIdentity(prisma, sub, role);
    next();
  };
}
