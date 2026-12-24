import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach } from 'vitest';
import { z } from 'zod';
import { issueToken } from '../../src/utils/jwt.js';
import { authFixtures } from './auth.fixtures.js';

export function statusFixtures() {
  const { app, account, prisma, jwt, webhook } = authFixtures();
  const customers: string[] = [];
  afterEach(async () => {
    const where = { customerId: { in: customers } };
    const related = { order: where };
    await prisma.$transaction([
      prisma.paymentEvent.deleteMany({ where: related }),
      prisma.dispatchOutbox.deleteMany({ where: related }),
      prisma.assignment.deleteMany({ where: related }),
      prisma.riderOffer.deleteMany({ where: related }),
      prisma.orderStatusHistory.deleteMany({ where: related }),
      prisma.idempotencyRecord.deleteMany({ where }),
      prisma.orderItem.deleteMany({ where: related }),
      prisma.order.deleteMany({ where }),
    ]);
    customers.length = 0;
  });
  async function actor(role: Parameters<typeof account>[0]) {
    const user = await account(role);
    if (role === 'CUSTOMER') customers.push(user.id);
    return { ...user, token: await issueToken(user, jwt) };
  }
  function change(id: string, token: string, status: string, server = app) {
    return request(server)
      .post('/api/orders/' + id + '/status')
      .set('Authorization', 'Bearer ' + token)
      .send({ status });
  }
  async function scenario(
    price = 150,
    items = [{ name: 'Thali', quantity: 3, unit_price: price }],
  ) {
    const customer = await actor('CUSTOMER');
    const restaurant = await actor('RESTAURANT');
    const rider = await actor('RIDER');
    if (!restaurant.restaurant || !rider.rider)
      throw new Error('Missing profile');
    const riderId = rider.rider.id;
    const restaurantId = restaurant.restaurant.id;
    const body = {
      restaurant_id: restaurantId,
      items,
      delivery_address: 'Campus',
      delivery_location: { lat: 21.25, lng: 81.63 },
    };
    const key = randomUUID();
    const place = (requestKey = key) =>
      request(app)
        .post('/api/orders')
        .set('Authorization', 'Bearer ' + customer.token)
        .set('Idempotency-Key', requestKey)
        .send(body);
    const { id } = z
      .object({ id: z.uuid() })
      .parse((await place().expect(201)).body);
    const where = { id };
    const history = () =>
      prisma.orderStatusHistory.findMany({
        where: { orderId: id },
        orderBy: { createdAt: 'asc' },
      });
    const read = () =>
      prisma.order.findUniqueOrThrow({
        where,
        include: { assignment: true, outboxEvents: true },
      });
    const workload = () =>
      prisma.rider.findUniqueOrThrow({ where: { id: riderId } });
    const pay = (orderId = id) =>
      prisma.order.update({
        where: { id: orderId },
        data: { paymentStatus: 'PAID', paidAt: new Date() },
      });
    async function assign(orderId = id) {
      const offer = await prisma.riderOffer.create({
        data: {
          orderId,
          riderId,
          status: 'ACCEPTED',
          respondedAt: new Date(),
          expiresAt: new Date(Date.now() + 30000),
        },
      });
      await prisma.assignment.create({
        data: { orderId, riderId, offerId: offer.id },
      });
      await prisma.rider.update({
        where: { id: riderId },
        data: { activeOrderCount: { increment: 1 } },
      });
      return offer;
    }
    async function advance(
      target: 'ACCEPTED' | 'READY' | 'ASSIGNED' | 'PICKED_UP',
      orderId = id,
    ) {
      await pay(orderId);
      await change(orderId, restaurant.token, 'ACCEPTED').expect(200);
      if (target === 'ACCEPTED') return;
      await change(orderId, restaurant.token, 'READY').expect(200);
      if (target === 'READY') return;
      await assign(orderId);
      if (target === 'PICKED_UP')
        await change(orderId, rider.token, 'PICKED_UP').expect(200);
    }
    return {
      id,
      customer,
      restaurant,
      rider,
      riderId,
      restaurantId,
      where,
      read,
      history,
      workload,
      pay,
      assign,
      advance,
      place,
    };
  }
  return { app, prisma, jwt, actor, change, scenario, webhook };
}
