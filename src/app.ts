import express from 'express';
import type { WebhookConfig } from './config/env.js';
import { paymentRouter } from './modules/payments/payment.routes.js';
import swaggerUi from 'swagger-ui-express';
import { openApi } from './docs/openapi.js';
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';
import { authRouter } from './modules/auth/auth.routes.js';
import type { AuthDependencies } from './modules/auth/auth.service.js';
import { evaluationRouter } from './modules/evaluation/evaluation.routes.js';
import { orderRouter } from './modules/orders/order.routes.js';
import type { LocationStore } from './modules/riders/rider.location.js';
import { riderRouter } from './modules/riders/rider.routes.js';
import { readiness, type ReadinessChecks } from './readiness.js';

const unavailable = () => Promise.reject(new Error('Service not configured'));

export function createApp(
  dependencies: ReadinessChecks & {
    auth?: AuthDependencies;
    webhook?: WebhookConfig;
    locations?: LocationStore;
    enableEvalEndpoints?: boolean;
  } = {
    postgres: unavailable,
    redis: unavailable,
  },
  timeoutMs = 2_500,
) {
  const app = express();

  app.disable('x-powered-by');

  const evaluation =
    dependencies.enableEvalEndpoints === true ? dependencies.auth : undefined;
  if (evaluation) app.use('/api/eval', evaluationRouter(evaluation));
  else app.post('/api/eval/actors', notFound);

  const spec = openApi(evaluation !== undefined);
  const uiOptions = {
    customSiteTitle: spec.info.title,
    swaggerUrl: '/openapi.json',
    swaggerOptions: { persistAuthorization: false, validatorUrl: null },
  };
  app.get('/openapi.json', (_req, res) => {
    res.json(spec);
  });
  app.use(
    '/docs',
    swaggerUi.serveFiles(undefined, uiOptions),
    swaggerUi.setup(null, uiOptions),
  );

  // Orders inspect original numeric literals before the general JSON parser.
  if (dependencies.auth) app.use('/api/orders', orderRouter(dependencies.auth));
  // Only the webhook consumes raw bytes. Its signature replaces Bearer authentication.
  if (dependencies.auth && dependencies.webhook)
    app.use(
      '/api/payments',
      paymentRouter(dependencies.auth.prisma, dependencies.webhook),
    );
  if (dependencies.auth && dependencies.locations)
    app.use(
      '/api/riders',
      riderRouter(dependencies.auth, dependencies.locations),
    );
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
