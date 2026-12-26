#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseStaticTokens, staticTokenAuth } from './auth.js';
import { createLogger } from './logger.js';
import { createModelFromEnv } from './model/index.js';
import { createAgentServer } from './server.js';
import { createMemoryState } from './state/memory.js';
import { createRedisState } from './state/redis.js';

/**
 * Generic entry point. Configuration comes from the environment:
 *   AGENT_APPS_FILE   JSON file with an array of host app configs (required)
 *   AGENT_TOKENS      dev-only static tokens, "token=user,token2=user2"
 *   PORT, HOST        listen address (default 4100, 127.0.0.1)
 *   REDIS_URL         use Redis state (default: in-memory)
 *   ANTHROPIC_API_KEY use the Claude adapter (default: mock model)
 * Server tools are code, not config: embed the server with
 * createAgentServer() to register them (see apps/demo/server).
 */
const env = process.env;
const logger = createLogger({ level: (env.LOG_LEVEL as 'info') ?? 'info', base: { service: 'agent-server' } });

if (!env.AGENT_APPS_FILE) {
  logger.error('AGENT_APPS_FILE is required');
  process.exit(1);
}

const server = createAgentServer({
  apps: JSON.parse(readFileSync(env.AGENT_APPS_FILE, 'utf8')),
  auth: staticTokenAuth(parseStaticTokens(env.AGENT_TOKENS)),
  state: env.REDIS_URL ? createRedisState({ redis: env.REDIS_URL }) : createMemoryState(),
  closeState: true,
  model: createModelFromEnv(env),
  logger,
});

await server.listen(Number(env.PORT ?? 4100), env.HOST ?? '127.0.0.1');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
