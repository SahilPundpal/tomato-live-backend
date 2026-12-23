import express from 'express';
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';

export const app = express();

app.disable('x-powered-by');

// Register any webhook that needs the raw request body before this parser.
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'tomato-live-backend' });
});

app.use(notFound);
app.use(errorHandler);
