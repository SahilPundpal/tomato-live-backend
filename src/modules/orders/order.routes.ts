import { json, Router } from 'express';
import { Role } from '../../generated/prisma/enums.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import type { AuthDependencies } from '../auth/auth.service.js';
import {
  createOrderHandler,
  getOrderHandler,
  statusHandler,
} from './order.controller.js';
import { exactNumberReviver } from '../../utils/exactNumberReviver.js';

import type { Tracking } from '../tracking/stream.js';
import type { LocationStore } from '../riders/rider.location.js';
import type { Features } from '../../config/features.js';
export function orderRouter(
  auth: AuthDependencies,
  tracking: Tracking,
  locations: LocationStore | undefined,
  features: Features,
) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  const verify = authenticate(auth);
  router.get(
    '/:id/track',
    verify,
    requireRole(Role.CUSTOMER),
    tracking.subscribe,
  );
  router.post(
    '/',
    verify,
    requireRole(Role.CUSTOMER),
    json({ strict: false, reviver: exactNumberReviver }),
    createOrderHandler(auth.prisma),
  );
  router.post(
    '/:id/status',
    verify,
    requireRole(Role.CUSTOMER, Role.RESTAURANT, Role.RIDER, Role.ADMIN),
    json({ strict: false }),
    statusHandler(auth.prisma, tracking.notify),
  );
  router.get(
    '/:id',
    verify,
    requireRole(Role.CUSTOMER, Role.RESTAURANT, Role.RIDER, Role.ADMIN),
    getOrderHandler(auth.prisma, locations, features),
  );
  return router;
}
