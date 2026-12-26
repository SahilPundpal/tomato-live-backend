import type { OpenAPIV3 as API } from 'openapi-types';
import { id, object, response, requestBody, serverError } from './schemas.js';
const text = { type: 'string' } as const;
const count = { type: 'integer', minimum: 0 } as const;
const eta = { ...count, nullable: true };
const order = { id, status: text, total: { type: 'number' } as const };
const facts = { eta_minutes: eta, delay_reason: text };
const security = [{ bearerAuth: [] }];
const path = (name: string): API.ParameterObject => ({
  name,
  required: true,
  in: 'path',
  schema: id,
});
const errors = {
  400: response('Invalid input.'),
  401: response('Authentication required.'),
  403: response('Role denied.'),
  404: response('Resource inaccessible.'),
  500: serverError,
};
export const limited = {
  ...response('Request limit reached.'),
  headers: { 'Retry-After': { schema: count } },
};
export const liveSchemas = {
  Service: object({ service: text, docs: text, health: text, ready: text }),
  AcceptedOffer: object(
    {
      ...order,
      order_id: id,
      offer_id: id,
      assignment_id: id,
      route: object({
        pickups: { type: 'array', items: id },
        dropoffs: { type: 'array', items: id },
      }),
    },
    [...Object.keys(order), 'order_id', 'offer_id', 'assignment_id'],
  ),
  SupportRequest: object({
    order_id: id,
    question: {
      type: 'string',
      minLength: 1,
      maxLength: 500,
      example: 'When will my order arrive?',
    },
  }),
  SupportAnswer: object({
    answer: text,
    order_id: id,
    status: text,
    payment_status: text,
    assigned: { type: 'boolean' },
    ...facts,
    source: { type: 'string', enum: ['tool_call', 'fallback'] },
    tools: { type: 'array', items: text },
  }),
  Operations: object({
    limit: count,
    offset: count,
    orders: { type: 'array', items: object({ ...order, ...facts }) },
    counts: { type: 'object', additionalProperties: count },
  }),
};
export const livePaths: API.PathsObject = {
  '/': {
    get: {
      tags: ['Health'],
      summary: 'Service links',
      responses: { 200: response('Service information.', 'Service') },
    },
  },
  '/api/riders/{id}/offers/{offerId}/accept': {
    post: {
      tags: ['Riders'],
      summary: 'Accept your unexpired offer',
      description:
        'Use the rider profile ID. No body required. A repeat returns 409. The order stays READY.',
      security,
      parameters: [path('id'), path('offerId')],
      responses: {
        ...errors,
        200: response('Assignment committed.', 'AcceptedOffer'),
        409: response('Unavailable offer or inconsistent reservation.'),
      },
    },
  },
  '/api/orders/{id}/track': {
    get: {
      tags: ['Orders'],
      summary: 'Stream your order with Server-Sent Events',
      description:
        'Owning customer only. Reconnect for a fresh snapshot. Events include snapshot, assignment, location, eta and status. Use curl -N for streaming.',
      security,
      parameters: [path('id')],
      responses: {
        ...errors,
        200: {
          description:
            'Snapshots with status, assignment, location, estimated minutes, delay category and timestamp. Ends on delivery or cancellation.',
          content: {
            'text/event-stream': {
              schema: text,
              example:
                'event: snapshot\ndata: {"status":"READY","eta_minutes":null}\n\n',
            },
          },
        },
      },
    },
  },
  '/api/support/ask': {
    post: {
      tags: ['Support'],
      summary: 'Ask about your order',
      security,
      requestBody: requestBody('SupportRequest'),
      responses: {
        ...errors,
        200: response(
          'Backend facts with provider or fallback provenance.',
          'SupportAnswer',
        ),
        429: limited,
      },
    },
  },
  '/api/admin/delays': {
    get: {
      tags: ['Operations'],
      summary: 'Admin only. Delay categories and page counts',
      security,
      parameters: [
        {
          name: 'limit',
          in: 'query',
          schema: { ...count, minimum: 1, maximum: 100, default: 50 },
        },
        {
          name: 'offset',
          in: 'query',
          schema: { ...count, maximum: 100000, default: 0 },
        },
      ],
      responses: {
        ...errors,
        200: response('Most recent orders first.', 'Operations'),
      },
    },
  },
};
