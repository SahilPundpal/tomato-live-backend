import type { Test } from 'supertest';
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
  expectedCollisions: number,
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
    expect(collisions).toEqual(
      Array.from({ length: expectedCollisions }, () => 'IdempotencyRecord'),
    );
    return results;
  } finally {
    clearTimeout(deadline);
    release();
    for (const spy of spies) spy.mockRestore();
  }
}
