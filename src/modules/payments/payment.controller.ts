import type { RequestHandler } from 'express';
import type { WebhookConfig } from '../../config/env.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { parsePayment } from './payment.schemas.js';
import { processPayment } from './payment.service.js';
import { verifySignature } from './payment.signature.js';

export function paymentHandler(
  prisma: PrismaClient,
  config: WebhookConfig,
): RequestHandler {
  return async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    verifySignature(req.headersDistinct['x-signature'], raw, config);
    const event = parsePayment(raw);
    const order = await processPayment(prisma, event);
    res.json({
      received: true,
      order_id: order.id,
      payment_status: order.paymentStatus,
    });
  };
}
