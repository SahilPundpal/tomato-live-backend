const errors = {
  VALIDATION_ERROR: [400, 'Invalid request data.'],
  INVALID_CREDENTIALS: [401, 'Invalid email or password.'],
  UNAUTHORIZED: [401, 'Authentication required.'],
  FORBIDDEN: [403, 'Access denied.'],
  EMAIL_ALREADY_EXISTS: [409, 'Email already exists.'],
} as const;

export class ApiError extends Error {
  readonly status: number;

  constructor(readonly code: keyof typeof errors) {
    const [status, message] = errors[code];
    super(message);
    this.status = status;
  }
}
