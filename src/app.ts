import express from 'express';
import type { Redis } from 'ioredis';
import { parseFeatures, type Features } from './config/features.js';
import { authenticate } from './middleware/authenticate.js';
import { requireRole } from './middleware/requireRole.js';
import { limit } from './middleware/limits.js';
import { createFacts } from './modules/tracking/facts.js';
import { trackingHub, type Tracking } from './modules/tracking/stream.js';
import { ask, operations } from './modules/support/support.js';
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
    client?: Redis;
    batching?: boolean;
    features?: Features;
    namespace?: string;
    tracking?: Tracking;
    provider?: typeof fetch;
  } = {
    postgres: unavailable,
    redis: unavailable,
  },
  timeoutMs = 2_500,
) {
  const app = express();

  app.disable('x-powered-by');
  const features = dependencies.features ?? parseFeatures({});
  const namespace = dependencies.namespace ?? 'tomato';
  if (features.TRUST_PROXY_HOPS)
    app.set('trust proxy', features.TRUST_PROXY_HOPS);
  app.get('/', (_req, res) =>
    res.json({
      service: 'tomato-live-backend',
      docs: '/docs',
      health: '/health',
      ready: '/ready',
    }),
  );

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
  if (dependencies.auth) {
    const auth = dependencies.auth;
    const read = createFacts(auth.prisma, dependencies.locations, features);
    const tracking =
      dependencies.tracking ??
      trackingHub(read, dependencies.client, namespace);
    const verify = authenticate(auth);
    app.use(
      '/api/orders',
      orderRouter(auth, tracking, dependencies.locations, features),
    );
    app.use(
      '/api/riders',
      riderRouter(
        auth,
        tracking.notify,
        dependencies.locations,
        dependencies.batching,
      ),
    );
    app.post(
      '/api/support/ask',
      verify,
      requireRole('CUSTOMER'),
      limit(
        dependencies.client,
        namespace + ':support',
        features.SUPPORT_LIMIT_PER_MINUTE,
      ),
      express.json({ strict: false }),
      ask(read, features, dependencies.provider ?? fetch),
    );
    app.get(
      '/api/admin/delays',
      verify,
      requireRole('ADMIN'),
      operations(read),
    );
    app.post(
      ['/api/auth/register', '/api/auth/login'],
      limit(
        dependencies.client,
        namespace + ':auth',
        features.AUTH_LIMIT_PER_MINUTE,
      ),
    );
  }
  // Only the webhook consumes raw bytes. Its signature replaces Bearer authentication.
  if (dependencies.auth && dependencies.webhook)
    app.use(
      '/api/payments',
      paymentRouter(dependencies.auth.prisma, dependencies.webhook),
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
