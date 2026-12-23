import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import SwaggerParser from '@apidevtools/swagger-parser';
import type { OpenAPIV3 } from 'openapi-types';
import request from 'supertest';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { createDatabase } from '../../src/config/database.js';
import { parseEnv } from '../../src/config/env.js';
import { verifyToken } from '../../src/utils/jwt.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
const database = createDatabase(env.DATABASE_URL);
const { prisma } = database;
const jwt = { secret: randomBytes(32), expiresInSeconds: 3600 };
const deps = {
  postgres: database.check,
  redis: () => Promise.resolve(),
  auth: { prisma, jwt },
};
const app = createApp({ ...deps, enableEvalEndpoints: true });
const disabled = createApp({ ...deps, enableEvalEndpoints: false });
const path = '/api/eval/actors';
const input = {
  riders: 1,
  restaurants: 1,
  customers: 1,
  near: { lat: 21.2514, lng: 81.6296 },
  rider_capacity: 2,
};
const actor = z.strictObject({ id: z.uuid(), token: z.string().min(1) });
const response = z.strictObject({
  riders: z.array(actor.extend({ capacity: z.int() })),
  restaurants: z.array(actor),
  customers: z.array(actor),
});

// Capture only this suite's preallocated user IDs, including failed requests.
const inserts = vi.spyOn(prisma.user, 'createMany');
const ids = () =>
  inserts.mock.calls.flatMap(([args]) =>
    [args?.data ?? []]
      .flat()
      .map((user) => user.id)
      .filter((id): id is string => !!id),
  );
afterEach(async () => {
  const created = ids();
  inserts.mockClear();
  if (!created.length) return;
  await prisma.$transaction([
    prisma.rider.deleteMany({ where: { userId: { in: created } } }),
    prisma.restaurant.deleteMany({ where: { userId: { in: created } } }),
    prisma.user.deleteMany({ where: { id: { in: created } } }),
  ]);
});
afterAll(async () => {
  inserts.mockRestore();
  await database.close();
  expect(database.pool.totalCount).toBe(0);
});

async function generate(body = input) {
  const res = await request(app)
    .post(path)
    .send(body)
    .expect(200)
    .expect('Cache-Control', /no-store/);
  const actors = response.parse(res.body);
  expect(actors.riders).toHaveLength(body.riders);
  expect(actors.restaurants).toHaveLength(body.restaurants);
  expect(actors.customers).toHaveLength(body.customers);
  return actors;
}

it('provisions one of each actor without authentication and maps profile IDs to the JWT subjects', async () => {
  const actors = await generate();
  expect(inserts).toHaveBeenCalledTimes(1);
  expect(ids()).toHaveLength(3);
  for (const [role, entries] of [
    ['RIDER', actors.riders],
    ['RESTAURANT', actors.restaurants],
    ['CUSTOMER', actors.customers],
  ] as const) {
    for (const { id, token } of entries) {
      const claims = await verifyToken(token, jwt);
      expect(claims.role).toBe(role);
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: claims.sub },
        include: { rider: true, restaurant: true },
      });
      expect(user).toMatchObject({ role, isActive: true, passwordHash: null });
      expect(user.email).toMatch(/@example\.invalid$/);
      const profile =
        role === 'RIDER'
          ? { riderId: id }
          : role === 'RESTAURANT'
            ? { restaurantId: id }
            : {};
      if (role === 'RIDER') {
        expect(user.rider).toMatchObject({
          id,
          userId: user.id,
          capacity: 2,
          activeOrderCount: 0,
          reservedOfferCount: 0,
          isActive: true,
        });
        expect(user.id).not.toBe(id);
      } else if (role === 'RESTAURANT') {
        expect(user.restaurant).toMatchObject({
          id,
          userId: user.id,
          isActive: true,
        });
        expect(user.id).not.toBe(id);
        const restaurant = await prisma.restaurant.findUniqueOrThrow({
          where: { id },
        });
        expect(
          Math.abs(Number(restaurant.latitude) - input.near.lat),
        ).toBeLessThan(0.0046);
        expect(
          Math.abs(Number(restaurant.longitude) - input.near.lng),
        ).toBeLessThan(0.005);
      } else {
        expect(user.id).toBe(id);
        expect(user.rider).toBeNull();
        expect(user.restaurant).toBeNull();
      }
      await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer ' + token)
        .expect(200, {
          user: {
            id: user.id,
            name: user.name,
            email: user.email,
            role,
            ...profile,
          },
        });
      await request(app)
        .post('/api/auth/login')
        .send({ email: user.email, password: randomUUID() })
        .expect(401, {
          error: {
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid email or password.',
          },
        });
    }
  }
  expect(actors.riders[0]?.capacity).toBe(2);
});

it('returns separate UUIDs and synthetic emails across repeated and concurrent calls', async () => {
  const batch = {
    ...input,
    riders: 3,
    restaurants: 2,
    customers: 4,
    rider_capacity: 100,
  };
  const first = await generate(batch);
  const all = [
    first,
    ...(await Promise.all([generate(batch), generate(batch)])),
  ];
  const returned = all.flatMap((a) =>
    [...a.riders, ...a.restaurants, ...a.customers].map((x) => x.id),
  );
  expect(new Set(returned).size).toBe(27);
  expect(new Set(ids()).size).toBe(27);
  const rows = await prisma.user.findMany({
    where: { id: { in: ids() } },
    select: { email: true },
  });
  expect(new Set(rows.map((row) => row.email)).size).toBe(27);
  expect(all.every((a) => a.riders.every((r) => r.capacity === 100))).toBe(
    true,
  );
  expect(
    await prisma.rider.count({
      where: { userId: { in: ids() }, capacity: 100 },
    }),
  ).toBe(9);
});

it.each([
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
])(
  'supports single categories %i/%i/%i',
  async (riders, restaurants, customers) => {
    const result = await generate({
      ...input,
      riders,
      restaurants,
      customers,
      rider_capacity: 1,
    });
    if (riders) expect(result.riders[0]?.capacity).toBe(1);
    expect(ids()).toHaveLength(1);
  },
);

it('skips the transaction for an empty batch', async () => {
  const transaction = vi.spyOn(prisma, '$transaction');
  try {
    await generate({ ...input, riders: 0, restaurants: 0, customers: 0 });
    expect(transaction).not.toHaveBeenCalled();
    expect(ids()).toHaveLength(0);
  } finally {
    transaction.mockRestore();
  }
});

it('returns the normal 404 without writes when disabled, including malformed input', async () => {
  for (const data of [input, '{']) {
    await request(disabled)
      .post(path)
      .type('json')
      .send(data)
      .expect(404, {
        error: { code: 'NOT_FOUND', message: 'Route not found' },
      });
  }
  expect(inserts).not.toHaveBeenCalled();
});

it('rolls back users and riders when PostgreSQL rejects the restaurant insert', async () => {
  // Replace only the final batch with a real write violating the latitude check.
  const insert = prisma.restaurant.createMany.bind(prisma.restaurant);
  const broken = vi
    .spyOn(prisma.restaurant, 'createMany')
    .mockImplementationOnce((args) => {
      if (!args) throw new Error('Expected a restaurant batch');
      const rows = [args.data].flat();
      return insert({ data: rows.map((row) => ({ ...row, latitude: 91 })) });
    });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await request(app)
      .post(path)
      .send(input)
      .expect(500, {
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
      });
    expect(broken).toHaveBeenCalledOnce();
    expect(ids()).toHaveLength(3);
    const userId = { in: ids() };
    expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
    expect(await prisma.rider.count({ where: { userId } })).toBe(0);
    expect(await prisma.restaurant.count({ where: { userId } })).toBe(0);
  } finally {
    broken.mockRestore();
    log.mockRestore();
  }
});

it.each([
  ...['riders', 'restaurants', 'customers'].flatMap((field) =>
    [undefined, -1, 1.5, 1001, '1'].map((value) => ({ [field]: value })),
  ),
  ...[undefined, 0, -1, 1.5, 101, '2'].map((rider_capacity) => ({
    rider_capacity,
  })),
  ...[
    undefined,
    null,
    [],
    { lat: 0 },
    { lng: 0 },
    { lat: 91, lng: 0 },
    { lat: -91, lng: 0 },
    { lat: 0, lng: 181 },
    { lat: 0, lng: -181 },
    { lat: '0', lng: 0 },
    { lat: 0, lng: '0' },
    { lat: 0, lng: 0, extra: 1 },
  ].map((near) => ({ near })),
  { admins: 1 },
  { role: 'ADMIN' },
  { extra: true },
])('rejects invalid input %# before writing records', async (patch) => {
  await request(app)
    .post(path)
    .send({ ...input, ...patch })
    .expect(400, {
      error: { code: 'VALIDATION_ERROR', message: 'Invalid request data.' },
    });
  expect(inserts).not.toHaveBeenCalled();
});

it.each(['null', '[]', 'true', '"invalid"'])(
  'rejects non-object JSON %s',
  async (body) => {
    await request(app)
      .post(path)
      .type('json')
      .send(body)
      .expect(400, {
        error: { code: 'VALIDATION_ERROR', message: 'Invalid request data.' },
      });
    expect(inserts).not.toHaveBeenCalled();
  },
);

it('documents the exact public evaluation contract only on enabled instances', async () => {
  const res = await request(app).get('/openapi.json').expect(200);
  const spec = await SwaggerParser.validate(res.body as OpenAPIV3.Document);
  expect(spec.paths?.[path]?.post).toBeDefined();
  expect(spec.paths?.[path]?.post).not.toHaveProperty('security');
  expect(res.text.includes(jwt.secret.toString('hex'))).toBe(false);
  expect(res.body).toMatchObject({
    components: {
      schemas: {
        EvaluationRequest: {
          required: [
            'riders',
            'restaurants',
            'customers',
            'near',
            'rider_capacity',
          ],
          additionalProperties: false,
          properties: { rider_capacity: { minimum: 1, maximum: 100 } },
        },
        EvaluationResponse: {
          required: ['riders', 'restaurants', 'customers'],
          additionalProperties: false,
        },
        EvaluationActor: {
          required: ['id', 'token'],
          additionalProperties: false,
        },
        RiderActor: {
          required: ['id', 'token', 'capacity'],
          additionalProperties: false,
        },
      },
    },
  });
  const off = await request(disabled).get('/openapi.json').expect(200);
  expect(off.text).not.toContain(path);
});
