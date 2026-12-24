const errors = {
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
