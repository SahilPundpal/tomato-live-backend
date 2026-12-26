import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { createApp } from '../dist/app.js';
import { createDatabase } from '../dist/config/database.js';
import { createRedis } from '../dist/config/redis.js';
import { parseEnv } from '../dist/config/env.js';
import { createLocationStore } from '../dist/modules/riders/rider.location.js';
import { parseDispatchEnv } from '../dist/modules/dispatch/config.js';
import { startDispatch } from '../dist/modules/dispatch/runtime.js';
import { createDispatchQueue } from '../dist/modules/dispatch/queue.js';
import { verifyToken } from '../dist/utils/jwt.js';

const number = (fallback, max) =>
  z.coerce.number().int().min(1).max(max).default(fallback);
function options() {
  const names = [
    'riders',
    'orders',
    'restaurants',
    'customers',
    'duration',
    'drain',
    'concurrency',
    'ping',
    'poll',
    'lat',
    'lng',
    'base-url',
  ];
  const { values: v } = parseArgs({
    options: {
      ...Object.fromEntries(names.map((k) => [k, { type: 'string' }])),
      load: { type: 'boolean' },
      'allow-remote': { type: 'boolean' },
    },
  });
  const config = z
    .object({
      riders: number(100, 1000),
      orders: number(v.load ? 300 : 200, 5000),
      restaurants: number(5, 100),
      customers: number(200, 1000),
      duration: number(120, 3600),
      drain: number(90, 600),
      concurrency: number(16, 64),
      ping: number(5, 55),
      poll: number(7, 25),
      lat: z.coerce.number().min(-84).max(84).default(21.2514),
      lng: z.coerce.number().min(-179).max(179).default(81.6296),
    })
    .parse(v);
  if (v['base-url']) {
    const url = new URL(v['base-url']);
    if (
      !v['allow-remote'] ||
      url.username ||
      url.password ||
      url.href !== url.origin + '/' ||
      !process.env.PAYMENT_WEBHOOK_SECRET ||
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['127.0.0.1', 'localhost'].includes(url.hostname))
      )
    )
      throw Error('Invalid target');
    config.base = url.origin;
  }
  return config;
}
function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => [
      'p' + p,
      Math.round(sorted[Math.ceil((sorted.length * p) / 100) - 1]),
    ]),
  );
}

async function isolated() {
  const env = parseEnv({ ...process.env, NODE_ENV: 'test' });
  const database = createDatabase(env.DATABASE_URL),
    p = database.prisma;
  const redis = createRedis(env.REDIS_URL),
    prefix = 'sim-' + randomUUID();
  const locations = createLocationStore(redis.client, prefix);
  const jwt = { secret: randomBytes(32), expiresInSeconds: 7200 };
  const webhook = {
    secret: randomBytes(32).toString('hex'),
    toleranceSeconds: 300,
  };
  const config = parseDispatchEnv({ ...process.env, DISPATCH_PREFIX: prefix });
  let server, stop, q, actors;
  async function close() {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      await stop?.();
      if (q) await q.obliterate({ force: true });
      if (redis.client.status === 'ready')
        await redis.client.del(...Object.values(locations.keys));
      if (actors) {
        const ids = await Promise.all(
          [...actors.customers, ...actors.restaurants, ...actors.riders].map(
            async (a) => (await verifyToken(a.token, jwt)).sub,
          ),
        );
        const users = { in: ids },
          where = { customerId: { in: actors.customers.map((c) => c.id) } };
        const related = { order: where };
        await p.$transaction([
          p.paymentEvent.deleteMany({ where: related }),
          p.assignment.deleteMany({ where: related }),
          p.riderOffer.deleteMany({ where: related }),
          p.dispatchOutbox.deleteMany({ where: related }),
          p.orderStatusHistory.deleteMany({ where: related }),
          p.idempotencyRecord.deleteMany({ where }),
          p.orderItem.deleteMany({ where: related }),
          p.order.deleteMany({ where }),
          p.restaurant.deleteMany({ where: { userId: users } }),
          p.rider.deleteMany({ where: { userId: users } }),
          p.user.deleteMany({ where: { id: users } }),
        ]);
      }
    } finally {
      await Promise.all([q?.close(), database.close(), redis.close()]);
    }
  }
  try {
    await redis.connect();
    if (await p.order.count())
      throw Error('Test database must have no other orders');
    const app = createApp({
      auth: { prisma: p, jwt },
      locations,
      client: redis.client,
      batching: config.batching,
      namespace: prefix,
      webhook,
      postgres: database.check,
      redis: redis.check,
      enableEvalEndpoints: true,
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    q = createDispatchQueue(env.REDIS_URL, config);
    await q.waitUntilReady();
    stop = startDispatch(p, locations, env.REDIS_URL, config);
    let peak = 0,
      violations = 0;
    return {
      base: 'http://127.0.0.1:' + server.address().port,
      secret: webhook.secret,
      close,
      setActors(a) {
        actors = a;
      },
      async sample() {
        const counts = await q.getJobCounts('waiting', 'active');
        peak = Math.max(peak, counts.waiting + counts.active);
        const [row] =
          await p.$queryRaw`SELECT count(*)::int AS bad FROM riders WHERE active_order_count+reserved_offer_count>capacity OR reserved_offer_count<0 OR active_order_count<0`;
        violations += row.bad;
      },
      async audit() {
        const orders = await p.order.findMany({
          where: { customerId: { in: actors.customers.map((a) => a.id) } },
          select: {
            id: true,
            readyAt: true,
            status: true,
            offers: { orderBy: { offeredAt: 'asc' } },
            assignment: true,
          },
        });
        const riders = await p.rider.findMany({
          where: { id: { in: actors.riders.map((a) => a.id) } },
        });
        const assignments = await p.assignment.findMany({
          where: { orderId: { in: orders.map((o) => o.id) } },
        });
        const accepted = orders.filter((o) => o.assignment);
        const first = orders.filter((o) => o.readyAt && o.offers.length);
        const queue = await q.getJobCounts(
          'waiting',
          'active',
          'delayed',
          'failed',
        );
        return {
          persisted: orders.length,
          assignments: assignments.length,
          duplicateAssignments:
            assignments.length -
            new Set(assignments.map((a) => a.orderId)).size,
          capacityViolations: violations,
          activeLeaks: riders.reduce((n, r) => n + r.activeOrderCount, 0),
          reservationLeaks: riders.reduce(
            (n, r) => n + r.reservedOfferCount,
            0,
          ),
          stuckOrders: orders.filter(
            (o) => o.status !== 'DELIVERED' || !o.assignment?.completedAt,
          ).length,
          offersCreated: orders.reduce((n, o) => n + o.offers.length, 0),
          pendingOffers: orders
            .flatMap((o) => o.offers)
            .filter((o) => o.status === 'PENDING').length,
          firstOfferMs: stats(
            first.map((o) => o.offers[0].offeredAt - o.readyAt),
          ),
          offerToAcceptanceMs: stats(
            accepted.map(
              (o) =>
                o.assignment.assignedAt -
                o.offers.find((f) => f.id === o.assignment.offerId).offeredAt,
            ),
          ),
          peakWaitingAndActive: peak,
          queue,
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function simulate() {
  const c = options();
  const local = c.base ? null : await isolated();
  const base = c.base ?? local.base,
    secret = local?.secret ?? process.env.PAYMENT_WEBHOOK_SECRET;
  const summary = {
    created: 0,
    paid: 0,
    ready: 0,
    accepted: 0,
    delivered: 0,
    failedRequests: 0,
  };
  const api = [],
    pingTimes = [],
    acceptTimes = [],
    observed = [],
    ready = new Map(),
    seen = new Set(),
    owned = new Set();
  const failures = {};
  let active = 0,
    lastSubmission = 0;
  const pending = [],
    urgent = [];
  async function call(path, token, body, headers = {}) {
    const lane =
      path.endsWith('/accept') || path === '/api/orders' ? urgent : pending;
    if (active >= c.concurrency)
      await new Promise((resolve) => lane.push(resolve));
    else active++;
    if (path === '/api/orders') lastSubmission = performance.now();
    const start = performance.now();
    let status = 'network';
    try {
      const res = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers: {
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
      status = res.status;
      const data = await res.json();
      if (!res.ok) throw Error();
      return data;
    } catch {
      summary.failedRequests++;
      const kind = path.split('/').at(-1) + '-' + status;
      failures[kind] = (failures[kind] ?? 0) + 1;
      throw Error('HTTP simulation request failed');
    } finally {
      const ms = performance.now() - start;
      api.push(ms);
      if (path.endsWith('/location')) pingTimes.push(ms);
      if (path.endsWith('/accept')) acceptTimes.push(ms);
      const release = urgent.shift() ?? pending.shift();
      if (release) release();
      else active--;
    }
  }
  const origin = { lat: c.lat, lng: c.lng };
  const position = (i, t = 0) => ({
    lat: c.lat + 0.006 * Math.sin(i * 2.4 + t / 90),
    lng: c.lng + 0.006 * Math.cos(i * 1.3 + t / 90),
  });
  const transition = (id, actor, status) =>
    call('/api/orders/' + id + '/status', actor.token, { status });
  let running = true;
  const tasks = [];
  try {
    const a = await call('/api/eval/actors', null, {
      riders: c.riders,
      restaurants: c.restaurants,
      customers: c.customers,
      rider_capacity: 2,
      near: origin,
    });
    local?.setActors(a);
    const ping = (r, i, t) =>
      call('/api/riders/' + r.id + '/location', r.token, position(i, t));
    await Promise.allSettled(a.riders.map((r, i) => ping(r, i, 0)));
    const start = performance.now();
    async function submit(i) {
      const shop = a.restaurants[i % c.restaurants],
        customer = a.customers[i % c.customers];
      const order = await call(
        '/api/orders',
        customer.token,
        {
          restaurant_id: shop.id,
          delivery_location: position(i + 1000),
          delivery_address: 'Simulation stop ' + i,
          items: [{ name: 'Thali', quantity: 1, unit_price: 250 }],
        },
        { 'Idempotency-Key': randomUUID() },
      );
      const id = order.id;
      owned.add(id);
      summary.created++;
      const raw = JSON.stringify({
        id: randomUUID(),
        type: 'payment.succeeded',
        data: { order_id: id, amount: order.total },
      });
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac('sha256', secret)
        .update(t + '.' + raw)
        .digest('hex');
      await call('/api/payments/webhook', null, raw, {
        'X-Signature': 't=' + t + ',v1=' + sig,
      });
      summary.paid++;
      await transition(id, shop, 'ACCEPTED');
      await transition(id, shop, 'READY');
      summary.ready++;
      ready.set(id, performance.now());
    }
    const deliveries = new Set();
    async function deliver(id, rider) {
      await wait(300);
      await transition(id, rider, 'PICKED_UP');
      await wait(700);
      await transition(id, rider, 'DELIVERED');
      summary.delivered++;
    }
    async function poll(r) {
      const path = '/api/riders/' + r.id + '/offers';
      const { offers } = await call(path, r.token);
      await Promise.allSettled(
        offers
          .filter((o) => owned.has(o.order_id))
          .map(async (o) => {
            const id = o.order_id;
            if (!seen.has(o.offer_id)) {
              seen.add(o.offer_id);
              if (ready.has(id))
                observed.push(performance.now() - ready.get(id));
            }
            await call(path + '/' + o.offer_id + '/accept', r.token, {});
            summary.accepted++;
            // Polling stays independent of trips already in progress.
            // call() records every failure and shares the request limit.
            const trip = deliver(id, r).catch(() => {});
            deliveries.add(trip);
            void trip.finally(() => deliveries.delete(trip));
          }),
      );
    }
    const signal = new AbortController();
    async function repeat(seconds, offset, fn) {
      let next = start + offset;
      while (running) {
        await wait(Math.max(0, next - performance.now()), undefined, {
          signal: signal.signal,
        }).catch(() => {});
        if (!running) return;
        await fn().catch(() => {});
        next = Math.max(next + seconds * 1000, performance.now() + 50);
      }
    }
    a.riders.forEach((r, i) => {
      tasks.push(
        repeat(c.ping, ((i + 1) * c.ping * 1000) / c.riders, () =>
          ping(r, i, (performance.now() - start) / 1000),
        ),
      );
      tasks.push(
        repeat(c.poll, 100 + (i * c.poll * 1000) / c.riders, () => poll(r)),
      );
    });
    let sampleError = false;
    if (local)
      tasks.push(
        repeat(1, 0, () =>
          local.sample().catch(() => {
            sampleError = true;
          }),
        ),
      );
    const submissions = [];
    for (let i = 0; i < c.orders; i++) {
      await wait(
        Math.max(
          0,
          start + (i * c.duration * 1000) / c.orders - performance.now(),
        ),
      );
      submissions.push(submit(i).catch(() => {}));
    }
    await Promise.all(submissions);
    const submittedMs = Math.round(performance.now() - start);
    const until = performance.now() + c.drain * 1000;
    while (summary.delivered < summary.ready && performance.now() < until)
      await wait(200);
    running = false;
    signal.abort();
    await Promise.all(tasks);
    await Promise.all(deliveries);
    const seconds = (performance.now() - start) / 1000;
    const audit = await local?.audit();
    console.log(
      JSON.stringify(
        {
          target: local ? 'isolated' : 'external',
          riders: c.riders,
          orders: c.orders,
          windowSeconds: c.duration,
          lastCreateSentMs: Math.round(lastSubmission - start),
          allReadyMs: submittedMs,
          ...summary,
          failures,
          requests: api.length,
          errorRate: summary.failedRequests / api.length,
          seconds,
          ordersPerSecond: summary.delivered / seconds,
          requestsPerSecond: api.length / seconds,
          apiMs: stats(api),
          pingMs: stats(pingTimes),
          acceptRequestMs: stats(acceptTimes),
          readyToObservedMs: stats(observed),
          offersObserved: seen.size,
          audit: audit ?? 'external database not inspected',
        },
        null,
        2,
      ),
    );
    if (
      sampleError ||
      summary.failedRequests ||
      summary.delivered !== c.orders ||
      summary.accepted !== c.orders ||
      (audit &&
        (audit.persisted !== c.orders ||
          audit.assignments !== c.orders ||
          audit.capacityViolations ||
          audit.duplicateAssignments ||
          audit.activeLeaks ||
          audit.reservationLeaks ||
          audit.pendingOffers ||
          audit.stuckOrders ||
          audit.queue.failed))
    )
      process.exitCode = 1;
  } finally {
    running = false;
    await Promise.allSettled(tasks);
    await local?.close();
  }
}
simulate().catch(() => {
  console.error(
    'Simulation failed. Check arguments, isolated services, target and authentication settings.',
  );
  process.exitCode = 1;
});
