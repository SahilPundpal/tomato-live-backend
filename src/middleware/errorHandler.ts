import type { ErrorRequestHandler } from 'express';
import { ApiError } from '../utils/apiError.js';

export const errorHandler: ErrorRequestHandler = (
  err: unknown,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof ApiError) {
    if (err.code === 'UNAUTHORIZED') res.set('WWW-Authenticate', 'Bearer');
    res
      .status(err.status)
      .json({ error: { code: err.code, message: err.message } });
    return;
  }

  // Express parser errors may contain the submitted body. Only send fixed messages.
  if (err instanceof Error && 'type' in err) {
    switch (err.type) {
      case 'entity.parse.failed':
        res.status(400).json({
          error: { code: 'INVALID_JSON', message: 'Malformed JSON body' },
        });
        return;
      case 'entity.too.large':
        res.status(413).json({
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: 'Request body too large',
          },
        });
        return;
      case 'charset.unsupported':
      case 'encoding.unsupported':
        res.status(415).json({
          error: {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'Unsupported body encoding',
          },
        });
        return;
    }
  }

  console.error('Unexpected request error');
  res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  });
};
