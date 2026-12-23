import express from 'express';
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';
import { authRouter } from './modules/auth/auth.routes.js';
import type { AuthDependencies } from './modules/auth/auth.service.js';
import { readiness, type ReadinessChecks } from './readiness.js';

const unavailable = () => Promise.reject(new Error('Service not configured'));

export function createApp(
  dependencies: ReadinessChecks & { auth?: AuthDependencies } = {
    postgres: unavailable,
    redis: unavailable,
  },
  timeoutMs = 2_500,
) {
  const app = express();

  app.disable('x-powered-by');

  // Register any webhook that needs the raw request body before this parser.
  app.use(express.json());

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'tomato-live-backend' });
  });

  app.get('/ready', async (_req, res) => {
    const result = await readiness(dependencies, timeoutMs);
    res.status(result.status === 'ready' ? 200 : 503).json(result);
  });

  if (dependencies.auth) app.use('/api/auth', authRouter(dependencies.auth));
  app.use(notFound);
  app.use(errorHandler);
  return app;
}

export const app = createApp();
