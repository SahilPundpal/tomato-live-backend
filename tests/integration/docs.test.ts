import SwaggerParser from '@apidevtools/swagger-parser';
import type { OpenAPIV3 } from 'openapi-types';
import request from 'supertest';
import { expect, it } from 'vitest';
import { app } from '../../src/app.js';

it('serves Swagger HTML and local UI assets with same-origin initialization', async () => {
  const page = await request(app)
    .get('/docs')
    .redirects(1)
    .expect(200)
    .expect('Content-Type', /html/);
  expect(page.text).toContain('swagger-ui');
  for (const file of [
    'swagger-ui.css',
    'swagger-ui-bundle.js',
    'swagger-ui-standalone-preset.js',
    'swagger-ui-init.js',
  ]) {
    expect(page.text).toContain('./' + file);
    const asset = await request(app)
      .get('/docs/' + file)
      .expect(200);
    expect(asset.type).toMatch(file.endsWith('.css') ? /css/ : /javascript/);
    if (file === 'swagger-ui-init.js') {
      expect(asset.text).toContain('/openapi.json');
      expect(asset.text).toMatch(/"persistAuthorization":\s*false/);
    }
  }
});

it('validates the default OpenAPI document and protects me and all order operations', async () => {
  const res = await request(app)
    .get('/openapi.json')
    .expect(200)
    .expect('Content-Type', /json/);
  const spec = await SwaggerParser.validate(res.body as OpenAPIV3.Document);
  expect(spec).toMatchObject({
    openapi: '3.0.3',
    info: { title: 'Tomato Live – Order Dispatch and Live Tracking Backend' },
    servers: [{ url: '/' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      },
    },
    paths: {
      '/api/riders/{id}/offers': {
        get: {
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { format: 'uuid' },
            },
          ],
          responses: {
            200: {
              content: {
                'application/json': {
                  schema: {
                    properties: {
                      offers: {
                        type: 'array',
                        items: {
                          required: ['offer_id', 'order_id'],
                          additionalProperties: false,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  additionalProperties: false,
                  properties: {
                    lat: { minimum: -85.05112878, maximum: 85.05112878 },
                    lng: { minimum: -180, maximum: 180 },
                  },
                },
              },
            },
          },
          responses: { 200: {}, 400: {}, 401: {}, 403: {}, 404: {}, 503: {} },
        },
      },
      '/api/payments/webhook': {
        post: {
          security: [],
          parameters: [{ name: 'X-Signature', in: 'header', required: true }],
          requestBody: { required: true },
          responses: {
            200: {},
            400: {},
            401: {},
            404: {},
            409: {},
            413: {},
            415: {},
            500: {},
          },
        },
      },
      '/api/auth/me': { get: { security: [{ bearerAuth: [] }] } },
      '/api/orders': {
        post: {
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              schema: { maxLength: 128 },
            },
          ],
          responses: {
            200: {
              headers: {
                'Idempotency-Replayed': {
                  schema: { type: 'boolean', example: true },
                },
              },
              content: { 'application/json': { example: { total: 450 } } },
            },
            201: {
              content: {
                'application/json': {
                  example: {
                    status: 'PLACED',
                    payment_status: 'PENDING',
                    total: 450,
                  },
                },
              },
            },
            409: {
              content: {
                'application/json': {
                  example: {
                    error: {
                      code: 'IDEMPOTENCY_CONFLICT',
                      message:
                        'This idempotency key has already been used with a different request.',
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { format: 'uuid' },
            },
          ],
          responses: { 200: {}, 404: {} },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              in: 'path',
              name: 'id',
              required: true,
              schema: { format: 'uuid' },
            },
          ],
          requestBody: { required: true },
          responses: { 200: {}, 400: {}, 401: {}, 403: {}, 404: {}, 409: {} },
        },
      },
    },
  });
  expect(Object.keys(spec.paths ?? {}).sort()).toEqual([
    '/',
    '/api/admin/delays',
    '/api/auth/login',
    '/api/auth/me',
    '/api/auth/register',
    '/api/orders',
    '/api/orders/{id}',
    '/api/orders/{id}/status',
    '/api/orders/{id}/track',
    '/api/payments/webhook',
    '/api/riders/{id}/location',
    '/api/riders/{id}/offers',
    '/api/riders/{id}/offers/{offerId}/accept',
    '/api/support/ask',
    '/health',
    '/ready',
  ]);
  expect(res.text).not.toMatch(
    /localhost|127\.0\.0\.1|JWT_SECRET|PAYMENT_WEBHOOK_SECRET|passwordHash|eyJ[\w-]+\.|\/api\/eval|EvaluationRequest/,
  );
  expect(spec).not.toHaveProperty('security');
  for (const path of [
    '/health',
    '/ready',
    '/api/auth/register',
    '/api/auth/login',
  ]) {
    expect(spec.paths?.[path]).not.toHaveProperty('get.security');
    expect(spec.paths?.[path]).not.toHaveProperty('post.security');
  }
});
