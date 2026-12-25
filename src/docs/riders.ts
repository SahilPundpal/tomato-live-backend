import type { OpenAPIV3 as API } from 'openapi-types';
import { maxLatitude } from '../modules/riders/rider.schemas.js';
import {
  id,
  inputErrors,
  object,
  requestBody,
  response,
  serverError,
} from './schemas.js';

const point = {
  lat: {
    type: 'number',
    minimum: -maxLatitude,
    maximum: maxLatitude,
    example: 21.2514,
  },
  lng: { type: 'number', minimum: -180, maximum: 180, example: 81.6296 },
} satisfies Record<string, API.SchemaObject>;

export const riderSchemas = {
  RiderOffers: object({
    offers: { type: 'array', items: object({ offer_id: id, order_id: id }) },
  }),
  RiderPing: object(point),
  RiderLocation: object({
    rider_id: id,
    ...point,
    last_seen_at: {
      type: 'string',
      format: 'date-time',
      description: 'Redis ingestion time, UTC.',
    },
  }),
};
export const riderPaths: API.PathsObject = {
  '/api/riders/{id}/offers': {
    get: {
      tags: ['Riders'],
      summary: 'List your pending rider offers',
      description:
        'Only the active rider who owns this profile can read these offers. Offers disappear at their 30-second PostgreSQL deadline. Results are ordered by deadline and offer UUID.',
      security: [{ bearerAuth: [] }],
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: id,
          description: 'Own rider profile UUID from riders[].id.',
        },
      ],
      responses: {
        200: response('Current offers, or an empty array.', 'RiderOffers', {
          offers: [
            {
              offer_id: id.example,
              order_id: '14103a95-7082-4b37-8613-f4b15cb24dab',
            },
          ],
        }),
        400: response('VALIDATION_ERROR for an invalid rider UUID.'),
        401: response(
          'UNAUTHORIZED for invalid credentials or an inactive account.',
        ),
        403: response('FORBIDDEN for non-rider roles.'),
        404: response(
          'RIDER_NOT_FOUND for a missing, inactive or inaccessible profile.',
        ),
        500: serverError,
      },
    },
  },
  '/api/riders/{id}/location': {
    post: {
      tags: ['Riders'],
      summary: 'Update your rider location',
      description:
        'Send a ping every five seconds with the rider token, including when stationary. Repeating coordinates refreshes the heartbeat. The response echoes submitted coordinates. No idempotency key is required.',
      security: [{ bearerAuth: [] }],
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: id,
          description:
            'Own rider profile UUID, returned as riders[].id by actor provisioning.',
        },
      ],
      requestBody: requestBody('RiderPing'),
      responses: {
        ...inputErrors,
        200: response(
          'Latest position and heartbeat recorded.',
          'RiderLocation',
          {
            rider_id: id.example,
            lat: 21.2514,
            lng: 81.6296,
            last_seen_at: '2026-12-24T10:12:34.567Z',
          },
        ),
        401: response(
          'UNAUTHORIZED for missing or invalid credentials or an inactive account.',
        ),
        403: response('FORBIDDEN for non-rider roles.'),
        404: response(
          'RIDER_NOT_FOUND for a missing, inactive or inaccessible profile.',
        ),
        503: response(
          'LOCATION_SERVICE_UNAVAILABLE. Send the next current position when service resumes.',
        ),
      },
    },
  },
};
