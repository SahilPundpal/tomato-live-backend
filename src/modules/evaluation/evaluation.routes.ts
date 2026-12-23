import { json, Router } from 'express';
import type { AuthDependencies } from '../auth/auth.service.js';
import { actorsHandler } from './evaluation.controller.js';

export function evaluationRouter(auth: AuthDependencies) {
  const router = Router();
  // Let Zod reject valid JSON primitives (including null) as invalid requests.
  router.post('/actors', json({ strict: false }), actorsHandler(auth));
  return router;
}
