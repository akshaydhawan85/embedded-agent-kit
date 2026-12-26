import { defineAgentChat } from './element.js';

export { type AllowRule, type BridgeOptions, type BridgeResult, checkFieldValue, type ConfirmRequest, PageBridge, roleOf } from './bridge.js';
export { type ChatMessage, chatReducer, type ChatState, initialChatState } from './chat-state.js';
export { AgentApiError, AgentClient, type AgentClientOptions, type ConnectionState, readEventStream } from './client.js';
export { AgentChatElement, defineAgentChat } from './element.js';

// Importing the package registers <agent-chat>.
defineAgentChat();
