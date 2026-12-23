import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { loginHandler, meHandler, registerHandler } from './auth.controller.js';
import type { AuthDependencies } from './auth.service.js';

export function authRouter(auth: AuthDependencies) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/register', registerHandler(auth));
  router.post('/login', loginHandler(auth));
  router.get('/me', authenticate(auth), meHandler);
  return router;
}
