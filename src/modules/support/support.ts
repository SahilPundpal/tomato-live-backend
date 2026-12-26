import { z } from 'zod';
import type { RequestHandler } from 'express';
import { ApiError } from '../../utils/apiError.js';
import type { Features } from '../../config/features.js';
import type { FactReader, Facts } from '../tracking/facts.js';

const tools = {
  get_order_status: 'Check current status, assignment and pickup',
  get_rider_location:
    'Answer where the order is using the latest rider location',
  get_order_eta: 'Check estimated arrival time',
  get_payment_status: 'Check if payment succeeded',
  get_delay_reason: 'Check the observed delay category',
};
type Tool = keyof typeof tools;
const input = z.strictObject({
  order_id: z.uuid(),
  question: z.string().trim().min(1).max(500),
});
const response = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          tool_calls: z
            .array(
              z.object({
                type: z.literal('function'),
                function: z.object({
                  name: z.enum(Object.keys(tools) as Tool[]),
                  arguments: z.string().max(64),
                }),
              }),
            )
            .min(1)
            .max(5),
        }),
      }),
    )
    .length(1),
});

// Only a vocabulary of public intent words can leave the process. No user
// identifiers, credentials, addresses, coordinates or tool arguments are sent.
const vocabulary = new Set(
  'where is my order when will it arrive late why delayed delay picked up pickup paid has payment succeeded assigned rider current status eta location how long estimated delivery ready restaurant food track time delivered'.split(
    ' ',
  ),
);
function safeQuestion(question: string) {
  return (
    question
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => vocabulary.has(w))
      .slice(0, 40)
      .join(' ') || 'current order status'
  );
}
async function selectTools(
  question: string,
  config: Features,
  provider: typeof fetch,
): Promise<Tool[]> {
  const result = await provider(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(config.GROQ_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + config.GROQ_API_KEY,
      },
      body: JSON.stringify({
        model: config.GROQ_MODEL,
        temperature: 0,
        max_tokens: 256,
        tool_choice: 'required',
        messages: [
          {
            role: 'system',
            content:
              'Select the most relevant function for the customer question. The order is already authorized. Always pass {} with no arguments. ' +
              'Use get_rider_location for whereabouts, get_delay_reason for lateness, get_order_eta for arrival time, get_payment_status for payment, and get_order_status for pickup, assignment or status.',
          },
          { role: 'user', content: safeQuestion(question) },
        ],
        tools: Object.entries(tools).map(([name, description]) => ({
          type: 'function',
          function: {
            name,
            description,
            parameters: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
          },
        })),
      }),
    },
  );
  if (!result.ok) throw new Error('Provider unavailable');
  const calls = response.parse(await result.json()).choices[0]!.message
    .tool_calls;
  return [
    ...new Set(
      calls.map((call) => {
        z.strictObject({}).parse(JSON.parse(call.function.arguments));
        return call.function.name;
      }),
    ),
  ];
}

function requestedTools(question: string): Tool[] {
  if (/late|delay|why/.test(question)) return ['get_delay_reason'];
  if (/arrive|eta|when|long|time/.test(question)) return ['get_order_eta'];
  if (/payment|paid/.test(question)) return ['get_payment_status'];
  if (/where|location|track/.test(question)) return ['get_rider_location'];
  return ['get_order_status'];
}

// Every tool is bound to the same fresh authorized read. Only backend templates
// can contribute factual claims to the answer.
function bindTools(load: () => Promise<Facts>) {
  let current: Promise<Facts> | undefined;
  const facts = () => (current ??= load());
  return {
    facts,
    get_order_status: async () => {
      const f = await facts();
      return (
        'Order status is ' +
        f.status +
        '. ' +
        (f.assigned
          ? 'A rider has been assigned.'
          : 'No rider has been assigned.') +
        (['PICKED_UP', 'DELIVERED'].includes(f.status)
          ? ' Pickup is complete.'
          : ' Pickup has not occurred.')
      );
    },
    get_order_eta: async () => {
      const f = await facts();
      return f.eta_minutes === null
        ? 'Arrival estimate unavailable.'
        : f.eta_minutes === 0
          ? 'Delivery is complete.'
          : 'Estimated arrival in ' + f.eta_minutes + ' minutes.';
    },
    get_payment_status: async () =>
      'Payment status is ' + (await facts()).payment_status + '.',
    get_delay_reason: async () =>
      'Current classification based on order records is ' +
      (await facts()).delay_reason +
      '.',
    get_rider_location: async () => {
      const f = await facts();
      return f.location
        ? 'Last reported rider location is ' +
            f.location.lat +
            ', ' +
            f.location.lng +
            ' at ' +
            f.location.last_seen_at +
            '.'
        : 'No current rider location is available.';
    },
  };
}

export function ask(
  read: FactReader,
  config: Features,
  provider: typeof fetch,
): RequestHandler {
  return async (req, res) => {
    if (!req.user) throw new ApiError('UNAUTHORIZED');
    const parsed = input.safeParse(req.body);
    if (!parsed.success) throw new ApiError('VALIDATION_ERROR');
    const { order_id: id, question } = parsed.data;
    const scope = { id, customerId: req.user.id };
    const load = async () => {
      const [f] = await read(scope);
      if (!f) throw new ApiError('ORDER_NOT_FOUND');
      return f;
    };
    const authorized = await load();
    let calls: Tool[] | undefined;
    if (config.GROQ_API_KEY) {
      try {
        calls = await selectTools(question, config, provider);
      } catch {
        console.warn('Support using local fallback');
      }
    }
    const bound = bindTools(
      config.GROQ_API_KEY ? load : () => Promise.resolve(authorized),
    );
    // Include the requested fact even when the provider only selects status.
    const required = requestedTools(safeQuestion(question));
    const names = [
      ...new Set<Tool>([
        ...(calls ?? []),
        ...required,
        'get_order_status',
        'get_order_eta',
      ]),
    ];
    const answer = (await Promise.all(names.map((name) => bound[name]()))).join(
      ' ',
    );
    const f = await bound.facts();
    res.set('Cache-Control', 'no-store').json({
      answer,
      order_id: f.id,
      status: f.status,
      payment_status: f.payment_status,
      assigned: f.assigned,
      eta_minutes: f.eta_minutes,
      delay_reason: f.delay_reason,
      source: calls ? 'tool_call' : 'fallback',
      tools: names,
    });
  };
}

export function operations(read: FactReader): RequestHandler {
  return async (req, res) => {
    const page = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(50),
        offset: z.coerce.number().int().min(0).max(100000).default(0),
      })
      .safeParse(req.query);
    if (!page.success) throw new ApiError('VALIDATION_ERROR');
    const { limit, offset } = page.data;
    const rows = await read({}, limit, offset);
    const orders = rows.map((f) => ({
      id: f.id,
      status: f.status,
      total: f.total,
      eta_minutes: f.eta_minutes,
      delay_reason: f.delay_reason,
    }));
    const counts: Record<string, number> = {};
    for (const row of orders)
      counts[row.delay_reason] = (counts[row.delay_reason] ?? 0) + 1;
    res
      .set('Cache-Control', 'no-store')
      .json({ orders, counts, limit, offset });
  };
}
