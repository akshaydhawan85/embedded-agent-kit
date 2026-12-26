import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import {
  AnthropicModel,
  createModelFromEnv,
  MockModel,
  type ModelStepEvent,
  type ModelStepRequest,
  toAnthropicMessages,
  toAnthropicTools,
  type TranscriptEntry,
} from '../src/index.js';

async function collect(iterable: AsyncIterable<ModelStepEvent>) {
  const out: ModelStepEvent[] = [];
  for await (const event of iterable) out.push(event);
  return out;
}

const request = (text: string): ModelStepRequest => ({
  system: 'sys',
  tools: [{ name: 'lookup_order', description: 'Look up an order', inputSchema: { type: 'object', properties: {} } }],
  transcript: [{ role: 'user', text }],
});

describe('mock model', () => {
  it('is deterministic', async () => {
    const model = new MockModel({ chunkDelayMs: 0 });
    const a = await collect(model.step(request('Where is order A1001?'), new AbortController().signal));
    const b = await collect(model.step(request('Where is order A1001?'), new AbortController().signal));
    expect(a).toEqual(b);
    expect(a.at(-1)).toMatchObject({
      type: 'done',
      stopReason: 'tool_use',
      message: { toolCalls: [{ name: 'lookup_order', input: { orderId: 'A1001' } }] },
    });
  });

  it('stops when the signal aborts', async () => {
    const model = new MockModel({ chunkDelayMs: 5 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('stop')), 20);
    await expect(collect(model.step(request('/slow 100'), controller.signal))).rejects.toThrow('stop');
  });
});

describe('model selection', () => {
  it('uses the mock unless ANTHROPIC_API_KEY is set', () => {
    expect(createModelFromEnv({}).id).toBe('mock');
    expect(createModelFromEnv({ ANTHROPIC_API_KEY: 'test-key', AGENT_MODEL: 'mock' }).id).toBe('mock');
    expect(createModelFromEnv({ ANTHROPIC_API_KEY: 'test-key' }).id).toBe('anthropic:claude-opus-5-5');
  });
});

describe('Claude adapter mapping', () => {
  it('maps the transcript, replaying native content unchanged and data blocks ahead of the user text', () => {
    const native = [
      { type: 'thinking', thinking: '', signature: 'sig' },
      { type: 'tool_use', id: 'toolu_1', name: 'lookup_order', input: { orderId: 'A1001' } },
    ];
    const transcript: TranscriptEntry[] = [
      { role: 'user', text: 'Where is A1001?', pageContext: '<page_context>\n{}\n</page_context>' },
      { role: 'assistant', text: '', toolCalls: [{ id: 'toolu_1', name: 'lookup_order', input: {} }], native: { provider: 'anthropic', content: native } },
      { role: 'tool_results', results: [{ callId: 'toolu_1', content: '{"status":"shipped"}', isError: false }] },
      { role: 'assistant', text: '', toolCalls: [] },
      { role: 'user', text: 'Thanks', observations: '<observations>\n[]\n</observations>' },
    ];
    expect(toAnthropicMessages(transcript)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: '<page_context>\n{}\n</page_context>' },
          { type: 'text', text: 'Where is A1001?' },
        ],
      },
      { role: 'assistant', content: native },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: '{"status":"shipped"}', is_error: false },
          { type: 'text', text: '<observations>\n[]\n</observations>' },
          { type: 'text', text: 'Thanks' },
        ],
      },
    ]);
  });

  it('streams tools eagerly', () => {
    expect(toAnthropicTools(request('x').tools)[0]).toMatchObject({ name: 'lookup_order', eager_input_streaming: true });
  });

  it('streams one step through the SDK and returns validated-shape tool calls', async () => {
    const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const body = [
      sse('message_start', {
        message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } },
      }),
      sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Let me check. ' } }),
      sse('content_block_stop', { index: 0 }),
      sse('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: 'lookup_order', input: {} } }),
      sse('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"orderId":"A1001"}' } }),
      sse('content_block_stop', { index: 1 }),
      sse('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } }),
      sse('message_stop', {}),
    ].join('');

    let sent: { url: string; headers: Headers; body: any } | undefined;
    const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
      sent = { url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const client = new Anthropic({ apiKey: 'test-key', fetch: fakeFetch as typeof fetch, maxRetries: 0 });
    const events = await collect(new AnthropicModel({ client }).step(request('Where is order A1001?'), new AbortController().signal));

    expect(events[0]).toEqual({ type: 'text', text: 'Let me check. ' });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      stopReason: 'tool_use',
      message: { text: 'Let me check. ', toolCalls: [{ id: 'toolu_9', name: 'lookup_order', input: { orderId: 'A1001' } }] },
    });
    expect(sent?.body).toMatchObject({
      model: 'claude-opus-5-5',
      stream: true,
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
    });
    expect(sent?.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
  });

  it('never returns tool calls from a refused message', async () => {
    const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const body = [
      sse('message_start', {
        message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } },
      }),
      sse('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_x', name: 'lookup_order', input: {} } }),
      sse('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"orderId":"A1' } }),
      sse('content_block_stop', { index: 0 }),
      sse('message_delta', { delta: { stop_reason: 'refusal', stop_sequence: null }, usage: { output_tokens: 3 } }),
      sse('message_stop', {}),
    ].join('');
    const fakeFetch = async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const client = new Anthropic({ apiKey: 'test-key', fetch: fakeFetch as unknown as typeof fetch, maxRetries: 0 });
    const events = await collect(new AnthropicModel({ client }).step(request('x'), new AbortController().signal));
    const done = events.at(-1);
    expect(done).toMatchObject({ type: 'done', stopReason: 'refusal', message: { toolCalls: [] } });
    expect(done?.type === 'done' && (done.message.native?.content as unknown[]).length).toBe(0);
  });
});
