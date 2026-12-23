import type { RequestHandler } from 'express';
import { ApiError } from '../../utils/apiError.js';
import type { AuthDependencies } from '../auth/auth.service.js';
import { evaluationSchema } from './evaluation.schemas.js';
import { provisionActors } from './evaluation.service.js';

export function actorsHandler(auth: AuthDependencies): RequestHandler {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const input = evaluationSchema.safeParse(req.body);
    if (!input.success) throw new ApiError('VALIDATION_ERROR');
    res.json(await provisionActors(input.data, auth));
  };
}
