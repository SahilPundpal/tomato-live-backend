import type { OpenAPIV3 as API } from 'openapi-types';
import { Role } from '../generated/prisma/enums.js';
import {
  id,
  inputErrors,
  object,
  ref,
  requestBody,
  response,
  serverError,
  token,
} from './schemas.js';

const email = {
  type: 'string',
  format: 'email',
  maxLength: 254,
  description: 'Trimmed and lowercased.',
  example: 'customer@example.com',
} satisfies API.SchemaObject;
const name = {
  type: 'string',
  minLength: 1,
  maxLength: 100,
  description: 'Trimmed, nonblank and free of control characters.',
  example: 'Example Customer',
} satisfies API.SchemaObject;
const password: API.SchemaObject = {
  type: 'string',
  format: 'password',
  writeOnly: true,
  minLength: 8,
  maxLength: 128,
  pattern: '\\S',
  description: 'Spaces are significant. Enter your own password.',
};
const user = {
  id,
  name,
  email,
  role: {
    type: 'string',
    enum: Object.values(Role),
  } satisfies API.SchemaObject,
};

export const authSchemas = {
  RegistrationRequest: object({ name, email, password }),
  LoginRequest: object({ email, password }),
  PublicUser: object(user),
  UserResponse: object({ user: ref('PublicUser') }),
  LoginResponse: object({ token, user: ref('PublicUser') }),
  ProfileResponse: object({
    user: object({ ...user, riderId: id, restaurantId: id }, Object.keys(user)),
  }),
};

export const authPaths: API.PathsObject = {
  '/api/auth/register': {
    post: {
      tags: ['Authentication'],
      summary: 'Register a customer',
      description:
        'Creates a CUSTOMER only. Extra fields, including role and profile IDs, are rejected.',
      requestBody: requestBody('RegistrationRequest'),
      responses: {
        201: response(
          'Customer registered. Log in to obtain a token.',
          'UserResponse',
        ),
        409: response(
          'Email already registered (EMAIL_ALREADY_EXISTS).',
          'ApiError',
          {
            error: {
              code: 'EMAIL_ALREADY_EXISTS',
              message: 'Email already exists.',
            },
          },
        ),
        ...inputErrors,
      },
    },
  },
  '/api/auth/login': {
    post: {
      tags: ['Authentication'],
      summary: 'Log in with a password',
      description:
        'Returns an access token for an active account with password credentials.',
      requestBody: requestBody('LoginRequest'),
      responses: {
        200: response(
          'Authenticated. Copy the token into Authorize.',
          'LoginResponse',
        ),
        401: response('Invalid credentials.', 'ApiError', {
          error: {
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid email or password.',
          },
        }),
        ...inputErrors,
      },
    },
  },
  '/api/auth/me': {
    get: {
      tags: ['Authentication'],
      summary: 'Read the current identity',
      description:
        'Returns the current user UUID and, where linked, a separate riderId or restaurantId.',
      security: [{ bearerAuth: [] }],
      responses: {
        200: response('Current public identity.', 'ProfileResponse', {
          user: {
            id: id.example,
            name: name.example,
            email: email.example,
            role: Role.CUSTOMER,
          },
        }),
        401: response('Missing, invalid or outdated credentials.', 'ApiError', {
          error: { code: 'UNAUTHORIZED', message: 'Authentication required.' },
        }),
        500: serverError,
      },
    },
  },
};
