import type { Prisma } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';

export async function lockOrder(tx: Prisma.TransactionClient, id: string) {
  const [row] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM orders WHERE id=${id}::uuid FOR UPDATE`;
  if (!row) throw new ApiError('ORDER_NOT_FOUND');
}

// Transaction-start time may predate a competing transition we waited for.
export async function orderWriteTime(tx: Prisma.TransactionClient, id: string) {
  const [clock] = await tx.$queryRaw<{ at: Date }[]>`
     SELECT GREATEST(clock_timestamp(),created_at,updated_at + interval '1 millisecond',
       paid_at,accepted_at,ready_at,picked_up_at)::timestamptz(3) AS at
     FROM orders WHERE id=${id}::uuid
   `;
  if (!clock) throw new Error('Missing locked order');
  return clock.at;
}
