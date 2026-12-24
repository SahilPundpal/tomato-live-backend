import type { OpenAPIV3 as API } from 'openapi-types';
import { maxTotal } from '../modules/orders/order.money.js';
import { maxEventIdLength } from '../modules/payments/payment.schemas.js';
import { id, inputErrors, object, requestBody, response } from './schemas.js';

export const paymentSchemas = {
  PaymentNotification: object({
    id: {
      type: 'string',
      minLength: 1,
      maxLength: maxEventIdLength,
      description:
        'Unique opaque provider ID. No controls or whitespace-only values.',
      example: 'evt_payment_001',
    },
    type: { type: 'string', enum: ['payment.succeeded'] },
    data: object({
      order_id: id,
      amount: {
        type: 'number',
        minimum: 0,
        maximum: Number(maxTotal),
        multipleOf: 0.01,
        description: 'Exact stored order total in rupees, including zero.',
        example: 450,
      },
    }),
  }),
  PaymentReceipt: object({
    received: { type: 'boolean', enum: [true] },
    order_id: id,
    payment_status: { type: 'string', enum: ['PAID'] },
  }),
};

export const paymentPaths: API.PathsObject = {
  '/api/payments/webhook': {
    post: {
      tags: ['Payments'],
      summary: 'Record a signed mock provider payment',
      security: [],
      description:
        'Send UTF-8 application/json up to 64 KiB without compression. Sign the exact bytes, including spaces, property order and trailing newlines. The default clock window includes both ±300 second boundaries. Only PLACED orders with PENDING payment qualify. A successful payment leaves the order PLACED until the owning restaurant requests ACCEPTED. Reusing an event ID returns 409 even with a fresh signature.',
      parameters: [
        {
          name: 'X-Signature',
          in: 'header',
          required: true,
          schema: { type: 'string' },
          description:
            't=<Unix seconds>,v1=<64 hex digits>. Compute HMAC-SHA256 with the UTF-8 provider secret over the ASCII timestamp, a literal period and the original body bytes. Send exactly one header. Swagger UI does not sign requests.',
        },
      ],
      requestBody: requestBody('PaymentNotification'),
      responses: {
        ...inputErrors,
        200: response('Payment stored once.', 'PaymentReceipt', {
          received: true,
          order_id: id.example,
          payment_status: 'PAID',
        }),
        401: response(
          'INVALID_WEBHOOK_SIGNATURE for missing, ambiguous, forged or expired signatures.',
        ),
        404: response('ORDER_NOT_FOUND.'),
        409: response(
          'PAYMENT_AMOUNT_MISMATCH, PAYMENT_EVENT_ALREADY_PROCESSED, ORDER_ALREADY_PAID or PAYMENT_NOT_ALLOWED. No changes committed.',
        ),
        413: response('PAYLOAD_TOO_LARGE above 65,536 bytes.'),
        415: response(
          'UNSUPPORTED_MEDIA_TYPE for unsupported media type, charset or content encoding.',
        ),
      },
    },
  },
};
