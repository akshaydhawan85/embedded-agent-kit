import express, { type NextFunction, type Request, type Response } from 'express';
import {
  CreateSessionRequest,
  encodeSse,
  encodeSseComment,
  IDEMPOTENCY_HEADER,
  IDEMPOTENT_REPLAY_HEADER,
  negotiateProtocol,
  PostMessageRequest,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  SESSION_ID_HEADER,
  TURN_ID_HEADER,
  UiActionReport,
} from '@embedded-agent-kit/protocol';
import type { AuthVerifier } from '../auth.js';
import type { AppRegistry, HostAppConfig } from '../config.js';
import { HttpError } from '../errors.js';
import { followTurn } from '../follow.js';
import { newId } from '../ids.js';
import type { Logger } from '../logger.js';
import { buildSystemPrompt } from '../page-context.js';
import { freezeScope } from '../scope.js';
import type { SessionRecord, StatePort } from '../state/ports.js';
import type { ToolRegistry } from '../tools.js';
import type { TurnManager } from '../turns.js';

export interface HttpOptions {
  /** SSE heartbeat; also how often an attached stream marks its turn as watched. */
  heartbeatMs?: number;
  /** How often an idle follower re-reads the log. */
  followPollMs?: number;
  sessionTtlMs?: number;
}

export interface HttpContext {
  apps: AppRegistry;
  tools: ToolRegistry;
  state: StatePort;
  turns: TurnManager;
  auth: AuthVerifier;
  logger: Logger;
  options: HttpOptions;
  isReady: () => boolean;
  /** Stop functions of every open stream, so shutdown can close them. */
  followers: Set<() => void>;
}

const ALLOW_HEADERS = ['content-type', 'authorization', IDEMPOTENCY_HEADER, PROTOCOL_HEADER, 'last-event-id'];
const EXPOSE_HEADERS = [TURN_ID_HEADER, SESSION_ID_HEADER, PROTOCOL_HEADER, IDEMPOTENT_REPLAY_HEADER, 'retry-after'];
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,128}$/;

function param(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) {
    throw new HttpError(404, 'not_found', 'not found');
  }
  return value;
}

function invalid(message: string): HttpError {
  return new HttpError(400, 'invalid_request', message);
}

function waitForDrain(res: Response, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    res.once('drain', done);
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createHttpApp(ctx: HttpContext): express.Express {
  const { apps, tools, state, turns, auth, logger } = ctx;
  const heartbeatMs = ctx.options.heartbeatMs ?? 5000;
  const followPollMs = ctx.options.followPollMs ?? 1000;
  const sessionTtlMs = ctx.options.sessionTtlMs ?? 2 * 60 * 60 * 1000;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  // Access log: method, route shape, status, duration. Never bodies or headers.
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      logger.info('http', {
        method: req.method,
        path: req.path.replace(/\/(sess|turn)_[A-Za-z0-9_-]+/g, '/$1_*'),
        status: res.statusCode,
        durationMs: Date.now() - started,
      });
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });
  app.get('/readyz', (_req, res) => {
    const ready = ctx.isReady() && !turns.isDraining;
    res.status(ready ? 200 : 503).json({ ready, state: state.kind });
  });

  const v1 = express.Router();

  // CORS, per host app. Runs first so error responses are readable by the page.
  const resolveApp = async (path: string): Promise<HostAppConfig | undefined> => {
    const appMatch = /^\/apps\/([^/]+)/.exec(path);
    if (appMatch) return apps.get(decodeURIComponent(appMatch[1]!));
    const sessionMatch = /^\/sessions\/([^/]+)/.exec(path);
    if (sessionMatch) {
      const session = await state.sessions.get(decodeURIComponent(sessionMatch[1]!));
      return session ? apps.get(session.appId) : undefined;
    }
    return undefined;
  };
  v1.use(async (req: Request, res: Response, next: NextFunction) => {
    res.set(PROTOCOL_HEADER, PROTOCOL_VERSION);
    const origin = req.get('origin');
    if (!origin) {
      // Not a browser cross-origin call (server-to-server, curl, same-origin proxy without Origin).
      if (req.method === 'OPTIONS') return void res.status(204).end();
      return next();
    }
    const hostApp = await resolveApp(req.path);
    if (!hostApp || !hostApp.allowedOrigins.includes(origin)) {
      if (req.method === 'OPTIONS') return void res.status(403).end();
      throw new HttpError(403, 'origin_not_allowed', 'this origin may not call this app');
    }
    res.set({
      'access-control-allow-origin': origin,
      vary: 'Origin',
      'access-control-expose-headers': EXPOSE_HEADERS.join(', '),
    });
    if (req.method === 'OPTIONS') {
      res.set({
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': ALLOW_HEADERS.join(', '),
        'access-control-max-age': '600',
      });
      return void res.status(204).end();
    }
    next();
  });

  v1.use(express.json({ limit: '64kb' }));

  // Protocol version negotiation.
  v1.use((req, _res, next) => {
    const version = req.get(PROTOCOL_HEADER) ?? (typeof req.query.v === 'string' ? req.query.v : undefined);
    const result = negotiateProtocol(version);
    if (!result.ok) throw new HttpError(400, result.code, result.message);
    next();
  });

  // Authentication.
  v1.use(async (req, res, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '');
    const identity = match ? await auth.verify(match[1]!) : null;
    if (!identity) {
      throw new HttpError(401, 'unauthorized', 'a valid bearer token is required', { 'www-authenticate': 'Bearer' });
    }
    res.locals.userId = identity.userId;
    next();
  });

  const loadSession = async (req: Request, res: Response): Promise<SessionRecord> => {
    const session = await state.sessions.get(param(req, 'sessionId'));
    // Someone else's session looks exactly like a missing one.
    if (!session || session.userId !== res.locals.userId) throw new HttpError(404, 'not_found', 'session not found');
    return session;
  };

  const loadTurn = async (req: Request, session: SessionRecord) => {
    const turn = await state.turns.get(param(req, 'turnId'));
    if (!turn || turn.sessionId !== session.id) throw new HttpError(404, 'not_found', 'turn not found');
    return turn;
  };

  /** Stream a turn's events from `afterSeq` until `turn_end` or the client leaves. */
  const streamTurn = async (res: Response, turnId: string, afterSeq: number, headers: Record<string, string>) => {
    res.status(200).set({
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      [TURN_ID_HEADER]: turnId,
      ...headers,
    });
    res.flushHeaders();

    const controller = new AbortController();
    const stop = () => controller.abort();
    res.on('close', stop);
    ctx.followers.add(stop);
    const touch = () => state.turns.touchViewer(turnId, Date.now()).catch(() => undefined);
    await touch();
    const heartbeat = setInterval(() => {
      res.write(encodeSseComment('ping'));
      void touch();
    }, heartbeatMs);
    try {
      for await (const event of followTurn(state.events, turnId, afterSeq, controller.signal, {
        pollMs: followPollMs,
        onIdle: () => turns.reapIfOrphaned(turnId),
      })) {
        if (!res.write(encodeSse(event))) await waitForDrain(res, controller.signal);
        if (controller.signal.aborted) break;
      }
    } finally {
      clearInterval(heartbeat);
      ctx.followers.delete(stop);
      res.off('close', stop);
      if (!res.writableEnded) res.end();
    }
  };

  v1.post('/apps/:appId/sessions', async (req, res) => {
    const hostApp = apps.get(param(req, 'appId'));
    if (!hostApp) throw new HttpError(404, 'not_found', 'app not found');
    const body = CreateSessionRequest.safeParse(req.body ?? {});
    if (!body.success) throw invalid(body.error.issues[0]?.message ?? 'invalid body');
    const scope = freezeScope(hostApp, tools);
    const now = Date.now();
    const session: SessionRecord = {
      id: newId('sess'),
      appId: hostApp.appId,
      userId: res.locals.userId as string,
      createdAt: now,
      expiresAt: now + sessionTtlMs,
      scope,
      systemPrompt: buildSystemPrompt(hostApp, scope),
    };
    await state.sessions.create(session);
    res
      .status(201)
      .set(SESSION_ID_HEADER, session.id)
      .json({
        sessionId: session.id,
        appId: session.appId,
        protocolVersion: PROTOCOL_VERSION,
        scope,
        expiresAt: new Date(session.expiresAt).toISOString(),
      });
  });

  v1.get('/sessions/:sessionId', async (req, res) => {
    const session = await loadSession(req, res);
    res.json({
      sessionId: session.id,
      appId: session.appId,
      scope: session.scope,
      expiresAt: new Date(session.expiresAt).toISOString(),
      activeTurnId: await state.sessions.getActiveTurn(session.id),
    });
  });

  v1.post('/sessions/:sessionId/messages', async (req, res) => {
    const session = await loadSession(req, res);
    const body = PostMessageRequest.safeParse(req.body);
    if (!body.success) throw invalid(body.error.issues[0]?.message ?? 'invalid body');
    const key = req.get(IDEMPOTENCY_HEADER);
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) throw invalid('Idempotency-Key must be 1-128 visible ASCII characters');
    if (!ctx.isReady()) throw new HttpError(503, 'shutting_down', 'server is shutting down; retry', { 'retry-after': '1' });
    const { turnId, replayed } = await turns.start(session, body.data, key);
    await streamTurn(res, turnId, 0, replayed ? { [IDEMPOTENT_REPLAY_HEADER]: 'true' } : {});
  });

  v1.get('/sessions/:sessionId/turns/:turnId', async (req, res) => {
    const session = await loadSession(req, res);
    const turn = await loadTurn(req, session);
    res.json({ turnId: turn.id, status: turn.status, ...(turn.reason ? { reason: turn.reason } : {}) });
  });

  v1.get('/sessions/:sessionId/turns/:turnId/events', async (req, res) => {
    const session = await loadSession(req, res);
    const turn = await loadTurn(req, session);
    const raw = typeof req.query.after === 'string' ? req.query.after : req.get('last-event-id') ?? '0';
    if (!/^\d{1,9}$/.test(raw)) throw invalid('after must be a non-negative integer');
    await streamTurn(res, turn.id, Number(raw), {});
  });

  v1.post('/sessions/:sessionId/turns/:turnId/cancel', async (req, res) => {
    const session = await loadSession(req, res);
    const turnId = param(req, 'turnId');
    const status = await turns.cancel(session, turnId);
    res.status(status === 'running' ? 202 : 200).json({ turnId, status });
  });

  v1.post('/sessions/:sessionId/turns/:turnId/ui-results', async (req, res) => {
    const session = await loadSession(req, res);
    const report = UiActionReport.safeParse(req.body);
    if (!report.success) throw invalid(report.error.issues[0]?.message ?? 'invalid body');
    await turns.reportUiResult(session, param(req, 'turnId'), report.data);
    res.status(204).end();
  });

  app.use('/v1', v1);

  app.use((_req, _res, next) => next(new HttpError(404, 'not_found', 'not found')));

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).set(error.headers).json({ error: { code: error.code, message: error.message } });
      return;
    }
    const type = (error as { type?: string } | null)?.type;
    if (type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_request', message: 'malformed JSON body' } });
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'invalid_request', message: 'body too large' } });
      return;
    }
    logger.error('unhandled error', { error, method: req.method });
    res.status(500).json({ error: { code: 'internal', message: 'internal error' } });
  });

  return app;
}
