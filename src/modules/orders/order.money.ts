import { Prisma } from '../../generated/prisma/client.js';
import { ApiError } from '../../utils/apiError.js';
import type { OrderInput } from './order.schemas.js';

export const maxTotal = '9999999999.99';

export function calculateTotal(items: OrderInput['items']) {
  let total = new Prisma.Decimal(0);
  for (const item of items) {
    total = total.plus(
      new Prisma.Decimal(item.unit_price).times(item.quantity),
    );
  }
  if (total.gt(maxTotal)) throw new ApiError('ORDER_TOTAL_OVERFLOW');
  return total;
}
