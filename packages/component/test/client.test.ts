import { type AgentEvent, encodeSse } from '@embedded-agent-kit/protocol';
import { describe, expect, it } from 'vitest';
import { AgentApiError, AgentClient, type ConnectionState } from '../src/client.js';

const turnId = 'turn_1';
const script: AgentEvent[] = [
  { type: 'turn_start', turnId, seq: 1, sessionId: 'ses_1' },
  { type: 'text_delta', turnId, seq: 2, text: 'Your order ' },
  { type: 'text_delta', turnId, seq: 3, text: 'A1001 ' },
  { type: 'text_delta', turnId, seq: 4, text: 'has ' },
  { type: 'text_delta', turnId, seq: 5, text: 'shipped.' },
  { type: 'turn_end', turnId, seq: 6, status: 'completed' },
];

/** A body that sends `events` one per read and then either ends or fails like a dropped connection. */
function sseBody(events: AgentEvent[], end: 'close' | 'drop'): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const queue = [...events];
  return new ReadableStream({
    pull(controller) {
      const next = queue.shift();
      if (next) controller.enqueue(encoder.encode(encodeSse(next)));
      else if (end === 'close') controller.close();
      else controller.error(new TypeError('network error'));
    },
  });
}

interface Call {
  method: string;
  url: string;
  headers: Headers;
}

function fakeServer(plan: Array<(call: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { method: init?.method ?? 'GET', url: String(input), headers: new Headers(init?.headers) };
    calls.push(call);
    const step = plan.shift();
    if (!step) throw new Error(`unexpected request ${call.method} ${call.url}`);
    return step(call);
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

const stream = (events: AgentEvent[], end: 'close' | 'drop' = 'close') => () =>
  new Response(sseBody(events, end), { status: 200, headers: { 'content-type': 'text/event-stream', 'x-turn-id': turnId } });

function client(fetchImpl: typeof fetch, states: ConnectionState[] = []) {
  return new AgentClient({
    endpoint: 'http://agent.test/',
    appId: 'support-portal',
    getToken: () => 'tok',
    fetch: fetchImpl,
    sleep: async () => undefined,
    newKey: () => 'key-1',
    onConnection: (state) => states.push(state),
  });
}

async function collect(iterable: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

describe('AgentClient', () => {
  it('streams a turn and sends the protocol version, token and idempotency key', async () => {
    const server = fakeServer([stream(script)]);
    const events = await collect(client(server.fetchImpl).sendMessage('ses_1', 'Where is A1001?'));
    expect(events).toEqual(script);
    const [post] = server.calls;
    expect(post).toMatchObject({ method: 'POST', url: 'http://agent.test/v1/sessions/ses_1/messages' });
    expect(post!.headers.get('authorization')).toBe('Bearer tok');
    expect(post!.headers.get('x-agent-protocol')).toBe('1.0.0');
    expect(post!.headers.get('idempotency-key')).toBe('key-1');
  });

  it('resumes after a drop from the last seq and yields each event exactly once', async () => {
    const states: ConnectionState[] = [];
    const server = fakeServer([
      stream(script.slice(0, 3), 'drop'),
      // The server replays from after=3; it also repeats seq 3 to prove the client dedupes.
      stream(script.slice(2, 4), 'drop'),
      stream(script.slice(4)),
    ]);
    const events = await collect(client(server.fetchImpl, states).sendMessage('ses_1', 'hi'));
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(server.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST http://agent.test/v1/sessions/ses_1/messages',
      'GET http://agent.test/v1/sessions/ses_1/turns/turn_1/events?after=3',
      'GET http://agent.test/v1/sessions/ses_1/turns/turn_1/events?after=4',
    ]);
    expect(states).toEqual(['connecting', 'streaming', 'reconnecting', 'streaming', 'reconnecting', 'streaming', 'idle']);
  });

  it('resumes when the stream closes cleanly before turn_end', async () => {
    const server = fakeServer([stream(script.slice(0, 2)), stream(script.slice(2))]);
    const events = await collect(client(server.fetchImpl).sendMessage('ses_1', 'hi'));
    expect(events).toEqual(script);
  });

  it('retries a failed post with the same idempotency key', async () => {
    const server = fakeServer([
      () => Promise.reject(new TypeError('failed to fetch')),
      () => new Response(JSON.stringify({ error: { code: 'unavailable', message: 'restarting' } }), { status: 503 }),
      stream(script),
    ]);
    const events = await collect(client(server.fetchImpl).sendMessage('ses_1', 'hi'));
    expect(events).toHaveLength(6);
    expect(server.calls.map((call) => call.headers.get('idempotency-key'))).toEqual(['key-1', 'key-1', 'key-1']);
  });

  it('does not retry client errors', async () => {
    const server = fakeServer([
      () => new Response(JSON.stringify({ error: { code: 'turn_in_progress', message: 'busy' } }), { status: 409 }),
    ]);
    const error = await collect(client(server.fetchImpl).sendMessage('ses_1', 'hi')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentApiError);
    expect(error).toMatchObject({ status: 409, code: 'turn_in_progress', retryable: false });
    expect(server.calls).toHaveLength(1);
  });

  it('gives up after repeated failed resumes', async () => {
    const down = () => Promise.reject(new TypeError('offline'));
    const server = fakeServer([stream(script.slice(0, 2), 'drop'), down, down, down, down, down, down]);
    await expect(collect(client(server.fetchImpl).sendMessage('ses_1', 'hi'))).rejects.toMatchObject({ code: 'stream_lost' });
  });

  it('skips event types from a newer minor version', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(encodeSse(script[0]!)));
        controller.enqueue(encoder.encode(`id: 2\nevent: citation\ndata: {"type":"citation","turnId":"turn_1","seq":2}\n\n`));
        controller.enqueue(encoder.encode(encodeSse({ ...script[5]!, seq: 3 })));
        controller.close();
      },
    });
    const server = fakeServer([() => new Response(body, { status: 200, headers: { 'x-turn-id': turnId } })]);
    const events = await collect(client(server.fetchImpl).sendMessage('ses_1', 'hi'));
    expect(events.map((event) => event.type)).toEqual(['turn_start', 'turn_end']);
  });
});
