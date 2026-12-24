import { raw, Router } from 'express';
import type { WebhookConfig } from '../../config/env.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import { paymentHandler } from './payment.controller.js';

const jsonType =
  /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:"utf-?8"|utf-?8))?[ \t]*$/i;

export function paymentRouter(prisma: PrismaClient, config: WebhookConfig) {
  const router = Router();
  router.post(
    '/webhook',
    (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const types = req.headersDistinct['content-type'];
      const encoding = req.headers['content-encoding'];
      if (
        types?.length !== 1 ||
        !jsonType.test(types[0] ?? '') ||
        (encoding !== undefined && encoding.toLowerCase() !== 'identity')
      )
        throw new ApiError('UNSUPPORTED_MEDIA_TYPE');
      next();
    },
    raw({ type: () => true, limit: '64kb', inflate: false }),
    paymentHandler(prisma, config),
  );
  return router;
}
