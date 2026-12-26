import { z } from 'zod';
import type { JwtConfig } from '../../config/env.js';
import {
  Prisma,
  type PrismaClient,
  Role,
} from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import { issueToken } from '../../utils/jwt.js';
import { hashPassword, verifyPassword } from '../../utils/password.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';

export interface AuthDependencies {
  prisma: PrismaClient;
  jwt: JwtConfig;
}

const publicFields = { id: true, name: true, email: true, role: true } as const;

// Match only the email constraint. Other unique violations are unexpected.
const emailConflict = z.object({
  driverAdapterError: z.object({
    cause: z.object({
      constraint: z.union([
        z.object({ index: z.literal('users_email_key') }),
        z.object({ fields: z.tuple([z.literal('email')]) }),
      ]),
    }),
  }),
});

export async function registerCustomer(
  { prisma }: AuthDependencies,
  input: RegisterInput,
) {
  const passwordHash = await hashPassword(input.password);
  try {
    return await prisma.user.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
        role: Role.CUSTOMER,
      },
      select: publicFields,
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002' &&
      emailConflict.safeParse(error.meta).success
    ) {
      throw new ApiError('EMAIL_ALREADY_EXISTS');
    }
    throw error;
  }
}

export async function login(
  { prisma, jwt }: AuthDependencies,
  input: LoginInput,
) {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { ...publicFields, passwordHash: true, isActive: true },
  });
  const valid = await verifyPassword(
    user?.passwordHash ?? null,
    input.password,
  );
  if (!user?.isActive || !valid) throw new ApiError('INVALID_CREDENTIALS');

  const { id, name, email, role } = user;
  return {
    token: await issueToken(user, jwt),
    user: { id, name, email, role },
  };
}

export async function currentIdentity(
  prisma: PrismaClient,
  id: string,
  role: Role,
) {
  // Check the signed identity against current account and profile state in one
  // round trip on each request. No authorization cache to invalidate.
  const [user] = await prisma.$queryRaw<
    {
      id: string;
      name: string;
      email: string;
      riderId: string | null;
      riderActive: boolean;
      restaurantId: string | null;
      restaurantActive: boolean;
    }[]
  >`
    SELECT u.id,u.name,u.email,r.id AS "riderId",r.is_active AS "riderActive",
           s.id AS "restaurantId",s.is_active AS "restaurantActive"
    FROM users u LEFT JOIN riders r ON u.role='RIDER' AND r.user_id=u.id
    LEFT JOIN restaurants s ON u.role='RESTAURANT' AND s.user_id=u.id
    WHERE u.id=${id}::uuid AND u.role=${role}::"Role" AND u.is_active`;
  if (!user) throw new ApiError('UNAUTHORIZED');
  const { name, email } = user;
  return {
    id: user.id,
    name,
    email,
    role,
    ...(user.riderId && {
      riderId: user.riderId,
      riderIsActive: user.riderActive,
    }),
    ...(user.restaurantId && {
      restaurantId: user.restaurantId,
      restaurantIsActive: user.restaurantActive,
    }),
  };
}

export type AuthIdentity = Awaited<ReturnType<typeof currentIdentity>>;
