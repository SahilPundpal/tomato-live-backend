import { createHash } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import type { OrderInput } from './order.schemas.js';

// Keep the validated Prompt 6 JSON layout, including numeric prices. An explicit
// projection makes it independent of caller property order and future metadata.
function digest(input: OrderInput, restaurantId: string) {
  const canonical = {
    restaurant_id: restaurantId,
    items: input.items.map(({ name, quantity, unit_price }) => ({
      name,
      quantity,
      unit_price: new Prisma.Decimal(unit_price).toNumber(),
    })),
    delivery_location: {
      lat: input.delivery_location.lat,
      lng: input.delivery_location.lng,
    },
    delivery_address: input.delivery_address,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function orderFingerprint(input: OrderInput) {
  return digest(input, input.restaurant_id.toLowerCase());
}

export function matchesFingerprint(
  stored: string,
  input: OrderInput,
  canonical: string,
) {
  if (stored === canonical) return true;
  // Older records preserved UUID case. Recognize the original spelling and
  // all-uppercase IDs without changing stored hashes or ignoring any fields.
  const id = input.restaurant_id;
  return (
    (id !== id.toLowerCase() && stored === digest(input, id)) ||
    stored === digest(input, id.toUpperCase())
  );
}
