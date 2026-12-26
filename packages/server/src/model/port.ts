/**
 * The model port. The turn runner owns the tool loop; an adapter only turns
 * one transcript into one streamed assistant message.
 *
 * The transcript is provider-neutral, with one escape hatch: an assistant
 * entry may carry `native`, the provider's own content blocks exactly as
 * returned. Adapters send `native` back unchanged when it is theirs, which
 * keeps provider features that depend on byte-identical history working
 * (thinking blocks, prompt caching).
 */

export interface ModelToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  inputSchema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResult {
  callId: string;
  content: string;
  isError: boolean;
}

export interface UserEntry {
  role: 'user';
  text: string;
  /** Rendered `<page_context>` data block, fixed when the turn started. */
  pageContext?: string;
  /** Rendered `<observations>` data block (outcomes of earlier page actions). */
  observations?: string;
}

export interface AssistantEntry {
  role: 'assistant';
  text: string;
  toolCalls: ToolCall[];
  native?: { provider: string; content: unknown };
}

export interface ToolResultsEntry {
  role: 'tool_results';
  results: ToolResult[];
}

export type TranscriptEntry = UserEntry | AssistantEntry | ToolResultsEntry;

export interface ModelStepRequest {
  system: string;
  tools: ModelToolSpec[];
  transcript: TranscriptEntry[];
}

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export type ModelStepEvent =
  | { type: 'text'; text: string }
  | { type: 'done'; message: AssistantEntry; stopReason: StopReason };

export interface ModelPort {
  readonly id: string;
  /** Stream one assistant message. Must stop promptly when `signal` aborts. */
  step(request: ModelStepRequest, signal: AbortSignal): AsyncIterable<ModelStepEvent>;
}
