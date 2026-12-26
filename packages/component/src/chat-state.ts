import type { AgentEvent } from '@embedded-agent-kit/protocol';
import type { ConnectionState } from './client.js';

export interface ToolChip {
  activityId: string;
  label: string;
  status: 'started' | 'completed' | 'failed';
}

export type ChatMessage =
  | { id: string; role: 'user'; text: string }
  | { id: string; role: 'assistant'; text: string; streaming: boolean; tools: ToolChip[] }
  | { id: string; role: 'notice'; text: string; tone: 'info' | 'success' | 'warn' | 'error' };

export interface ChatState {
  messages: ChatMessage[];
  suggestions: string[];
  busy: boolean;
  turnId?: string;
  connection: ConnectionState;
}

export const initialChatState: ChatState = { messages: [], suggestions: [], busy: false, connection: 'idle' };

export type ChatAction =
  | { type: 'user'; id: string; text: string }
  | { type: 'event'; event: AgentEvent }
  | { type: 'notice'; id: string; text: string; tone: 'info' | 'success' | 'warn' | 'error' }
  | { type: 'connection'; state: ConnectionState }
  | { type: 'idle' };

function updateAssistant(
  state: ChatState,
  turnId: string,
  update: (message: Extract<ChatMessage, { role: 'assistant' }>) => Extract<ChatMessage, { role: 'assistant' }>,
): ChatState {
  let found = false;
  const messages = state.messages.map((message) => {
    if (message.role === 'assistant' && message.id === turnId) {
      found = true;
      return update(message);
    }
    return message;
  });
  if (!found) messages.push(update({ id: turnId, role: 'assistant', text: '', streaming: true, tools: [] }));
  return { ...state, messages };
}

const END_NOTICES: Record<string, { text: string; tone: 'info' | 'warn' | 'error' } | undefined> = {
  cancelled: { text: 'Stopped.', tone: 'info' },
  aborted: { text: 'The reply was interrupted.', tone: 'warn' },
  failed: { text: 'Something went wrong. Please try again.', tone: 'error' },
};

/** Pure reducer from protocol events to what the chat shows. */
export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'user':
      return {
        ...state,
        busy: true,
        suggestions: [],
        messages: [...state.messages, { id: action.id, role: 'user', text: action.text }],
      };
    case 'notice':
      return { ...state, messages: [...state.messages, { id: action.id, role: 'notice', text: action.text, tone: action.tone }] };
    case 'connection':
      return { ...state, connection: action.state };
    case 'idle':
      return {
        ...state,
        busy: false,
        messages: state.messages.map((m) => (m.role === 'assistant' && m.streaming ? { ...m, streaming: false } : m)),
      };
    case 'event': {
      const event = action.event;
      switch (event.type) {
        case 'turn_start':
          return updateAssistant({ ...state, turnId: event.turnId, busy: true }, event.turnId, (m) => m);
        case 'text_delta':
          return updateAssistant(state, event.turnId, (m) => ({ ...m, text: m.text + event.text }));
        case 'tool_activity':
          return updateAssistant(state, event.turnId, (m) => {
            const chip: ToolChip = { activityId: event.activityId, label: event.label, status: event.status };
            const exists = m.tools.some((tool) => tool.activityId === event.activityId);
            return {
              ...m,
              tools: exists ? m.tools.map((tool) => (tool.activityId === event.activityId ? chip : tool)) : [...m.tools, chip],
            };
          });
        case 'suggestions':
          return { ...state, suggestions: event.items };
        case 'error':
          return {
            ...state,
            messages: [...state.messages, { id: `${event.turnId}:${event.seq}`, role: 'notice', text: event.message, tone: 'error' }],
          };
        case 'turn_end': {
          const next = updateAssistant({ ...state, busy: false }, event.turnId, (m) => ({ ...m, streaming: false }));
          const notice = END_NOTICES[event.status];
          return notice
            ? { ...next, messages: [...next.messages, { id: `${event.turnId}:end`, role: 'notice', ...notice }] }
            : next;
        }
        default:
          // ui_action and ui_action_result are handled by the page bridge.
          return state;
      }
    }
  }
}
