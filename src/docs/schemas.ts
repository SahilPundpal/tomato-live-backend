import type { OpenAPIV3 as API } from 'openapi-types';

export const ref = (name: string): API.ReferenceObject => ({
  $ref: '#/components/schemas/' + name,
});
export function object(
  properties: Record<string, API.SchemaObject | API.ReferenceObject>,
  required = Object.keys(properties),
): API.SchemaObject {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const id = {
  type: 'string',
  format: 'uuid',
  example: '0fd8a970-2c53-4225-960e-1d296c97fb30',
} satisfies API.SchemaObject;
export const token: API.SchemaObject = {
  type: 'string',
  description: 'Signed bearer access token.',
  example: '<access token>',
};

export function requestBody(name: string): API.RequestBodyObject {
  return {
    required: true,
    content: { 'application/json': { schema: ref(name) } },
  };
}

export function response(
  description: string,
  name = 'ApiError',
  example?: unknown,
): API.ResponseObject {
  return {
    description,
    content: { 'application/json': { schema: ref(name), example } },
  };
}

export const serverError = response(
  'Unexpected server or database failure.',
  'ApiError',
  { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
);
export const inputErrors = {
  400: response(
    'Invalid request data (VALIDATION_ERROR) or malformed JSON (INVALID_JSON).',
  ),
  413: response('The JSON body exceeds the size limit.', 'ApiError', {
    error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' },
  }),
  415: response('Unsupported body encoding.', 'ApiError', {
    error: {
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Unsupported body encoding',
    },
  }),
  500: serverError,
};

const state: API.SchemaObject = { type: 'string', enum: ['up', 'down'] };
export const sharedSchemas = {
  ApiError: object({
    error: object({
      code: { type: 'string', example: 'VALIDATION_ERROR' },
      message: { type: 'string', example: 'Invalid request data.' },
    }),
  }),
  HealthResponse: object({
    status: { type: 'string', enum: ['ok'] },
    service: { type: 'string', enum: ['tomato-live-backend'] },
  }),
  ReadinessResponse: object({
    status: { type: 'string', enum: ['ready', 'not_ready'] },
    services: object({ postgres: state, redis: state }),
  }),
};
