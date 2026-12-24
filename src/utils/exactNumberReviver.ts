import { Prisma } from '../generated/prisma/client.js';

// Node's JSON reviver exposes the original literal. Reject precision loss
// before Zod sees a rounded number (e.g. 1.00000000000000001 becoming 1).
export function exactNumberReviver(
  _key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (typeof value !== 'number') return value;
  const source = context?.source;
  if (!source || !Number.isFinite(value)) return null;
  if (value === 0 && /[1-9]/.test(source.split(/e/i)[0] ?? '')) return null;
  return new Prisma.Decimal(source).equals(value) ? value : null;
}
