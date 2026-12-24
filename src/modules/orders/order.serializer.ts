import type { Prisma, Role } from '../../generated/prisma/client.js';

export const orderFields = {
  id: true,
  restaurantId: true,
  status: true,
  paymentStatus: true,
  total: true,
  deliveryLatitude: true,
  deliveryLongitude: true,
  deliveryAddress: true,
  createdAt: true,
  updatedAt: true,
  items: {
    orderBy: { id: 'asc' },
    select: { name: true, quantity: true, unitPrice: true },
  },
} satisfies Prisma.OrderSelect;

type StoredOrder = Prisma.OrderGetPayload<{ select: typeof orderFields }>;

export function serializeOrder(
  order: StoredOrder,
  viewer: Role,
  created = false,
) {
  return {
    id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    total: order.total.toNumber(),
    restaurant_id: order.restaurantId,
    items: order.items.map((item) => ({
      name: item.name,
      quantity: item.quantity,
      unit_price: item.unitPrice.toNumber(),
    })),
    delivery_location: {
      lat: order.deliveryLatitude.toNumber(),
      lng: order.deliveryLongitude.toNumber(),
    },
    ...(viewer === 'RESTAURANT'
      ? {}
      : { delivery_address: order.deliveryAddress }),
    created_at: order.createdAt.toISOString(),
    ...(created ? {} : { updated_at: order.updatedAt.toISOString() }),
  };
}
