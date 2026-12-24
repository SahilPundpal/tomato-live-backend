import type { Test } from 'supertest';
import * as orderLocks from '../../src/modules/orders/order.lock.js';
import { expect, vi } from 'vitest';
import { z } from 'zod';
import {
  Prisma,
  type PrismaClient,
} from '../../src/generated/prisma/client.js';

// Open each real transaction before any participant acquires row locks or writes.
// Placement lookups all miss. No SQL or constraint result is simulated.
export async function race(
  clients: PrismaClient[],
  calls: Test[],
  expectedCollisions: number | 'shared provider ID',
) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrivals = 0;
  const collisions: string[] = [];
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    release();
  }, 6000);
  const spies = clients.map((client) => {
    const transaction = client.$transaction.bind(client);
    return vi.spyOn(client, '$transaction').mockImplementation((run) =>
      transaction(async (tx) => {
        if (++arrivals === calls.length) {
          clearTimeout(deadline);
          release();
        }
        await gate;
        try {
          return await run(tx);
        } catch (error) {
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2002'
          ) {
            const metadata = z
              .object({
                modelName: z.string(),
                driverAdapterError: z.object({
                  cause: z.object({ originalCode: z.literal('23505') }),
                }),
              })
              .safeParse(error.meta);
            if (metadata.success) collisions.push(metadata.data.modelName);
          }
          throw error;
        }
      }),
    );
  });
  try {
    const results = await Promise.all(calls);
    expect(timedOut).toBe(false);
    expect(arrivals).toBe(calls.length);
    if (expectedCollisions === 'shared provider ID') {
      // Across orders the loser may see the committed event on lookup or collide on insert.
      expect([[], ['PaymentEvent']]).toContainEqual(collisions);
    } else {
      expect(collisions).toEqual(
        Array.from({ length: expectedCollisions }, () => 'IdempotencyRecord'),
      );
    }
    return results;
  } finally {
    clearTimeout(deadline);
    release();
    for (const spy of spies) spy.mockRestore();
  }
}

function signal() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

// Start the second HTTP request while the first transaction is at the lock boundary.
// Both must arrive before either locks. The leader never waits while holding the row.
export async function orderedRace(first: Test, second: Test) {
  const startSecond = signal();
  const bothReady = signal();
  const locked = signal();
  const acquire = orderLocks.lockOrder;
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    startSecond.release();
    bothReady.release();
    locked.release();
  }, 6000);
  const spy = vi
    .spyOn(orderLocks, 'lockOrder')
    .mockImplementationOnce(async (tx, id) => {
      startSecond.release();
      await bothReady.ready;
      try {
        await acquire(tx, id);
      } finally {
        locked.release();
      }
    })
    .mockImplementationOnce(async (tx, id) => {
      bothReady.release();
      await locked.ready;
      await acquire(tx, id);
    });
  try {
    const results = await Promise.all([
      first,
      startSecond.ready.then(() => second),
    ] as const);
    expect(timedOut).toBe(false);
    expect(spy).toHaveBeenCalledTimes(2);
    return results;
  } finally {
    clearTimeout(deadline);
    spy.mockRestore();
  }
}
