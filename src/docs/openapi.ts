import type { OpenAPIV3 as API } from 'openapi-types';
import { livePaths, liveSchemas, limited } from './live.js';
import { authPaths, authSchemas } from './auth.js';
import { evaluationPaths, evaluationSchemas } from './evaluation.js';
import { orderPaths, orderSchemas } from './orders.js';
import { paymentPaths, paymentSchemas } from './payments.js';
import { response, sharedSchemas } from './schemas.js';
import { riderPaths, riderSchemas } from './riders.js';

const healthPaths: API.PathsObject = {
  '/health': {
    get: {
      tags: ['Health'],
      summary: 'Check HTTP liveness',
      description: 'Responds without contacting PostgreSQL or Redis.',
      responses: { 200: response('The API is responding.', 'HealthResponse') },
    },
  },
  '/ready': {
    get: {
      tags: ['Health'],
      summary: 'Check dependency readiness',
      description: 'Probes PostgreSQL and Redis concurrently.',
      responses: {
        200: response('Both services are available.', 'ReadinessResponse', {
          status: 'ready',
          services: { postgres: 'up', redis: 'up' },
        }),
        503: response(
          'At least one service is unavailable.',
          'ReadinessResponse',
          { status: 'not_ready', services: { postgres: 'up', redis: 'down' } },
        ),
      },
    },
  },
};

export function openApi(enabled: boolean): API.Document {
  for (const route of ['/api/auth/register', '/api/auth/login']) {
    const responses = authPaths[route]?.post?.responses;
    if (responses) responses[429] = limited;
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live – Order Dispatch and Live Tracking Backend',
      version: '0.1.0',
      description:
        'Food delivery backend for service checks, account access, orders and mock payments. For protected operations paste the token alone into Authorize. Payment notifications use X-Signature.',
    },
    servers: [{ url: '/' }],
    tags: [
      { name: 'Health' },
      { name: 'Authentication' },
      { name: 'Orders' },
      { name: 'Payments' },
      { name: 'Riders' },
      { name: 'Support' },
      { name: 'Operations' },
      ...(enabled ? [{ name: 'Evaluation' }] : []),
    ],
    paths: {
      ...healthPaths,
      ...livePaths,
      ...authPaths,
      ...orderPaths,
      ...paymentPaths,
      ...riderPaths,
      ...(enabled ? evaluationPaths : {}),
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {
        ...sharedSchemas,
        ...liveSchemas,
        ...authSchemas,
        ...orderSchemas,
        ...paymentSchemas,
        ...riderSchemas,
        ...(enabled ? evaluationSchemas : {}),
      },
    },
  };
}
