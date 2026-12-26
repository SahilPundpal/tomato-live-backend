const errors = {
  OFFER_NOT_FOUND: [404, 'Offer not found.'],
  OFFER_UNAVAILABLE: [409, 'Offer expired or no longer available.'],
  RATE_LIMITED: [429, 'Too many requests. Please try again later.'],
  RIDER_NOT_FOUND: [404, 'Rider not found.'],
  LOCATION_SERVICE_UNAVAILABLE: [
    503,
    'Rider location service is temporarily unavailable.',
  ],
  INVALID_JSON: [400, 'Malformed JSON body'],
  UNSUPPORTED_MEDIA_TYPE: [415, 'Unsupported body encoding'],
  INVALID_WEBHOOK_SIGNATURE: [401, 'Invalid webhook signature or timestamp.'],
  PAYMENT_AMOUNT_MISMATCH: [
    409,
    'Payment amount does not match the order total.',
  ],
  PAYMENT_EVENT_ALREADY_PROCESSED: [
    409,
    'This payment event has already been processed.',
  ],
  ORDER_ALREADY_PAID: [409, 'This order is already paid.'],
  PAYMENT_NOT_ALLOWED: [409, 'Payment is not allowed for this order.'],
  VALIDATION_ERROR: [400, 'Invalid request data.'],
  INVALID_CREDENTIALS: [401, 'Invalid email or password.'],
  UNAUTHORIZED: [401, 'Authentication required.'],
  FORBIDDEN: [403, 'Access denied.'],
  EMAIL_ALREADY_EXISTS: [409, 'Email already exists.'],
  IDEMPOTENCY_KEY_REQUIRED: [400, 'Idempotency-Key is required.'],
  INVALID_IDEMPOTENCY_KEY: [400, 'Invalid Idempotency-Key.'],
  ORDER_TOTAL_OVERFLOW: [400, 'Order total exceeds the supported limit.'],
  RESTAURANT_NOT_FOUND: [404, 'Restaurant not found.'],
  RESTAURANT_UNAVAILABLE: [409, 'Restaurant unavailable.'],
  ORDER_NOT_FOUND: [404, 'Order not found.'],
  INVALID_ORDER_TRANSITION: [
    409,
    'The requested order status transition is not allowed.',
  ],
  PAYMENT_REQUIRED: [409, 'The order must be paid before acceptance.'],
  RIDER_WORKLOAD_CONFLICT: [
    409,
    'Rider workload is inconsistent with active assignments.',
  ],
  IDEMPOTENCY_CONFLICT: [
    409,
    'This idempotency key has already been used with a different request.',
  ],
} as const;

export class ApiError extends Error {
  readonly status: number;

  constructor(readonly code: keyof typeof errors) {
    const [status, message] = errors[code];
    super(message);
    this.status = status;
  }
}
