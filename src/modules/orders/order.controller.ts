import type { RequestHandler } from 'express';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import {
  keySchema,
  orderIdSchema,
  orderSchema,
  statusSchema,
} from './order.schemas.js';
import { changeOrderStatus } from './order.status.js';
import { serializeOrder } from './order.serializer.js';
import { createOrder, getOrder } from './order.service.js';

export function createOrderHandler(prisma: PrismaClient): RequestHandler {
  return async (req, res) => {
    if (!req.user) throw new ApiError('UNAUTHORIZED');
    const keys = req.headersDistinct['idempotency-key'];
    if (!keys) throw new ApiError('IDEMPOTENCY_KEY_REQUIRED');
    const key = keySchema.safeParse(keys);
    if (!key.success) throw new ApiError('INVALID_IDEMPOTENCY_KEY');
    const input = orderSchema.safeParse(req.body);
    if (!input.success) throw new ApiError('VALIDATION_ERROR');
    const { order, replayed } = await createOrder(
      prisma,
      req.user.id,
      key.data[0],
      input.data,
    );
    if (replayed) res.set('Idempotency-Replayed', 'true');
    res
      .status(replayed ? 200 : 201)
      .json(serializeOrder(order, req.user.role, true));
  };
}

export function statusHandler(prisma: PrismaClient): RequestHandler {
  return async (req, res) => {
    if (!req.user) throw new ApiError('UNAUTHORIZED');
    const id = orderIdSchema.safeParse(req.params.id);
    const input = statusSchema.safeParse(req.body);
    if (!id.success || !input.success) throw new ApiError('VALIDATION_ERROR');
    const order = await changeOrderStatus(
      prisma,
      req.user,
      id.data,
      input.data,
    );
    res.json(serializeOrder(order, req.user.role));
  };
}

export function getOrderHandler(prisma: PrismaClient): RequestHandler {
  return async (req, res) => {
    if (!req.user) throw new ApiError('UNAUTHORIZED');
    const id = orderIdSchema.safeParse(req.params.id);
    if (!id.success) throw new ApiError('VALIDATION_ERROR');
    const order = await getOrder(prisma, req.user, id.data);
    res.json(serializeOrder(order, req.user.role));
  };
}
