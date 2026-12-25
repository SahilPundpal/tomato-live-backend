import { Router, json } from 'express';
import { Role } from '../../generated/prisma/enums.js';
import { authenticate } from '../../middleware/authenticate.js';
import { requireRole } from '../../middleware/requireRole.js';
import type { AuthDependencies } from '../auth/auth.service.js';
import { updateLocationHandler } from './rider.controller.js';
import type { LocationStore } from './rider.location.js';

export function riderRouter(auth: AuthDependencies, store: LocationStore) {
  const router = Router();
  router.post(
    '/:id/location',
    authenticate(auth),
    requireRole(Role.RIDER),
    json({ strict: false }),
    updateLocationHandler(store),
  );
  return router;
}
