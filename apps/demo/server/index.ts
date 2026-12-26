/**
 * Demo agent server: the support portal's two tools, the mock model (or
 * Claude when ANTHROPIC_API_KEY is set), and in-memory state (or Redis when
 * REDIS_URL is set).
 */
import {
  createAgentServer,
  createLogger,
  createModelFromEnv,
  createRedisState,
  defineTool,
  staticTokenAuth,
  type StatePort,
} from '@embedded-agent-kit/server';
import { z } from 'zod';
import { findOrder, REFUND_POLICY } from '../shared/orders.js';

const port = Number(process.env.PORT ?? 4100);
const webOrigins = (process.env.DEMO_ORIGINS ?? 'http://localhost:5180,http://127.0.0.1:5180').split(',').map((s) => s.trim());
const logger = createLogger({ level: (process.env.LOG_LEVEL as 'info' | undefined) ?? 'info', base: { service: 'demo-agent' } });

const lookupOrder = defineTool({
  name: 'lookup_order',
  label: 'Looking up your order',
  description: 'Look up the status of one order by its id, for example A1001.',
  input: z.object({ orderId: z.string().regex(/^[A-Za-z]\d{4}$/) }),
  async run({ orderId }) {
    const order = findOrder(orderId);
    if (!order) return { found: false, orderId: orderId.toUpperCase() };
    // Only customer-facing fields go to the model.
    const { email: _email, ...visible } = order;
    return { found: true, ...visible };
  },
});

const refundPolicy = defineTool({
  name: 'get_refund_policy',
  label: 'Checking the refund policy',
  description: 'Return the store refund policy.',
  input: z.object({}),
  async run() {
    return { summary: REFUND_POLICY };
  },
});

const state: StatePort | undefined = process.env.REDIS_URL ? createRedisState({ redis: process.env.REDIS_URL }) : undefined;

const model = createModelFromEnv(process.env);
const server = createAgentServer({
  apps: [
    {
      appId: 'support-portal',
      name: 'Harbor Goods Help Center',
      allowedOrigins: webOrigins,
      allowedTools: ['lookup_order', 'get_refund_policy'],
      pageActions: { enabled: true, kinds: ['navigate', 'highlight', 'fill', 'click'] },
      instructions: 'You help customers of a small online store with orders and refunds. Be brief.',
    },
  ],
  // Demo only: one fixed token. A real host mints short-lived tokens per user.
  auth: staticTokenAuth({ 'demo-user-token': 'demo-user' }),
  tools: [lookupOrder, refundPolicy],
  ...(state ? { state, closeState: true } : {}),
  model,
  logger,
});

await server.listen(port, process.env.HOST ?? '127.0.0.1');
logger.info('demo agent server listening', { url: server.url, model: model.id, state: server.state.kind });

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.shutdown().then(() => process.exit(0));
  });
}
