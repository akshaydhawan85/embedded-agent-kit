import { describe, expect, it } from 'vitest';
import {
  AGENT_EVENT_TYPES,
  type AgentEvent,
  AgentEvent as AgentEventSchema,
  encodeSse,
  encodeSseComment,
  negotiateProtocol,
  PageContext,
  parseAgentEvent,
  parseSemver,
  PostMessageRequest,
  PROTOCOL_VERSION,
  SseDecoder,
  UiAction,
  UiActionReport,
} from '../src/index.js';

const samples: AgentEvent[] = [
  { type: 'turn_start', turnId: 'turn_1', seq: 1, sessionId: 'sess_1' },
  { type: 'text_delta', turnId: 'turn_1', seq: 2, text: 'Hello, "world"\nnext line' },
  { type: 'tool_activity', turnId: 'turn_1', seq: 3, activityId: 'act_1', label: 'Looking up your order', status: 'started' },
  {
    type: 'ui_action',
    turnId: 'turn_1',
    seq: 4,
    action: { kind: 'fill', actionId: 'act_2', targetId: 'order-id', value: 'A1001', reason: 'Order number' },
  },
  { type: 'ui_action_result', turnId: 'turn_1', seq: 5, actionId: 'act_2', outcome: 'rejected', reason: 'hidden' },
  { type: 'suggestions', turnId: 'turn_1', seq: 6, items: ['Track another order'] },
  { type: 'error', turnId: 'turn_1', seq: 7, code: 'internal', message: 'Something failed', retryable: true },
  { type: 'turn_end', turnId: 'turn_1', seq: 8, status: 'completed' },
];

describe('AgentEvent over SSE', () => {
  it('covers every event type in the union', () => {
    expect(new Set(samples.map((event) => event.type))).toEqual(new Set(AGENT_EVENT_TYPES));
  });

  it.each(samples.map((event) => [event.type, event] as const))('round-trips %s', (_type, event) => {
    const decoder = new SseDecoder();
    const [message] = decoder.push(encodeSse(event));
    expect(message?.event).toBe(event.type);
    expect(message?.id).toBe(String(event.seq));
    const parsed = parseAgentEvent(message!.data);
    expect(parsed).toEqual({ ok: true, event });
  });

  it('decodes a stream split at arbitrary byte boundaries', () => {
    const wire = samples.map(encodeSse).join('') + encodeSseComment('ping');
    for (let cut = 1; cut < wire.length; cut += 7) {
      const decoder = new SseDecoder();
      const messages = [...decoder.push(wire.slice(0, cut)), ...decoder.push(wire.slice(cut))];
      expect(messages.map((m) => parseAgentEvent(m.data))).toEqual(samples.map((event) => ({ ok: true, event })));
    }
  });

  it('handles CRLF and bare CR line endings, including a CR split across chunks', () => {
    const decoder = new SseDecoder();
    const out = [
      ...decoder.push('event: a\r\ndata: one\r'),
      ...decoder.push('\n\r\nevent: b\rdata: two\r\r'),
    ];
    expect(out.map((m) => [m.event, m.data])).toEqual([
      ['a', 'one'],
      ['b', 'two'],
    ]);
  });

  it('joins multi-line data, ignores comments and keeps the last id', () => {
    const decoder = new SseDecoder();
    const out = decoder.push(': heartbeat\nid: 7\ndata: first\ndata:second\n\n: another\n\n');
    expect(out).toEqual([{ event: 'message', data: 'first\nsecond', id: '7' }]);
    expect(decoder.lastEventId).toBe('7');
  });

  it('drops a trailing message that never got its blank line', () => {
    const decoder = new SseDecoder();
    expect(decoder.push('data: incomplete\n')).toEqual([]);
  });

  it('reports unknown event types separately so clients can skip them', () => {
    expect(parseAgentEvent(JSON.stringify({ type: 'future_thing', turnId: 't', seq: 1 }))).toMatchObject({
      ok: false,
      reason: 'unknown_type',
    });
    expect(parseAgentEvent('{not json')).toMatchObject({ ok: false, reason: 'invalid_json' });
  });

  it.each([0, -1, 1.5])('rejects seq %s', (seq) => {
    expect(AgentEventSchema.safeParse({ type: 'text_delta', turnId: 't', seq, text: 'x' }).success).toBe(false);
  });
});

describe('request schemas', () => {
  it('requires a value for fill and rejects unknown action kinds', () => {
    expect(UiAction.safeParse({ kind: 'fill', actionId: 'a', targetId: 'x' }).success).toBe(false);
    expect(UiAction.safeParse({ kind: 'submit', actionId: 'a', targetId: 'x' }).success).toBe(false);
    expect(UiAction.safeParse({ kind: 'click', actionId: 'a', targetId: 'refund-submit' }).success).toBe(true);
  });

  it('rejects target ids that could be CSS selectors', () => {
    expect(UiAction.safeParse({ kind: 'click', actionId: 'a', targetId: 'x"] , body' }).success).toBe(false);
  });

  it('trims message text and rejects empty or oversized messages', () => {
    expect(PostMessageRequest.parse({ text: '  hi  ' }).text).toBe('hi');
    expect(PostMessageRequest.safeParse({ text: '   ' }).success).toBe(false);
    expect(PostMessageRequest.safeParse({ text: 'x'.repeat(4001) }).success).toBe(false);
  });

  it('caps page context fields', () => {
    const fields = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`f${i}`, 'v']));
    expect(PageContext.safeParse({ fields }).success).toBe(false);
  });

  it('requires a reason when a page action is rejected', () => {
    expect(UiActionReport.safeParse({ actionId: 'a', outcome: 'rejected' }).success).toBe(false);
    expect(UiActionReport.safeParse({ actionId: 'a', outcome: 'rejected', reason: 'hidden' }).success).toBe(true);
  });
});

describe('protocol version negotiation', () => {
  it('accepts the same major version, whatever the minor and patch', () => {
    expect(negotiateProtocol('1.0.0', '1.4.2').ok).toBe(true);
    expect(negotiateProtocol('1.9.0', '1.0.0').ok).toBe(true);
    expect(negotiateProtocol(PROTOCOL_VERSION).ok).toBe(true);
  });

  it('refuses a different major version as incompatible_protocol', () => {
    expect(negotiateProtocol('2.0.0', '1.3.0')).toMatchObject({ ok: false, code: 'incompatible_protocol' });
    expect(negotiateProtocol('0.9.0', '1.0.0')).toMatchObject({ ok: false, code: 'incompatible_protocol' });
  });

  it.each([undefined, '', 'one', '1.0', '01.0.0', '1.0.0.0'])('treats %j as invalid', (value) => {
    expect(negotiateProtocol(value as string | undefined)).toMatchObject({ ok: false, code: 'invalid_protocol_version' });
  });

  it('parses prerelease tags', () => {
    expect(parseSemver('1.2.3-rc.1')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: 'rc.1' });
  });
});
