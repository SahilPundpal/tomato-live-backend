import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';

const up = () => Promise.resolve();
const down = () =>
  Promise.reject(
    new Error('private failure at db.internal with sensitive details'),
  );

describe('GET /ready', () => {
  it.each([
    ['up', 'up', 200],
    ['up', 'down', 503],
    ['down', 'up', 503],
    ['down', 'down', 503],
  ] as const)(
    'reports postgres %s and redis %s without disclosing internal errors',
    async (postgres, redis, status) => {
      const app = createApp({
        postgres: postgres === 'up' ? up : down,
        redis: redis === 'up' ? up : down,
      });
      await request(app)
        .get('/ready')
        .expect('Content-Type', /application\/json/)
        .expect(status, {
          status: status === 200 ? 'ready' : 'not_ready',
          services: { postgres, redis },
        });
    },
  );

  it('starts both checks concurrently', async () => {
    let release: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = createApp(
      {
        postgres: () => promise,
        redis: () => {
          release();
          return Promise.resolve();
        },
      },
      250,
    );
    await request(app).get('/ready').expect(200);
  });

  it('times out a stalled check and preserves the healthy result', async () => {
    const app = createApp(
      { postgres: up, redis: () => new Promise<void>(() => {}) },
      20,
    );
    await request(app)
      .get('/ready')
      .expect(503, {
        status: 'not_ready',
        services: { postgres: 'up', redis: 'down' },
      });
  });

  it('rechecks a previously unavailable service on the next request', async () => {
    const redis = vi
      .fn(up)
      .mockRejectedValueOnce(new Error('temporarily down'));
    const app = createApp({ postgres: up, redis });
    await request(app).get('/ready').expect(503);
    await request(app).get('/ready').expect(200);
  });

  it('keeps /health independent of both failed dependencies', async () => {
    const failed = vi.fn(down);
    const app = createApp({ postgres: failed, redis: failed });
    await request(app)
      .get('/health')
      .expect(200, { status: 'ok', service: 'tomato-live-backend' });
    expect(failed).not.toHaveBeenCalled();
  });
});
