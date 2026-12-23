import request from 'supertest';
import { describe, it } from 'vitest';
import { app } from '../../src/app.js';

describe('GET /health', () => {
  it('returns 200 and identifies the service in JSON', async () => {
    await request(app)
      .get('/health')
      .expect('Content-Type', /application\/json/)
      .expect(200, { status: 'ok', service: 'tomato-live-backend' });
  });
});

describe('HTTP errors', () => {
  it('returns a JSON 404 for an unknown route', async () => {
    await request(app)
      .get('/missing')
      .expect('Content-Type', /application\/json/)
      .expect(404, {
        error: { code: 'NOT_FOUND', message: 'Route not found' },
      });
  });

  it('rejects malformed JSON before routing without echoing the input', async () => {
    await request(app)
      .post('/missing')
      .type('json')
      .send('{"private":"example",')
      .expect('Content-Type', /application\/json/)
      .expect(400, {
        error: { code: 'INVALID_JSON', message: 'Malformed JSON body' },
      });
  });

  it('returns 413 for JSON larger than the parser limit', async () => {
    await request(app)
      .post('/missing')
      .send({ text: 'a'.repeat(101 * 1024) })
      .expect(413, {
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' },
      });
  });

  it('returns 415 for an unsupported JSON charset', async () => {
    await request(app)
      .post('/missing')
      .set('Content-Type', 'application/json; charset=iso-8859-1')
      .send('{}')
      .expect(415, {
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: 'Unsupported body encoding',
        },
      });
  });
});
