import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import type { AuthIdentity } from '../auth/auth.service.js';
import type { StatusInput } from './order.schemas.js';
import { orderFields } from './order.serializer.js';
import { orderReadScope } from './order.service.js';
import { assertTransition, canRequest } from './order.transitions.js';

type Tx = Prisma.TransactionClient;

async function lockAssignment(tx: Tx, orderId: string, user: AuthIdentity) {
  if (!user.riderId || !user.riderIsActive)
    throw new ApiError('ORDER_NOT_FOUND');
  const [assignment] = await tx.$queryRaw<
    { id: string; completedAt: Date | null }[]
  >`
   SELECT a.id, a.completed_at AS "completedAt"
   FROM assignments a JOIN rider_offers f
     ON (f.id,f.order_id,f.rider_id) = (a.offer_id,a.order_id,a.rider_id)
   WHERE a.order_id=${orderId}::uuid AND a.rider_id=${user.riderId}::uuid
     AND f.status='ACCEPTED'
   FOR UPDATE OF a FOR SHARE OF f
 `;
  if (!assignment) throw new ApiError('ORDER_NOT_FOUND');
  const [rider] = await tx.$queryRaw<{ id: string; active: number }[]>`
   SELECT id, active_order_count AS active FROM riders
   WHERE id=${user.riderId}::uuid AND user_id=${user.id}::uuid AND is_active
   FOR UPDATE
 `;
  if (!rider) throw new ApiError('ORDER_NOT_FOUND');
  return { assignment, rider };
}

async function completeDelivery(
  tx: Tx,
  orderId: string,
  at: Date,
  locked: Awaited<ReturnType<typeof lockAssignment>>,
) {
  const { assignment, rider } = locked;
  // Read after taking the rider lock so two deliveries see each other's commits.
  const open = await tx.assignment.count({
    where: { riderId: rider.id, completedAt: null },
  });
  if (open !== rider.active || open === 0)
    throw new ApiError('RIDER_WORKLOAD_CONFLICT');
  const completed = await tx.assignment.updateMany({
    where: { id: assignment.id, orderId, riderId: rider.id, completedAt: null },
    data: { completedAt: at },
  });
  if (completed.count !== 1) throw new ApiError('INVALID_ORDER_TRANSITION');
  const released = await tx.rider.updateMany({
    where: {
      id: rider.id,
      isActive: true,
      activeOrderCount: { equals: open, gt: 0 },
    },
    data: { activeOrderCount: { decrement: 1 } },
  });
  if (released.count !== 1) throw new ApiError('RIDER_WORKLOAD_CONFLICT');
}

function lifecycle(input: StatusInput, at: Date) {
  switch (input.status) {
    case 'ACCEPTED':
      return { acceptedAt: at };
    case 'READY':
      return { readyAt: at };
    case 'PICKED_UP':
      return { pickedUpAt: at };
    case 'DELIVERED':
      return { deliveredAt: at };
    case 'CANCELLED':
      return { cancelledAt: at, cancellationReason: input.reason ?? null };
    case 'PLACED':
      throw new ApiError('INVALID_ORDER_TRANSITION');
  }
}

export async function changeOrderStatus(
  prisma: PrismaClient,
  user: AuthIdentity,
  id: string,
  input: StatusInput,
) {
  const { status } = input;
  // PLACED is a known state but never a valid destination for an existing order.
  if (status !== 'PLACED' && !canRequest(user.role, status))
    throw new ApiError('FORBIDDEN');
  const scope = orderReadScope(user);
  return prisma.$transaction(async (tx) => {
    // Lock the order first. All subsequent reads use this transaction's client.
    const [row] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM orders WHERE id=${id}::uuid FOR UPDATE`;
    if (!row) throw new ApiError('ORDER_NOT_FOUND');
    const current = await tx.order.findFirst({
      where: { id, ...scope },
      select: { status: true, paymentStatus: true, restaurantId: true },
    });
    if (!current) throw new ApiError('ORDER_NOT_FOUND');
    const [account] = await tx.$queryRaw<{ id: string }[]>`
     SELECT id FROM users WHERE id=${user.id}::uuid AND is_active AND role::text=${user.role} FOR SHARE
   `;
    if (!account) throw new ApiError('UNAUTHORIZED');
    if (user.role === 'RESTAURANT') {
      const [profile] = await tx.$queryRaw<{ id: string }[]>`
       SELECT id FROM restaurants WHERE id=${current.restaurantId}::uuid AND user_id=${user.id}::uuid AND is_active FOR SHARE
     `;
      if (!profile) throw new ApiError('ORDER_NOT_FOUND');
    }
    const locked =
      user.role === 'RIDER' ? await lockAssignment(tx, id, user) : null;
    assertTransition(
      current.status,
      status,
      user.role,
      current.paymentStatus,
      locked?.assignment.completedAt === null,
    );
    // Transaction-start time may predate a competing transition we waited for.
    const [clock] = await tx.$queryRaw<{ at: Date }[]>`
     SELECT GREATEST(clock_timestamp(),created_at,updated_at + interval '1 millisecond',
       paid_at,accepted_at,ready_at,picked_up_at)::timestamptz(3) AS at
     FROM orders WHERE id=${id}::uuid
   `;
    if (!clock) throw new Error('Missing locked order');
    const { at } = clock;
    const order = await tx.order.update({
      where: { id },
      data: { status, updatedAt: at, ...lifecycle(input, at) },
      select: orderFields,
    });
    await tx.orderStatusHistory.create({
      data: {
        orderId: id,
        fromStatus: current.status,
        toStatus: status,
        changedByUserId: user.id,
        createdAt: at,
      },
    });
    if (status === 'READY') {
      await tx.dispatchOutbox.create({
        data: {
          orderId: id,
          eventType: 'ORDER_READY',
          status: 'PENDING',
          attempts: 0,
          createdAt: at,
          availableAt: at,
        },
      });
    }
    if (status === 'DELIVERED') {
      if (!locked) throw new ApiError('ORDER_NOT_FOUND');
      await completeDelivery(tx, id, at, locked);
    }
    return order;
  });
}
