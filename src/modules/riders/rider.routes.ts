import { Router, json } from 'express';
import { Role } from '../../generated/prisma/enums.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import type { AuthDependencies } from '../auth/auth.service.js';
import {
  listOffersHandler,
  updateLocationHandler,
} from './rider.controller.js';
import type { LocationStore } from './rider.location.js';
import { acceptHandler } from './accept.js';

export function riderRouter(
  auth: AuthDependencies,
  notify: (id: string) => void,
  store?: LocationStore,
  batching = false,
) {
  const router = Router();
  router.post(
    '/:id/offers/:offerId/accept',
    authenticate(auth),
    requireRole(Role.RIDER),
    acceptHandler(auth.prisma, notify, batching),
  );
  router.get(
    '/:id/offers',
    authenticate(auth),
    requireRole(Role.RIDER),
    listOffersHandler(auth.prisma),
  );
  if (store)
    router.post(
      '/:id/location',
      authenticate(auth),
      requireRole(Role.RIDER),
      json({ strict: false }),
      updateLocationHandler(store, notify),
    );
  return router;
}
