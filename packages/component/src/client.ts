import {
  type AgentEvent,
  type CreateSessionResponse,
  IDEMPOTENCY_HEADER,
  type PageContext,
  parseAgentEvent,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  SseDecoder,
  TURN_ID_HEADER,
  type UiActionReport,
} from '@embedded-agent-kit/protocol';

export type ConnectionState = 'idle' | 'connecting' | 'streaming' | 'reconnecting';

export interface AgentClientOptions {
  /** Base URL of the agent server (the client appends `/v1/...`). */
  endpoint: string;
  appId: string;
  /** Short-lived bearer token minted by the host backend for its user. */
  getToken: () => string | Promise<string>;
  fetch?: typeof fetch;
  /** Attempts for the initial post and for each resume. Default 5. */
  maxRetries?: number;
  backoffMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
  onConnection?: (state: ConnectionState) => void;
  newKey?: () => string;
}

export class AgentApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'AgentApiError';
  }

  /** Network failures, 5xx and 429 are worth retrying; other 4xx are not. */
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

async function toApiError(res: Response): Promise<AgentApiError> {
  let code = 'http_error';
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    code = body.error?.code ?? code;
    message = body.error?.message ?? message;
  } catch {
    // not JSON
  }
  const retryAfter = Number(res.headers.get('retry-after'));
  return new AgentApiError(res.status, code, message, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error as { name?: string } | null)?.name === 'AbortError';
}

/** Parse an SSE response body into AgentEvents, skipping event types this client does not know. */
export async function* readEventStream(res: Response, signal?: AbortSignal): AsyncGenerator<AgentEvent> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const text = new TextDecoder();
  const decoder = new SseDecoder();
  const onAbort = () => {
    reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      for (const message of decoder.push(text.decode(value, { stream: true }))) {
        const parsed = parseAgentEvent(message.data);
        if (parsed.ok) yield parsed.event;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/**
 * Browser client for the agent server.
 *
 * `sendMessage` yields each event of the turn exactly once, in order. When
 * the stream drops before `turn_end` it reconnects to
 * `GET .../events?after=<last seq>` with backoff, and drops anything it has
 * already seen. The post itself carries an Idempotency-Key, so retrying a
 * post that may have reached the server returns the same turn.
 */
export class AgentClient {
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;
  private readonly backoff: (attempt: number) => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: AgentClientOptions) {
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.maxRetries = options.maxRetries ?? 5;
    this.backoff = options.backoffMs ?? ((attempt) => Math.min(4000, 250 * 2 ** attempt));
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private url(path: string): string {
    return `${this.options.endpoint.replace(/\/+$/, '')}/v1${path}`;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    return {
      authorization: `Bearer ${await this.options.getToken()}`,
      [PROTOCOL_HEADER]: PROTOCOL_VERSION,
      ...extra,
    };
  }

  private connection(state: ConnectionState) {
    this.options.onConnection?.(state);
  }

  private newKey(): string {
    if (this.options.newKey) return this.options.newKey();
    return globalThis.crypto?.randomUUID?.() ?? `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  async createSession(pageContext?: PageContext): Promise<CreateSessionResponse> {
    const res = await this.fetchImpl(this.url(`/apps/${encodeURIComponent(this.options.appId)}/sessions`), {
      method: 'POST',
      headers: await this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify(pageContext ? { pageContext } : {}),
    });
    if (!res.ok) throw await toApiError(res);
    return (await res.json()) as CreateSessionResponse;
  }

  async *sendMessage(
    sessionId: string,
    text: string,
    options: { pageContext?: PageContext; signal?: AbortSignal; idempotencyKey?: string } = {},
  ): AsyncGenerator<AgentEvent> {
    const { signal } = options;
    const key = options.idempotencyKey ?? this.newKey();
    const body = JSON.stringify({ text, ...(options.pageContext ? { pageContext: options.pageContext } : {}) });

    // 1. Start the turn. Retrying with the same key never starts a second turn.
    this.connection('connecting');
    let source: Response | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.fetchImpl(this.url(`/sessions/${encodeURIComponent(sessionId)}/messages`), {
          method: 'POST',
          headers: await this.headers({ 'content-type': 'application/json', [IDEMPOTENCY_HEADER]: key }),
          body,
          ...(signal ? { signal } : {}),
        });
        if (res.ok) {
          source = res;
          break;
        }
        const error = await toApiError(res);
        if (!error.retryable || attempt >= this.maxRetries) throw error;
        await this.sleep(error.retryAfterMs ?? this.backoff(attempt));
      } catch (error) {
        if (error instanceof AgentApiError || isAbort(error, signal)) {
          this.connection('idle');
          throw error;
        }
        if (attempt >= this.maxRetries) {
          this.connection('idle');
          throw new AgentApiError(0, 'network_error', 'could not reach the agent server');
        }
        await this.sleep(this.backoff(attempt));
      }
    }

    // 2. Read the stream; resume from the last seq whenever it drops.
    let turnId = source.headers.get(TURN_ID_HEADER) ?? undefined;
    let lastSeq = 0;
    let failures = 0;
    try {
      for (;;) {
        if (source) {
          this.connection('streaming');
          try {
            for await (const event of readEventStream(source, signal)) {
              turnId ??= event.turnId;
              if (event.seq <= lastSeq) continue;
              lastSeq = event.seq;
              failures = 0;
              yield event;
              if (event.type === 'turn_end') return;
            }
          } catch (error) {
            if (isAbort(error, signal)) throw error;
            // Dropped mid-stream: fall through to resume.
          }
        }
        if (signal?.aborted) return;
        if (!turnId) throw new AgentApiError(0, 'stream_lost', 'the stream ended before the turn started');
        if (failures >= this.maxRetries) throw new AgentApiError(0, 'stream_lost', 'could not resume the stream');

        this.connection('reconnecting');
        await this.sleep(this.backoff(failures));
        failures += 1;
        source = null;
        try {
          const res = await this.fetchImpl(
            this.url(`/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/events?after=${lastSeq}`),
            { headers: await this.headers(), ...(signal ? { signal } : {}) },
          );
          if (res.ok) source = res;
          else {
            const error = await toApiError(res);
            if (!error.retryable) throw error;
          }
        } catch (error) {
          if (error instanceof AgentApiError || isAbort(error, signal)) throw error;
        }
      }
    } finally {
      this.connection('idle');
    }
  }

  async cancel(sessionId: string, turnId: string): Promise<void> {
    const res = await this.fetchImpl(
      this.url(`/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/cancel`),
      { method: 'POST', headers: await this.headers() },
    );
    if (!res.ok) throw await toApiError(res);
  }

  async reportAction(sessionId: string, turnId: string, report: UiActionReport): Promise<void> {
    const res = await this.fetchImpl(
      this.url(`/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/ui-results`),
      {
        method: 'POST',
        headers: await this.headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(report),
        keepalive: true,
      },
    );
    if (!res.ok) throw await toApiError(res);
  }
}
