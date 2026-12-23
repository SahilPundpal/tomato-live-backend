import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { JwtConfig } from '../config/env.js';
import { Role } from '../generated/prisma/enums.js';
import { ApiError } from './apiError.js';

const issuer = 'tomato-live-backend';
const audience = 'tomato-live-api';
const algorithm = 'HS256';

const claims = z.object({
  sub: z.uuid(),
  role: z.enum(Role),
  iat: z.int().nonnegative(),
  exp: z.int().positive(),
  iss: z.literal(issuer),
  aud: z.literal(audience),
});

// The caller must establish which user is entitled to a token.
export function issueToken(
  user: { id: string; role: Role },
  config: JwtConfig,
) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: user.role })
    .setProtectedHeader({ alg: algorithm })
    .setSubject(user.id)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + config.expiresInSeconds)
    .sign(config.secret);
}

export async function verifyToken(token: string, config: JwtConfig) {
  try {
    const { payload } = await jwtVerify(token, config.secret, {
      algorithms: [algorithm],
      issuer,
      audience,
      requiredClaims: ['sub', 'role', 'iat', 'exp', 'iss', 'aud'],
    });
    const parsed = claims.safeParse(payload);
    if (
      !parsed.success ||
      parsed.data.iat > Math.floor(Date.now() / 1000) ||
      parsed.data.exp <= parsed.data.iat
    ) {
      throw new ApiError('UNAUTHORIZED');
    }
    return parsed.data;
  } catch (error) {
    if (error instanceof errors.JOSEError) throw new ApiError('UNAUTHORIZED');
    throw error;
  }
}
