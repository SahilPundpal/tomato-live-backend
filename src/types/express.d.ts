import type { AuthIdentity } from '../modules/auth/auth.service.js';

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthIdentity;
  }
}
