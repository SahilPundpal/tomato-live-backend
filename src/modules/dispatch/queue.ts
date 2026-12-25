import { DelayedError, Queue, UnrecoverableError, Worker } from 'bullmq';
import { redisOptions } from '../../config/redis.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { DispatchConfig } from './config.js';
import {
  eligibleEvent,
  type DispatchJob,
  type DispatchDecision,
} from './processor.js';

const name = 'dispatch';
export const jobId = (eventId: string) => 'dispatch-' + eventId;

export function createDispatchQueue(url: URL, config: DispatchConfig) {
  const queue = new Queue<DispatchJob, void, typeof name>(name, {
    prefix: config.prefix,
    connection: {
      ...redisOptions(url),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      commandTimeout: 2000,
      autoResendUnfulfilledCommands: false,
    },
    defaultJobOptions: {
      attempts: config.attempts,
      backoff: { type: 'exponential', delay: config.backoffMs },
      removeOnComplete: 500,
      removeOnFail: 1000,
    },
  });
  queue.on('error', () => console.error('Dispatch queue connection error'));
  return Object.assign(queue, {
    publish: async (data: DispatchJob) => {
      await queue.add(name, data, { jobId: jobId(data.eventId) });
    },
  });
}

export function createDispatchWorker(
  url: URL,
  config: DispatchConfig,
  processJob: (input: unknown) => Promise<DispatchDecision>,
) {
  const worker = new Worker<DispatchJob, void, typeof name>(
    name,
    async (job, token) => {
      try {
        const result = await processJob(job.data);
        if (result.kind === 'skip') return;
        // Keep the same durable job, without spending a failure attempt or storing GPS data.
        await job.moveToDelayed(Date.now() + 300000, token);
      } catch (error) {
        if (error instanceof UnrecoverableError) throw error;
        throw new Error('Dispatch processing failed', { cause: error });
      }
      throw new DelayedError();
    },
    {
      prefix: config.prefix,
      connection: { ...redisOptions(url), maxRetriesPerRequest: null },
      concurrency: config.concurrency,
      autorun: false,
    },
  );
  worker.on('error', () => console.error('Dispatch worker error'));
  worker.on('failed', () => console.error('Dispatch job attempt failed'));
  worker.on('stalled', () => console.warn('Dispatch job stalled'));
  // Starting the blocking loop before Redis connects makes close() wait for
  // that first connection even when no jobs could have been taken.
  worker
    .waitUntilReady()
    .then(async () => {
      if (!worker.closing) await worker.run();
    })
    .catch(() => {
      if (!worker.closing)
        console.error('Dispatch worker initialization failed');
    });
  return worker;
}

// Operator replay after Redis loss or exhausted retries. Never steal an active job.
export async function recoverDispatch(
  prisma: PrismaClient,
  queue: ReturnType<typeof createDispatchQueue>,
  eventId: string,
) {
  const event = await eligibleEvent(prisma, eventId);
  if (event?.status !== 'PROCESSED') return 'ineligible';
  const job = await queue.getJob(jobId(eventId));
  if (!job) {
    await queue.publish({ eventId, orderId: event.orderId });
    return 'republished';
  }
  const state = await job.getState();
  if (state !== 'failed' && state !== 'completed') return 'already queued';
  await job.retry(state, {
    resetAttemptsMade: true,
    resetAttemptsStarted: true,
  });
  return 'retried';
}
