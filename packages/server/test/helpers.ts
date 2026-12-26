import {
  type AgentEvent,
  type DeclaredTarget,
  type PageContext,
  parseAgentEvent,
  PROTOCOL_VERSION,
  SseDecoder,
} from '@embedded-agent-kit/protocol';
import { z } from 'zod';
import {
  type AgentServerOptions,
  createAgentServer,
  defineTool,
  type HostAppConfigInput,
  MockModel,
  silentLogger,
  staticTokenAuth,
} from '../src/index.js';

export const ORIGIN = 'http://shop.test';

export const lookupOrder = defineTool({
  name: 'lookup_order',
  label: 'Looking up your order',
  description: 'Look up an order by id.',
  input: z.object({ orderId: z.string().regex(/^[A-Z]\d{4}$/) }),
  async run({ orderId }) {
    return orderId === 'A1001'
      ? { found: true, orderId, status: 'shipped', carrier: 'Parcelline', eta: '2026-12-29', internalNote: 'warehouse 7' }
      : { found: false, orderId };
  },
});

export const refundPolicy = defineTool({
  name: 'get_refund_policy',
  label: 'Checking the refund policy',
  description: 'Return the refund policy.',
  input: z.object({}),
  async run() {
    return { summary: 'Refunds are accepted within 30 days of delivery.' };
  },
});

export const supportApp: HostAppConfigInput = {
  appId: 'support',
  name: 'Support Portal',
  allowedOrigins: [ORIGIN],
  allowedTools: ['lookup_order'],
  pageActions: { enabled: true, kinds: ['navigate', 'highlight', 'fill', 'click'] },
};

export const refundTargets: DeclaredTarget[] = [
  { id: 'nav-refunds', actions: ['navigate', 'highlight'] },
  { id: 'refund-order-id', actions: ['fill', 'highlight'] },
  { id: 'refund-reason', actions: ['fill'] },
  { id: 'refund-details', actions: ['fill', 'highlight'] },
  { id: 'refund-submit', actions: ['click'] },
];

export type TestServer = Awaited<ReturnType<typeof startServer>>;

export async function startServer(overrides: Partial<AgentServerOptions> = {}) {
  const { turns, http, ...rest } = overrides;
  const server = createAgentServer({
    apps: [supportApp],
    tools: [lookupOrder, refundPolicy],
    auth: staticTokenAuth({ 'alice-token': 'alice', 'bob-token': 'bob' }),
    model: new MockModel({ chunkDelayMs: 2 }),
    logger: silentLogger,
    ...rest,
    turns: { detachGraceMs: 5000, textFlushMs: 0, ...turns },
    http: { heartbeatMs: 40, followPollMs: 100, ...http },
  });
  await server.listen(0);
  return { server, base: `${server.url}/v1`, close: () => server.shutdown({ drainMs: 0 }) };
}

export function headers(token = 'alice-token', extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-agent-protocol': PROTOCOL_VERSION,
    ...extra,
  };
}

export async function createSession(base: string, token = 'alice-token', appId = 'support'): Promise<string> {
  const res = await fetch(`${base}/apps/${appId}/sessions`, { method: 'POST', headers: headers(token), body: '{}' });
  if (res.status !== 201) throw new Error(`create session failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { sessionId: string }).sessionId;
}

export interface PostOptions {
  token?: string;
  idempotencyKey?: string;
  pageContext?: PageContext;
  signal?: AbortSignal;
}

export function postMessage(base: string, sessionId: string, text: string, options: PostOptions = {}) {
  const extra: Record<string, string> = options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {};
  return fetch(`${base}/sessions/${sessionId}/messages`, {
    method: 'POST',
    headers: headers(options.token, extra),
    body: JSON.stringify({ text, ...(options.pageContext ? { pageContext: options.pageContext } : {}) }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export function getEvents(base: string, sessionId: string, turnId: string, after: number, signal?: AbortSignal) {
  return fetch(`${base}/sessions/${sessionId}/turns/${turnId}/events?after=${after}`, {
    headers: headers(),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Read SSE events. With `stopAfter`, abort the connection after that many
 * events, which is how a dropped stream looks to the server.
 */
export async function readEvents(
  res: Response,
  options: { stopAfter?: number; controller?: AbortController } = {},
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const decoder = new SseDecoder();
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const message of decoder.push(value)) {
        const parsed = parseAgentEvent(message.data);
        if (!parsed.ok) continue;
        events.push(parsed.event);
        if (options.stopAfter !== undefined && events.length >= options.stopAfter) {
          options.controller?.abort();
          await reader.cancel().catch(() => undefined);
          return events;
        }
        if (parsed.event.type === 'turn_end') {
          await reader.cancel().catch(() => undefined);
          return events;
        }
      }
    }
  } catch (error) {
    if ((error as Error).name !== 'AbortError') throw error;
  }
  return events;
}

export async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 5000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

export function expectContiguous(events: AgentEvent[], from = 1): void {
  events.forEach((event, index) => {
    if (event.seq !== from + index) throw new Error(`expected seq ${from + index}, got ${event.seq} at ${index}`);
  });
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Response JSON, untyped, for assertions. */
export async function json(res: Response): Promise<any> {
  return res.json();
}
