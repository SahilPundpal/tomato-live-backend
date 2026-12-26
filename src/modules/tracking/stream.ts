import type { RequestHandler, Response } from 'express';
import type { Redis } from 'ioredis';
import { ApiError } from '../../utils/apiError.js';
import { orderIdSchema } from '../orders/order.schemas.js';
import type { FactReader, Facts } from './facts.js';

type Audience = { snapshot: Facts; clients: Set<Response> };
function terminal(f: Facts) {
  return f.status === 'DELIVERED' || f.status === 'CANCELLED';
}
function send(res: Response, event: string, f: Facts) {
  if (res.destroyed || res.writableEnded) return;
  const timestamp = new Date().toISOString();
  if (
    !res.write(
      'event: ' +
        event +
        '\ndata: ' +
        JSON.stringify({ ...f, timestamp }) +
        '\n\n',
    )
  )
    res.destroy();
  else if (terminal(f)) res.end();
}

// Each process subscribes once. Invalidations contain IDs only. Every payload
// is rebuilt from committed records and the current rider heartbeat.
export function trackingHub(
  read: FactReader,
  redis?: Redis,
  namespace = 'tomato',
) {
  const channel = namespace + ':tracking';
  const groups = new Map<string, Audience>();
  let subscriber: Redis | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  let repair: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  const dirty = new Set<string>();
  async function refresh() {
    const ids = [...dirty];
    dirty.clear();
    for (let offset = 0; offset < ids.length; offset += 100) {
      const batch = ids.slice(offset, offset + 100);
      const prior = new Map(batch.map((id) => [id, groups.get(id)]));
      for (const current of await read({ id: { in: batch } }, batch.length)) {
        const audience = groups.get(current.id);
        if (!audience || audience !== prior.get(current.id)) continue;
        const old = audience.snapshot;
        if (JSON.stringify(old) === JSON.stringify(current)) continue;
        const event =
          old.status !== current.status
            ? 'status'
            : old.assigned !== current.assigned
              ? 'assignment'
              : JSON.stringify(old.location) !==
                  JSON.stringify(current.location)
                ? 'location'
                : 'eta';
        audience.snapshot = current;
        for (const client of audience.clients) send(client, event, current);
      }
    }
  }
  function schedule() {
    if (closed || !dirty.size || running || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      running = refresh()
        .catch(() => console.warn('Tracking refresh unavailable'))
        .finally(() => {
          running = undefined;
          schedule();
        });
    }, 25);
  }
  function invalidate(key?: string) {
    for (const [id, group] of groups)
      if (!key || id === key || key === group.snapshot.rider_id) dirty.add(id);
    schedule();
  }
  function listen() {
    if (heartbeat) return;
    heartbeat = setInterval(() => {
      for (const group of groups.values())
        for (const res of group.clients)
          if (!res.write(': heartbeat\n\n')) res.destroy();
    }, 15000);
    repair = setInterval(() => invalidate(), redis ? 5000 : 1000);
    if (redis) {
      const sub = redis.duplicate({
        lazyConnect: true,
        enableOfflineQueue: true,
        commandTimeout: undefined,
        maxRetriesPerRequest: null,
        autoResubscribe: false,
      });
      subscriber = sub;
      sub.on('error', () => console.warn('Tracking subscriber unavailable'));
      sub.on('ready', () => {
        void sub
          .subscribe(channel)
          .then(() => invalidate())
          .catch(() => console.warn('Tracking subscribe failed'));
      });
      sub.on('message', (_, key: string) => invalidate(key));
      void sub
        .connect()
        .catch(() => console.warn('Tracking subscriber reconnecting'));
    }
  }
  function idle() {
    clearInterval(heartbeat);
    clearInterval(repair);
    clearTimeout(timer);
    timer = heartbeat = repair = undefined;
    dirty.clear();
    subscriber?.disconnect();
    subscriber = undefined;
  }
  const subscribe: RequestHandler = async (req, res) => {
    const id = orderIdSchema.safeParse(req.params.id);
    if (!req.user) throw new ApiError('UNAUTHORIZED');
    if (!id.success) throw new ApiError('VALIDATION_ERROR');
    const [snapshot] = await read({ id: id.data, customerId: req.user.id });
    if (!snapshot) throw new ApiError('ORDER_NOT_FOUND');
    if (res.destroyed || closed) {
      res.end();
      return;
    }
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    if (!terminal(snapshot)) {
      const group = groups.get(snapshot.id) ?? {
        snapshot,
        clients: new Set<Response>(),
      };
      groups.set(snapshot.id, group);
      group.clients.add(res);
      res.on('close', () => {
        group.clients.delete(res);
        if (!group.clients.size && groups.get(snapshot.id) === group)
          groups.delete(snapshot.id);
        if (!groups.size) idle();
      });
      listen();
      invalidate(snapshot.id);
    }
    send(res, 'snapshot', snapshot);
  };
  return {
    subscribe,
    notify(this: void, key: string) {
      invalidate(key);
      if (redis?.status === 'ready')
        void redis
          .publish(channel, key)
          .catch(() => console.warn('Tracking publish failed'));
    },
    size: () => groups.size,
    async close() {
      closed = true;
      for (const group of groups.values())
        for (const res of group.clients) res.end();
      groups.clear();
      idle();
      await running;
    },
  };
}
export type Tracking = ReturnType<typeof trackingHub>;
