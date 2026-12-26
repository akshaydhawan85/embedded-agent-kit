import Anthropic from '@anthropic-ai/sdk';
import type {
  AssistantEntry,
  ModelPort,
  ModelStepEvent,
  ModelStepRequest,
  ModelToolSpec,
  StopReason,
  ToolCall,
  TranscriptEntry,
} from './port.js';

/**
 * Claude adapter, using the official SDK with streaming.
 *
 * Choices, and why:
 * - The turn runner owns the tool loop, so this is one streamed request per
 *   model step (the "manual loop" shape), not the SDK tool runner.
 * - Assistant turns are replayed with their content blocks unchanged
 *   (`native`), and the system prompt and tool list are frozen per session,
 *   so history is append-only: thinking blocks stay valid and the prompt
 *   cache keeps hitting. `prefix_mismatch_behavior: "drop_block"` makes a
 *   stray mismatch degrade (the block is dropped) instead of failing a turn.
 * - Server-side fallbacks (`fallbacks: "default"`) are on: if the model
 *   declines a request for policy reasons, the API retries it on a
 *   server-chosen fallback model inside the same call.
 * - Tools use `eager_input_streaming`. Inputs are validated against their
 *   zod schema by the turn runner before anything runs, and tools run only
 *   when `stop_reason` is `tool_use`.
 * - Effort is set explicitly (the default for this model is `medium`).
 */

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-5';
const BETAS: Anthropic.Beta.AnthropicBeta[] = ['server-side-fallback-2026-07-01', 'thinking-binding-controls-2026-08-01'];

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;

export interface AnthropicModelOptions {
  /** Defaults to `new Anthropic()`, which reads ANTHROPIC_API_KEY. */
  client?: Anthropic;
  model?: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  maxTokens?: number;
  /** Server-side refusal fallbacks. On by default. */
  fallbacks?: boolean;
}

export function toAnthropicTools(tools: ModelToolSpec[]): Anthropic.Beta.BetaTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: { type: 'object', ...tool.inputSchema } as Anthropic.Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  }));
}

function isEmptyAssistant(entry: AssistantEntry): boolean {
  if (entry.native?.provider === 'anthropic') {
    return !Array.isArray(entry.native.content) || entry.native.content.length === 0;
  }
  return entry.text.trim() === '' && entry.toolCalls.length === 0;
}

/**
 * Map the neutral transcript to Messages API params. Page context and
 * observations go in as their own text blocks ahead of the user's words;
 * they are already wrapped and escaped as data blocks.
 */
export function toAnthropicMessages(transcript: TranscriptEntry[]): MessageParam[] {
  const out: MessageParam[] = [];
  const push = (role: 'user' | 'assistant', content: ContentBlockParam[]) => {
    const previous = out[out.length - 1];
    if (previous && previous.role === role && Array.isArray(previous.content)) {
      previous.content.push(...content);
    } else {
      out.push({ role, content });
    }
  };

  for (const entry of transcript) {
    if (entry.role === 'user') {
      const content: ContentBlockParam[] = [];
      if (entry.pageContext) content.push({ type: 'text', text: entry.pageContext });
      if (entry.observations) content.push({ type: 'text', text: entry.observations });
      content.push({ type: 'text', text: entry.text });
      push('user', content);
    } else if (entry.role === 'assistant') {
      if (isEmptyAssistant(entry)) continue;
      if (entry.native?.provider === 'anthropic') {
        push('assistant', entry.native.content as ContentBlockParam[]);
        continue;
      }
      const content: ContentBlockParam[] = [];
      if (entry.text.trim()) content.push({ type: 'text', text: entry.text });
      for (const call of entry.toolCalls) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input as Record<string, unknown> });
      }
      push('assistant', content);
    } else {
      push(
        'user',
        entry.results.map((result) => ({
          type: 'tool_result' as const,
          tool_use_id: result.callId,
          content: result.content,
          is_error: result.isError,
        })),
      );
    }
  }
  return out;
}

function mapStopReason(reason: string | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

export class AnthropicModel implements ModelPort {
  readonly id: string;
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: NonNullable<AnthropicModelOptions['effort']>;
  private readonly maxTokens: number;
  private readonly fallbacks: boolean;

  constructor(options: AnthropicModelOptions = {}) {
    this.client = options.client ?? new Anthropic();
    this.model = options.model ?? DEFAULT_ANTHROPIC_MODEL;
    this.effort = options.effort ?? 'medium';
    this.maxTokens = options.maxTokens ?? 16000;
    this.fallbacks = options.fallbacks ?? true;
    this.id = `anthropic:${this.model}`;
  }

  async *step(request: ModelStepRequest, signal: AbortSignal): AsyncIterable<ModelStepEvent> {
    for (let attempt = 0; ; attempt++) {
      let streamedText = false;
      try {
        const stream = this.client.beta.messages.stream(
          {
            model: this.model,
            max_tokens: this.maxTokens,
            system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
            tools: toAnthropicTools(request.tools),
            messages: toAnthropicMessages(request.transcript),
            thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
            output_config: { effort: this.effort },
            betas: BETAS,
            ...(this.fallbacks ? { fallbacks: 'default' as const } : {}),
          },
          { signal },
        );
        for await (const event of stream) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            streamedText = true;
            yield { type: 'text', text: event.delta.text };
          }
        }
        const message = await stream.finalMessage();
        yield { type: 'done', ...this.toEntry(message) };
        return;
      } catch (error) {
        // Typed API errors (auth, rate limit, overload after SDK retries) and
        // aborts propagate. A tool input that could not be parsed, or a
        // connection dropped mid-stream, is re-issued once, but only if no
        // text reached the user yet: re-sending would duplicate it.
        if (signal.aborted || error instanceof Anthropic.APIError || streamedText || attempt >= 1) throw error;
      }
    }
  }

  private toEntry(message: Anthropic.Beta.BetaMessage): { message: AssistantEntry; stopReason: StopReason } {
    const stopReason = mapStopReason(message.stop_reason);
    const text = message.content
      .filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
    const toolUses = message.content.filter(
      (block): block is Anthropic.Beta.BetaToolUseBlock => block.type === 'tool_use',
    );
    // Run tools only on a clean tool_use stop. On any other stop (refusal,
    // max_tokens, or end_turn after a fallback) a call may be truncated or
    // belong to the model that declined, so it is dropped, together with its
    // block, so the replayed history has no unanswered tool_use.
    const runTools = stopReason === 'tool_use';
    const toolCalls: ToolCall[] = runTools
      ? toolUses.map((block) => ({ id: block.id, name: block.name, input: block.input }))
      : [];
    const content = runTools ? message.content : message.content.filter((block) => block.type !== 'tool_use');
    return {
      message: { role: 'assistant', text, toolCalls, native: { provider: 'anthropic', content } },
      stopReason,
    };
  }
}
