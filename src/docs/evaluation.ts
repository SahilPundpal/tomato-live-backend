import type { OpenAPIV3 as API } from 'openapi-types';
import {
  maxActors,
  maxCapacity,
} from '../modules/evaluation/evaluation.schemas.js';
import {
  id,
  inputErrors,
  object,
  ref,
  requestBody,
  response,
  token,
} from './schemas.js';

const count: API.SchemaObject = {
  type: 'integer',
  minimum: 0,
  maximum: maxActors,
  example: 1,
};
const capacity: API.SchemaObject = {
  type: 'integer',
  minimum: 1,
  maximum: maxCapacity,
  example: 2,
};

export const evaluationSchemas = {
  EvaluationRequest: object({
    riders: count,
    restaurants: count,
    customers: count,
    near: object({
      lat: { type: 'number', minimum: -90, maximum: 90, example: 21.2514 },
      lng: { type: 'number', minimum: -180, maximum: 180, example: 81.6296 },
    }),
    rider_capacity: capacity,
  }),
  EvaluationActor: object({ id, token }),
  RiderActor: object({ id, token, capacity }),
  EvaluationResponse: object({
    riders: {
      type: 'array',
      items: ref('RiderActor'),
      description: 'Rider profile IDs.',
    },
    restaurants: {
      type: 'array',
      items: ref('EvaluationActor'),
      description: 'Restaurant profile IDs.',
    },
    customers: {
      type: 'array',
      items: ref('EvaluationActor'),
      description: 'Customer user IDs.',
    },
  }),
};

export const evaluationPaths: API.PathsObject = {
  '/api/eval/actors': {
    post: {
      tags: ['Evaluation'],
      summary: 'Generate synthetic evaluation actors',
      description:
        'Public on isolated evaluation deployments. Each call creates new accounts. Restaurants are within approximately 500 metres of near. Zero counts produce empty arrays. Tokens identify the associated users. Use a generated token directly in Authorize.',
      requestBody: requestBody('EvaluationRequest'),
      responses: {
        200: response(
          'New actors and signed credentials. Keep these tokens private.',
          'EvaluationResponse',
          {
            riders: [
              {
                id: '682f2a5c-38e3-49ee-b16c-357912ae0379',
                token: '<rider token>',
                capacity: 2,
              },
            ],
            restaurants: [
              {
                id: '8c8e96d3-a4a1-4f44-b633-0d32261b69ab',
                token: '<restaurant token>',
              },
            ],
            customers: [
              {
                id: 'cb340ba2-5e99-4b36-97e0-7cfe8227194d',
                token: '<customer token>',
              },
            ],
          },
        ),
        ...inputErrors,
      },
    },
  },
};
