import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  Prisma,
  type PrismaClient,
  Role,
} from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import type { AuthIdentity } from '../auth/auth.service.js';
import { calculateTotal } from './order.money.js';
import type { OrderInput } from './order.schemas.js';
import { orderFields } from './order.serializer.js';

const duplicateKey = z.object({
  driverAdapterError: z.object({
    cause: z.object({
      constraint: z.union([
        z.object({
          index: z.literal('idempotency_records_customer_id_key_key'),
        }),
        z.object({
          fields: z.tuple([z.literal('customer_id'), z.literal('key')]),
        }),
      ]),
    }),
  }),
});

async function checkRestaurant(tx: Prisma.TransactionClient, id: string) {
  // Keep the profile and its owner active through commit without blocking other placements.
  const [restaurant] = await tx.$queryRaw<{ available: boolean }[]>`
    SELECT r.is_active AND u.is_active AND u.role = 'RESTAURANT' AS available
    FROM restaurants r JOIN users u ON u.id = r.user_id
    WHERE r.id = ${id}::uuid
    FOR SHARE OF r, u
  `;
  if (!restaurant) throw new ApiError('RESTAURANT_NOT_FOUND');
  if (!restaurant.available) throw new ApiError('RESTAURANT_UNAVAILABLE');
}

export async function createOrder(
  prisma: PrismaClient,
  customerId: string,
  key: string,
  input: OrderInput,
) {
  const total = calculateTotal(input.items);
  const requestHash = createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex');
  const orderId = randomUUID();
  // No position column exists. Assign ascending UUIDs in submission order
  // so both reads can use the same deterministic ordering without a migration.
  const ids = input.items.map(() => randomUUID()).sort();
  const items = input.items.map((item, index) => ({
    id: ids[index],
    orderId,
    name: item.name,
    quantity: item.quantity,
    unitPrice: new Prisma.Decimal(item.unit_price),
  }));
  return prisma.$transaction(async (tx) => {
    await checkRestaurant(tx, input.restaurant_id);
    await tx.order.create({
      data: {
        id: orderId,
        customerId,
        restaurantId: input.restaurant_id,
        status: 'PLACED',
        paymentStatus: 'PENDING',
        total,
        deliveryLatitude: input.delivery_location.lat,
        deliveryLongitude: input.delivery_location.lng,
        deliveryAddress: input.delivery_address,
      },
      select: { id: true },
    });
    await tx.orderItem.createMany({ data: items });
    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: null,
        toStatus: 'PLACED',
        changedByUserId: customerId,
      },
      select: { id: true },
    });
    try {
      await tx.idempotencyRecord.create({
        data: { orderId, customerId, key, requestHash },
        select: { id: true },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        duplicateKey.safeParse(error.meta).success
      ) {
        throw new ApiError('IDEMPOTENCY_CONFLICT');
      }
      throw error;
    }
    return tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: orderFields,
    });
  });
}

export function orderReadScope(user: AuthIdentity): Prisma.OrderWhereInput {
  switch (user.role) {
    case Role.CUSTOMER:
      return { customerId: user.id };
    case Role.RESTAURANT:
      if (user.restaurantId && user.restaurantIsActive)
        return {
          restaurantId: user.restaurantId,
          restaurant: { isActive: true, userId: user.id },
        };
      break;
    case Role.RIDER:
      if (user.riderId && user.riderIsActive)
        return {
          assignment: {
            riderId: user.riderId,
            rider: { isActive: true, userId: user.id },
          },
        };
      break;
    case Role.ADMIN:
      return {};
  }
  throw new ApiError('ORDER_NOT_FOUND');
}

export async function getOrder(
  prisma: PrismaClient,
  user: AuthIdentity,
  id: string,
) {
  const order = await prisma.order.findFirst({
    where: { id, ...orderReadScope(user) },
    select: orderFields,
  });
  if (!order) throw new ApiError('ORDER_NOT_FOUND');
  return order;
}
