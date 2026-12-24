import type {
  OrderStatus,
  PaymentStatus,
  Role,
} from '../../generated/prisma/enums.js';
import { ApiError } from '../../utils/apiError.js';

const transitions: Record<OrderStatus, readonly OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
const actions: Record<Role, readonly OrderStatus[]> = {
  CUSTOMER: ['CANCELLED'],
  RESTAURANT: ['ACCEPTED', 'READY', 'CANCELLED'],
  RIDER: ['PICKED_UP', 'DELIVERED'],
  ADMIN: ['CANCELLED'],
};
export function isLegalTransition(from: OrderStatus, to: OrderStatus) {
  return transitions[from].includes(to);
}
export function canRequest(role: Role, to: OrderStatus) {
  return actions[role].includes(to);
}

export function assertTransition(
  from: OrderStatus,
  to: OrderStatus,
  role: Role,
  payment: PaymentStatus,
  activeAssignment: boolean,
) {
  if (
    !isLegalTransition(from, to) ||
    (role === 'CUSTOMER' && from !== 'PLACED')
  )
    throw new ApiError('INVALID_ORDER_TRANSITION');
  if (!canRequest(role, to)) throw new ApiError('FORBIDDEN');
  if (role === 'RIDER' && !activeAssignment)
    throw new ApiError('ORDER_NOT_FOUND');
  if (to === 'ACCEPTED' && payment !== 'PAID')
    throw new ApiError('PAYMENT_REQUIRED');
}
