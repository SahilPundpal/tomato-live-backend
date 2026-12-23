type Check = () => Promise<void>;

export interface ReadinessChecks {
  postgres: Check;
  redis: Check;
}

async function probe(check: Check, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Probe timed out')), timeoutMs);
    });
    await Promise.race([check(), deadline]);
    return 'up';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export async function readiness(checks: ReadinessChecks, timeoutMs: number) {
  const [postgres, redis] = await Promise.all([
    probe(checks.postgres, timeoutMs),
    probe(checks.redis, timeoutMs),
  ]);
  return {
    status: postgres === 'up' && redis === 'up' ? 'ready' : 'not_ready',
    services: { postgres, redis },
  };
}
