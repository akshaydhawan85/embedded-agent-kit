import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type express from 'express';
import type { AuthVerifier } from './auth.js';
import { AppRegistry, type HostAppConfigInput } from './config.js';
import { createHttpApp, type HttpOptions } from './http/app.js';
import { createLogger, type Logger } from './logger.js';
import { MockModel } from './model/mock.js';
import type { ModelPort } from './model/port.js';
import { createMemoryState } from './state/memory.js';
import type { StatePort } from './state/ports.js';
import { type ServerTool, ToolRegistry } from './tools.js';
import { TurnManager, type TurnManagerOptions } from './turns.js';

export interface AgentServerOptions {
  apps: AppRegistry | HostAppConfigInput[];
  auth: AuthVerifier;
  tools?: ToolRegistry | ServerTool<any>[];
  /** Defaults to in-memory state, which the server then owns and closes. */
  state?: StatePort;
  /** Close a state passed in through `state` on shutdown. Default false. */
  closeState?: boolean;
  /** Defaults to the deterministic mock model. */
  model?: ModelPort;
  logger?: Logger;
  turns?: TurnManagerOptions;
  http?: HttpOptions;
  /** How long shutdown lets running turns finish before aborting them. */
  shutdownDrainMs?: number;
}

export interface AgentServer {
  app: express.Express;
  apps: AppRegistry;
  tools: ToolRegistry;
  state: StatePort;
  turns: TurnManager;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  /** Base URL once listening, e.g. http://127.0.0.1:4100 */
  readonly url: string;
  shutdown(options?: { drainMs?: number }): Promise<void>;
}

export function createAgentServer(options: AgentServerOptions): AgentServer {
  const apps = options.apps instanceof AppRegistry ? options.apps : new AppRegistry(options.apps);
  const tools = options.tools instanceof ToolRegistry ? options.tools : new ToolRegistry(options.tools ?? []);
  const ownsState = !options.state || options.closeState === true;
  const state = options.state ?? createMemoryState();
  const model = options.model ?? new MockModel();
  const logger = options.logger ?? createLogger();
  const turns = new TurnManager({ state, model, tools, apps, logger }, options.turns);
  const followers = new Set<() => void>();
  let ready = true;
  let server: http.Server | undefined;
  let address: AddressInfo | undefined;
  let stopping: Promise<void> | undefined;
  let inflight = 0;

  const app = createHttpApp({
    apps,
    tools,
    state,
    turns,
    auth: options.auth,
    logger,
    options: options.http ?? {},
    isReady: () => ready,
    followers,
  });

  return {
    app,
    apps,
    tools,
    state,
    turns,
    async listen(port = 0, host = '127.0.0.1') {
      server = http.createServer(app);
      server.on('request', (_req, res) => {
        inflight += 1;
        res.once('close', () => {
          inflight -= 1;
        });
      });
      server.keepAliveTimeout = 65_000;
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(port, host, () => resolve());
      });
      address = server.address() as AddressInfo;
      logger.info('listening', { port: address.port, host, model: model.id, state: state.kind });
      return address;
    },
    get url() {
      if (!address) throw new Error('server is not listening');
      return `http://${address.address}:${address.port}`;
    },
    shutdown(shutdownOptions = {}) {
      stopping ??= (async () => {
        ready = false;
        logger.info('shutting down: draining turns');
        // 1. New turns are refused (503); running ones get time to finish
        //    while their clients stay attached.
        await turns.drain(shutdownOptions.drainMs ?? options.shutdownDrainMs ?? 10_000);
        // 2. Close the remaining streams. Clients resume from their last seq
        //    on another replica and read the final events from the shared log.
        for (const stop of [...followers]) stop();
        if (server) {
          const closed = new Promise<void>((resolve) => server!.close(() => resolve()));
          // 3. Let short requests finish (up to a second), then drop keep-alive sockets.
          const deadline = Date.now() + 1000;
          while (inflight > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
          server.closeAllConnections();
          await closed;
        }
        if (ownsState) await state.close();
        logger.info('shutdown complete');
      })();
      return stopping;
    },
  };
}
