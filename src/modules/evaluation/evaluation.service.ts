import { randomUUID } from 'node:crypto';
import { Role } from '../../generated/prisma/enums.js';
import { issueToken } from '../../utils/jwt.js';
import type { AuthDependencies } from '../auth/auth.service.js';
import type { EvaluationInput } from './evaluation.schemas.js';
import { nearby } from './nearby.js';

function syntheticUser(role: Exclude<Role, 'ADMIN'>) {
  const id = randomUUID();
  return {
    id,
    role,
    name: 'Evaluation ' + role.toLowerCase() + ' ' + id,
    email: id + '@example.invalid',
    passwordHash: null,
    isActive: true,
  };
}

export async function provisionActors(
  input: EvaluationInput,
  { prisma, jwt }: AuthDependencies,
) {
  const riderUsers = Array.from({ length: input.riders }, () =>
    syntheticUser(Role.RIDER),
  );
  const restaurantUsers = Array.from({ length: input.restaurants }, () =>
    syntheticUser(Role.RESTAURANT),
  );
  const customers = Array.from({ length: input.customers }, () =>
    syntheticUser(Role.CUSTOMER),
  );
  const users = [...riderUsers, ...restaurantUsers, ...customers];
  if (!users.length) return { riders: [], restaurants: [], customers: [] };

  const riders = riderUsers.map((user) => ({
    id: randomUUID(),
    userId: user.id,
    capacity: input.rider_capacity,
    activeOrderCount: 0,
    reservedOfferCount: 0,
    isActive: true,
  }));
  const restaurants = restaurantUsers.map((user) => ({
    id: randomUUID(),
    userId: user.id,
    name: user.name,
    isActive: true,
    ...nearby(input.near),
  }));

  // Sign in bounded batches before opening a transaction or persisting any rows.
  const tokens = new Map<string, string>();
  const batchSize = 32;
  for (let offset = 0; offset < users.length; offset += batchSize) {
    await Promise.all(
      users.slice(offset, offset + batchSize).map(async (user) => {
        tokens.set(user.id, await issueToken(user, jwt));
      }),
    );
  }
  function tokenFor(userId: string) {
    const token = tokens.get(userId);
    if (!token) throw new Error('Missing actor token');
    return token;
  }

  const response = {
    riders: riders.map(({ id, userId, capacity }) => ({
      id,
      token: tokenFor(userId),
      capacity,
    })),
    restaurants: restaurants.map(({ id, userId }) => ({
      id,
      token: tokenFor(userId),
    })),
    customers: customers.map(({ id }) => ({ id, token: tokenFor(id) })),
  };

  const writes = [prisma.user.createMany({ data: users })];
  if (riders.length) writes.push(prisma.rider.createMany({ data: riders }));
  if (restaurants.length)
    writes.push(prisma.restaurant.createMany({ data: restaurants }));
  await prisma.$transaction(writes);
  return response;
}
