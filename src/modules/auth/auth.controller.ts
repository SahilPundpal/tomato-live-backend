import type { RequestHandler } from 'express';
import { ApiError } from '../../utils/apiError.js';
import { loginSchema, registerSchema } from './auth.schemas.js';
import {
  type AuthDependencies,
  login,
  registerCustomer,
} from './auth.service.js';

export function registerHandler(auth: AuthDependencies): RequestHandler {
  return async (req, res) => {
    const input = registerSchema.safeParse(req.body);
    if (!input.success) throw new ApiError('VALIDATION_ERROR');
    const user = await registerCustomer(auth, input.data);
    res.status(201).json({ user });
  };
}

export function loginHandler(auth: AuthDependencies): RequestHandler {
  return async (req, res) => {
    const input = loginSchema.safeParse(req.body);
    if (!input.success) throw new ApiError('VALIDATION_ERROR');
    res.json(await login(auth, input.data));
  };
}

export const meHandler: RequestHandler = (req, res) => {
  if (!req.user) throw new ApiError('UNAUTHORIZED');
  const { id, name, email, role, riderId, restaurantId } = req.user;
  res.json({ user: { id, name, email, role, riderId, restaurantId } });
};
