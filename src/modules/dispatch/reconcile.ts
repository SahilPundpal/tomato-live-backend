import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { lockOrder } from '../orders/order.lock.js';
import { eligibleOrder, expireOffer, latestReadyEvent } from './offers.js';
import { type createDispatchQueue, recoverDispatch } from './queue.js';
import { orderScope } from './relay.js';

type PageRow = { id: string; at: Date; cutoff: Date };
type Queue = ReturnType<typeof createDispatchQueue>;

type ReadyRow = PageRow & {
  eventId: string | null;
  state: string | null;
  eligible: boolean;
};
async function repair(prisma: PrismaClient, queue: Queue, row: ReadyRow) {
  const orderId = row.id;
  if (!row.eligible) return;
  if (row.eventId && row.state === 'PROCESSED') {
    await recoverDispatch(prisma, queue, row.eventId, true);
    return;
  }
  if (row.eventId && row.state !== 'FAILED') return;
  // Legacy READY rows without a usable event. Lock and check again across replicas.
  await prisma.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const stranded = await tx.order.findFirst({
      where: {
        ...eligibleOrder,
        id: orderId,
      },
      select: { outboxEvents: latestReadyEvent },
    });
    if (
      stranded &&
      (!stranded.outboxEvents.length ||
        stranded.outboxEvents[0]?.status === 'FAILED')
    )
      await tx.dispatchOutbox.create({
        data: { orderId, eventType: 'ORDER_READY' },
      });
  });
}

// Advance over the indexed page even when a job is healthy or a row fails.
// Restart at the oldest on wrap. Cursors are just an optimization, never authority.
export function createReconciler(
  prisma: PrismaClient,
  queue: Queue,
  batch: number,
  orderIds?: string[],
) {
  let ready: PageRow | undefined;
  let expired: PageRow | undefined;
  async function sweepExpired() {
    const cutoff = expired
      ? Prisma.sql`${expired.cutoff}::timestamptz`
      : Prisma.sql`statement_timestamp()`;
    const after = expired
      ? Prisma.sql`AND (expires_at,id)>(${expired.at},${expired.id}::uuid)`
      : Prisma.empty;
    const rows = await prisma.$queryRaw<PageRow[]>`
   SELECT id, expires_at AS at, ${cutoff} AS cutoff FROM rider_offers
   WHERE status='PENDING' AND expires_at<=${cutoff} ${after} ${orderScope(orderIds)}
   ORDER BY expires_at,id LIMIT ${batch}`;
    expired = rows.length === batch ? rows.at(-1) : undefined;
    return Promise.allSettled(rows.map((row) => expireOffer(prisma, row.id)));
  }
  async function sweepReady() {
    // Freeze the upper bound so a continuous stream of new orders cannot prevent wraparound.
    const cutoff = ready
      ? Prisma.sql`${ready.cutoff}::timestamptz`
      : Prisma.sql`statement_timestamp()`;
    const after = ready
      ? Prisma.sql`AND (ready_at,id)>(${ready.at},${ready.id}::uuid)`
      : Prisma.empty;
    const rows = await prisma.$queryRaw<ReadyRow[]>`
      WITH page AS MATERIALIZED (
        SELECT id,ready_at,payment_status FROM orders WHERE status='READY' AND ready_at<=${cutoff}
        ${after} ${orderScope(orderIds, Prisma.sql`id`)} ORDER BY ready_at,id LIMIT ${batch}
      )
      SELECT p.id, p.ready_at AS at, ${cutoff} AS cutoff, e.id AS "eventId",e.status::text AS state,
        (p.payment_status='PAID' AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.order_id=p.id)
         AND NOT EXISTS(SELECT 1 FROM rider_offers f WHERE f.order_id=p.id AND f.status='PENDING')) AS eligible
      FROM page p LEFT JOIN LATERAL (
        SELECT id,status FROM dispatch_outbox WHERE order_id=p.id AND event_type='ORDER_READY'
        ORDER BY created_at DESC,id DESC LIMIT 1) e ON true
      ORDER BY p.ready_at,p.id`;
    ready = rows.length === batch ? rows.at(-1) : undefined;
    return Promise.allSettled(rows.map((row) => repair(prisma, queue, row)));
  }
  return async (connected: boolean) => {
    const expiredResults = await sweepExpired();
    const readyResults = connected ? await sweepReady() : [];
    if (
      [...expiredResults, ...readyResults].some((r) => r.status === 'rejected')
    )
      throw new Error('Dispatch reconciliation failed');
  };
}
