import type { AgentEvent } from '@embedded-agent-kit/protocol';
import { describe, expect, it } from 'vitest';
import { chatReducer, initialChatState } from '../src/chat-state.js';

const t = 'turn_1';

describe('chat reducer', () => {
  it('builds one assistant message per turn from deltas and tool activity', () => {
    let state = chatReducer(initialChatState, { type: 'user', id: 'u1', text: 'Where is A1001?' });
    expect(state.busy).toBe(true);
    for (const event of [
      { type: 'turn_start', turnId: t, seq: 1, sessionId: 's' },
      { type: 'tool_activity', turnId: t, seq: 2, activityId: 'x', label: 'Looking up order', status: 'started' },
      { type: 'tool_activity', turnId: t, seq: 3, activityId: 'x', label: 'Looking up order', status: 'completed' },
      { type: 'text_delta', turnId: t, seq: 4, text: 'It has ' },
      { type: 'text_delta', turnId: t, seq: 5, text: 'shipped.' },
      { type: 'suggestions', turnId: t, seq: 6, items: ['Track it'] },
      { type: 'turn_end', turnId: t, seq: 7, status: 'completed' },
    ] satisfies AgentEvent[]) {
      state = chatReducer(state, { type: 'event', event });
    }
    expect(state.messages).toEqual([
      { id: 'u1', role: 'user', text: 'Where is A1001?' },
      {
        id: t,
        role: 'assistant',
        text: 'It has shipped.',
        streaming: false,
        tools: [{ activityId: 'x', label: 'Looking up order', status: 'completed' }],
      },
    ]);
    expect(state.suggestions).toEqual(['Track it']);
    expect(state.busy).toBe(false);
  });

  it('adds a notice for turns that did not complete', () => {
    const state = chatReducer(initialChatState, {
      type: 'event',
      event: { type: 'turn_end', turnId: t, seq: 2, status: 'cancelled', reason: 'user' },
    });
    expect(state.messages.at(-1)).toEqual({ id: `${t}:end`, role: 'notice', text: 'Stopped.', tone: 'info' });
  });
});
