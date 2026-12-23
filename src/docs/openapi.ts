import type { OpenAPIV3 as API } from 'openapi-types';
import { authPaths, authSchemas } from './auth.js';
import { evaluationPaths, evaluationSchemas } from './evaluation.js';
import { response, sharedSchemas } from './schemas.js';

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
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live – Order Dispatch and Live Tracking Backend',
      version: '0.1.0',
      description:
        'Food delivery backend for service checks and account access. Log in, then paste the token alone into Authorize. Swagger UI adds the Bearer prefix.',
    },
    servers: [{ url: '/' }],
    tags: [
      { name: 'Health' },
      { name: 'Authentication' },
      ...(enabled ? [{ name: 'Evaluation' }] : []),
    ],
    paths: {
      ...healthPaths,
      ...authPaths,
      ...(enabled ? evaluationPaths : {}),
    },
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
      schemas: {
        ...sharedSchemas,
        ...authSchemas,
        ...(enabled ? evaluationSchemas : {}),
      },
    },
  };
}
