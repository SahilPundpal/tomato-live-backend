import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import type { DispatchConfig } from './config.js';
import type { DispatchJob } from './processor.js';

type Claim = {
  id: string;
  orderId: string;
  attempts: number;
  leaseExpiresAt: Date;
};

function owns(claim: Claim) {
  return Prisma.sql`id = ${claim.id}::uuid AND status = 'PROCESSING'
    AND attempts = ${claim.attempts} AND lease_expires_at = ${claim.leaseExpiresAt}
    AND lease_expires_at > clock_timestamp()`;
}

// Isolated runtimes (including smoke tests) may limit all background work to owned orders.
export function orderScope(orderIds?: string[], column = Prisma.sql`order_id`) {
  if (!orderIds) return Prisma.empty;
  if (!orderIds.length) return Prisma.sql`AND FALSE`;
  return Prisma.sql`AND ${column} IN (${Prisma.join(orderIds.map((id) => Prisma.sql`${id}::uuid`))})`;
}

export function createOutbox(
  prisma: PrismaClient,
  config: DispatchConfig,
  orderIds?: string[],
) {
  const scope = orderScope(orderIds);
  return {
    // One implicit PostgreSQL transaction. The incremented attempt fences previous owners.
    claim: () => prisma.$queryRaw<Claim[]>`
      WITH due AS (
        SELECT id FROM dispatch_outbox
        WHERE event_type = 'ORDER_READY' ${scope} AND (
          (status = 'PENDING' AND available_at <= statement_timestamp()) OR
          (status = 'PROCESSING' AND lease_expires_at <= statement_timestamp())
        )
        ORDER BY COALESCE(lease_expires_at, available_at), id
        LIMIT ${config.batch} FOR UPDATE SKIP LOCKED
      )
      UPDATE dispatch_outbox AS o
      SET status = 'PROCESSING', attempts = attempts + 1,
          lease_expires_at = clock_timestamp() + ${config.leaseMs} * interval '1 millisecond',
          updated_at = clock_timestamp()
      FROM due WHERE o.id = due.id
      RETURNING o.id, o.order_id AS "orderId", o.attempts, o.lease_expires_at AS "leaseExpiresAt"`,
    async ack(claim: Claim) {
      return (
        (await prisma.$executeRaw`
          UPDATE dispatch_outbox SET status = 'PROCESSED', processed_at = clock_timestamp(),
            lease_expires_at = NULL, last_error = NULL, updated_at = clock_timestamp()
          WHERE ${owns(claim)}`) === 1
      );
    },
    async retry(claim: Claim) {
      const seconds = Math.min(300, 2 ** Math.min(claim.attempts - 1, 9));
      return (
        (await prisma.$executeRaw`
          UPDATE dispatch_outbox SET status = 'PENDING', lease_expires_at = NULL,
            available_at = clock_timestamp() + ${seconds} * interval '1 second',
            last_error = 'Queue publication failed', updated_at = clock_timestamp()
          WHERE ${owns(claim)}`) === 1
      );
    },
  };
}

export async function relayBatch(
  outbox: ReturnType<typeof createOutbox>,
  publish: (data: DispatchJob) => Promise<void>,
) {
  const claims = await outbox.claim();
  const results = await Promise.allSettled(
    claims.map(async (claim) => {
      try {
        await publish({ eventId: claim.id, orderId: claim.orderId });
      } catch {
        if (await outbox.retry(claim))
          console.error('Dispatch publication unavailable, retry scheduled');
        else console.warn('Dispatch lease expired before retry');
        return;
      }
      // An ambiguous acknowledgement leaves the lease for reclamation.
      if (!(await outbox.ack(claim)))
        console.warn('Dispatch lease expired before acknowledgement');
    }),
  );
  if (results.some((result) => result.status === 'rejected'))
    throw new Error('Dispatch lease update failed');
}

export function startRelay(poll: () => Promise<void>, intervalMs: number) {
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  async function run() {
    try {
      await poll();
    } catch {
      console.error('Dispatch relay poll failed');
    }
    if (!stopping)
      timer = setTimeout(() => {
        active = run();
      }, intervalMs);
  }
  let active = run();
  return () => {
    stopping = true;
    clearTimeout(timer);
    return active;
  };
}
