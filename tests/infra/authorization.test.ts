import express from 'express';
import request from 'supertest';
import { it } from 'vitest';
import { Role } from '../../src/generated/prisma/enums.js';
import { authenticate } from '../../src/middleware/authenticate.js';
import { requireRole } from '../../src/middleware/requireRole.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { issueToken } from '../../src/utils/jwt.js';
import { authFixtures } from './auth.fixtures.js';

const { app, auth, account, prisma, jwt } = authFixtures();
const routes = express();
routes.get('/anonymous', requireRole(Role.ADMIN));
routes.use(authenticate(auth));
routes.get('/customer', requireRole(Role.CUSTOMER));
routes.get('/rider', requireRole(Role.RIDER));
routes.get('/restaurant', requireRole(Role.RESTAURANT));
routes.get('/admin', requireRole(Role.ADMIN));
routes.get('/shared', requireRole(Role.RESTAURANT, Role.ADMIN));
routes.use((req, res) => res.json({ user: req.user }));
routes.use(errorHandler);

it('requires identity even when requireRole is mounted by itself', async () => {
  await request(routes)
    .get('/anonymous')
    .expect(401, {
      error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
    });
});

it.each([
  [Role.CUSTOMER, '/customer', 200],
  [Role.CUSTOMER, '/rider', 403],
  [Role.CUSTOMER, '/admin', 403],
  [Role.RIDER, '/restaurant', 403],
  [Role.RIDER, '/rider', 200],
  [Role.RESTAURANT, '/shared', 200],
  [Role.ADMIN, '/shared', 200],
  [Role.ADMIN, '/admin', 200],
  [Role.ADMIN, '/customer', 403],
] as const)(
  'checks %s on %s using the authenticated role',
  async (role, path, status) => {
    const { rider, restaurant, ...user } = await account(role);
    const token = await issueToken(user, jwt);
    const profile = rider
      ? { riderId: rider.id, riderIsActive: true }
      : restaurant
        ? { restaurantId: restaurant.id, restaurantIsActive: true }
        : {};
    const expected =
      status === 200
        ? { user: { ...user, ...profile } }
        : { error: { code: 'FORBIDDEN', message: 'Access denied.' } };
    await request(routes)
      .get(path + '?role=ADMIN')
      .set('X-Role', 'ADMIN')
      .set('Authorization', 'Bearer ' + token)
      .expect(status, expected);
  },
);

it('keeps profile activity distinct from user activity for future ownership checks', async () => {
  const { rider, restaurant, ...user } = await account(Role.RIDER);
  if (!rider || restaurant) throw new Error('Invalid fixture');
  await prisma.rider.update({
    where: { id: rider.id },
    data: { isActive: false },
  });
  const token = await issueToken(user, jwt);
  await request(routes)
    .get('/rider')
    .set('Authorization', 'Bearer ' + token)
    .expect(200, {
      user: { ...user, riderId: rider.id, riderIsActive: false },
    });
});

it('does not install test-only routes in the real application', async () => {
  await request(app).get('/shared').expect(404);
});
