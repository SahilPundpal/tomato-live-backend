import type { OpenAPIV3 as API } from 'openapi-types';
import { OrderStatus, PaymentStatus } from '../generated/prisma/enums.js';
import { maxTotal } from '../modules/orders/order.money.js';
import {
  keyPattern,
  maxKeyLength,
  maxItems,
  maxReasonLength,
  maxUnitPrice,
  maxAddressLength,
} from '../modules/orders/order.schemas.js';
import {
  id,
  inputErrors,
  object,
  ref,
  requestBody,
  response,
  serverError,
} from './schemas.js';

const example = {
  restaurant_id: '8c8e96d3-a4a1-4f44-b633-0d32261b69ab',
  items: [
    { name: 'Paneer Butter Masala', quantity: 2, unit_price: 180 },
    { name: 'Butter Naan', quantity: 3, unit_price: 30 },
  ],
  delivery_location: { lat: 21.2514, lng: 81.6296 },
  delivery_address: 'NIT Raipur, Chhattisgarh',
};
const placed = {
  id: id.example,
  status: 'PLACED',
  payment_status: 'PENDING',
  total: 450,
  ...example,
  created_at: '2026-12-23T12:00:00.000Z',
};
const text = (maxLength: number): API.SchemaObject => ({
  type: 'string',
  minLength: 1,
  maxLength,
  description: 'Trimmed, nonblank text without control characters.',
});
const input = {
  restaurant_id: { ...id, description: 'Active Restaurant profile UUID.' },
  items: {
    type: 'array',
    minItems: 1,
    maxItems,
    items: ref('OrderItem'),
  } satisfies API.SchemaObject,
  delivery_location: object({
    lat: { type: 'number', minimum: -90, maximum: 90 },
    lng: { type: 'number', minimum: -180, maximum: 180 },
  }),
  delivery_address: text(maxAddressLength),
};
const timestamp: API.SchemaObject = { type: 'string', format: 'date-time' };
const result = {
  ...input,
  id,
  status: { type: 'string', enum: Object.values(OrderStatus) },
  payment_status: { type: 'string', enum: Object.values(PaymentStatus) },
  total: {
    type: 'number',
    minimum: 0,
    maximum: Number(maxTotal),
    multipleOf: 0.01,
    description: 'Server-calculated total in rupees. Zero is allowed.',
  },
  created_at: timestamp,
} satisfies Record<string, API.SchemaObject>;
const lifecycle = {
  accepted_at: timestamp,
  ready_at: timestamp,
  picked_up_at: timestamp,
  delivered_at: timestamp,
  cancelled_at: timestamp,
};
const targets = Object.values(OrderStatus).filter(
  (status) => status !== 'PLACED',
);
const statusExamples = Object.fromEntries(
  targets.map((status) => [
    status,
    {
      value:
        status === 'CANCELLED'
          ? { status, reason: 'Restaurant cannot fulfil the order' }
          : { status },
    },
  ]),
);
const accepted = {
  ...placed,
  payment_status: 'PAID',
  accepted_at: '2026-12-23T12:02:00.000Z',
};
const ready = { ...accepted, ready_at: '2026-12-23T12:15:00.000Z' };
const pickedUp = { ...ready, picked_up_at: '2026-12-23T12:18:00.000Z' };
const deliveredAt = '2026-12-23T12:32:00.000Z';
const cancelledAt = '2026-12-23T12:03:00.000Z';
const statusResults = {
  ACCEPTED: {
    value: {
      ...accepted,
      delivery_address: undefined,
      status: 'ACCEPTED',
      updated_at: accepted.accepted_at,
    },
  },
  READY: {
    value: {
      ...ready,
      delivery_address: undefined,
      status: 'READY',
      updated_at: ready.ready_at,
    },
  },
  PICKED_UP: {
    value: {
      ...pickedUp,
      status: 'PICKED_UP',
      updated_at: pickedUp.picked_up_at,
    },
  },
  DELIVERED: {
    value: {
      ...pickedUp,
      status: 'DELIVERED',
      delivered_at: deliveredAt,
      updated_at: deliveredAt,
    },
  },
  CANCELLED: {
    value: {
      ...accepted,
      delivery_address: undefined,
      status: 'CANCELLED',
      cancelled_at: cancelledAt,
      updated_at: cancelledAt,
    },
  },
};
export const orderSchemas = {
  OrderItem: object({
    name: text(150),
    quantity: { type: 'integer', minimum: 1, maximum: 999 },
    unit_price: {
      type: 'number',
      minimum: 0,
      maximum: maxUnitPrice,
      multipleOf: 0.01,
      description:
        'Synthetic item price in rupees, at most two decimal places.',
    },
  }),
  CreateOrderRequest: { ...object(input), example },
  OrderStatusRequest: {
    oneOf: [
      object({
        status: {
          type: 'string',
          enum: Object.values(OrderStatus).filter((s) => s !== 'CANCELLED'),
        },
      }),
      object(
        {
          status: { type: 'string', enum: ['CANCELLED'] },
          reason: {
            type: 'string',
            minLength: 1,
            maxLength: maxReasonLength,
            pattern: '\\S',
            description:
              'Optional, trimmed and nonblank. Control characters are rejected.',
          },
        },
        ['status'],
      ),
    ],
  } satisfies API.SchemaObject,
  CreatedOrder: object({ ...result, ...lifecycle }, Object.keys(result)),
  Order: object(
    {
      ...result,
      ...lifecycle,
      updated_at: timestamp,
      eta_minutes: { type: 'integer', nullable: true, minimum: 0 },
      eta_kind: {
        type: 'string',
        enum: ['estimate', 'unavailable', 'delivered'],
      },
    },
    [
      ...Object.keys(result).filter((key) => key !== 'delivery_address'),
      'updated_at',
    ],
  ),
};

const unauthorized = response(
  'Missing or invalid authentication.',
  'ApiError',
  {
    error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
  },
);
export const orderPaths: API.PathsObject = {
  '/api/orders': {
    post: {
      tags: ['Orders'],
      summary: 'Place an order as a customer',
      description:
        'Authorize with a customer token and replace restaurant_id with an active profile UUID. Total is the sum of quantity × unit_price in rupees, up to 9,999,999,999.99. Payment starts PENDING even for zero totals. Submit the example with key order-request-001 for 201. Repeat it with that key for 200 and the current state of the same order. Change the first quantity from 2 to 3 with that key for 409. Item sequence matters.',
      security: [{ bearerAuth: [] }],
      parameters: [
        {
          in: 'header',
          name: 'Idempotency-Key',
          required: true,
          description:
            'One nonblank printable ASCII key per customer and order. Case-sensitive after trimming outer spaces. Commas and duplicate headers are rejected. Use the same key after a timeout.',
          example: 'order-request-001',
          schema: {
            type: 'string',
            minLength: 1,
            maxLength: maxKeyLength,
            pattern: keyPattern.source,
          },
        },
      ],
      requestBody: requestBody('CreateOrderRequest'),
      responses: {
        ...inputErrors,
        200: {
          ...response(
            'Existing order in its current state. No new writes.',
            'CreatedOrder',
            placed,
          ),
          headers: {
            'Idempotency-Replayed': {
              description:
                'Always true on a successful replay. Omitted on creation.',
              schema: { type: 'boolean', example: true },
            },
          },
        },
        201: response(
          'New order placed. Idempotency-Replayed is omitted.',
          'CreatedOrder',
          placed,
        ),
        400: response(
          'Invalid JSON or order data, excessive price precision, ORDER_TOTAL_OVERFLOW, IDEMPOTENCY_KEY_REQUIRED or INVALID_IDEMPOTENCY_KEY.',
        ),
        401: unauthorized,
        403: response('Only customers may place orders.', 'ApiError', {
          error: { code: 'FORBIDDEN', message: 'Access denied.' },
        }),
        404: response('Restaurant profile not found.', 'ApiError', {
          error: {
            code: 'RESTAURANT_NOT_FOUND',
            message: 'Restaurant not found.',
          },
        }),
        409: response(
          'IDEMPOTENCY_CONFLICT for different contents under this customer’s key, or RESTAURANT_UNAVAILABLE for a new placement.',
          'ApiError',
          {
            error: {
              code: 'IDEMPOTENCY_CONFLICT',
              message:
                'This idempotency key has already been used with a different request.',
            },
          },
        ),
      },
    },
  },
  '/api/orders/{id}/status': {
    post: {
      tags: ['Orders'],
      summary: 'Change the status of an order',
      description: [
        'Requires an active account and the appropriate active profile. PLACED is the initial state only. Repeating or skipping a step returns 409.',
        '',
        '| From | To | Authorized actor and conditions |',
        '| --- | --- | --- |',
        '| PLACED | ACCEPTED | Owning restaurant, payment PAID even for zero totals |',
        '| PLACED | CANCELLED | Owning customer, owning restaurant or admin |',
        '| ACCEPTED | READY | Owning restaurant. Records one pending ORDER_READY event |',
        '| ACCEPTED | CANCELLED | Owning restaurant or admin |',
        '| READY | PICKED_UP | Assigned rider with an accepted offer and open assignment |',
        '| PICKED_UP | DELIVERED | Same assigned rider. Completes the assignment and releases one slot |',
        '',
        'DELIVERED and CANCELLED are terminal. Cancellation preserves payment status. Only cancellation accepts a reason. Restaurant responses omit delivery_address.',
      ].join('\n'),
      security: [{ bearerAuth: [] }],
      parameters: [{ in: 'path', name: 'id', required: true, schema: id }],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: ref('OrderStatusRequest'),
            examples: statusExamples,
          },
        },
      },
      responses: {
        ...inputErrors,
        200: {
          description: 'Committed order with lifecycle timestamps.',
          content: {
            'application/json': {
              schema: ref('Order'),
              examples: statusResults,
            },
          },
        },
        401: unauthorized,
        403: response('Disallowed role.', 'ApiError', {
          error: { code: 'FORBIDDEN', message: 'Access denied.' },
        }),
        404: response(
          'Unknown or inaccessible order, inactive profile or missing confirmed assignment.',
          'ApiError',
          { error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' } },
        ),
        409: response(
          'INVALID_ORDER_TRANSITION, PAYMENT_REQUIRED or RIDER_WORKLOAD_CONFLICT.',
          'ApiError',
          {
            error: {
              code: 'INVALID_ORDER_TRANSITION',
              message: 'The requested order status transition is not allowed.',
            },
          },
        ),
      },
    },
  },
  '/api/orders/{id}': {
    get: {
      tags: ['Orders'],
      summary: 'Retrieve a visible order',
      description:
        'Available to the customer who placed it, the active owning restaurant, the active assigned rider and administrators. Restaurant responses omit delivery_address. Missing and inaccessible orders share the same 404.',
      security: [{ bearerAuth: [] }],
      parameters: [{ in: 'path', name: 'id', required: true, schema: id }],
      responses: {
        200: response('Current order.', 'Order', {
          ...placed,
          updated_at: placed.created_at,
        }),
        400: response('Invalid order UUID.'),
        401: unauthorized,
        404: response('Missing or inaccessible order.', 'ApiError', {
          error: { code: 'ORDER_NOT_FOUND', message: 'Order not found.' },
        }),
        500: serverError,
      },
    },
  },
};
