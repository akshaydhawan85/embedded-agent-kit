import { AnthropicModel, DEFAULT_ANTHROPIC_MODEL } from './anthropic.js';
import { MockModel } from './mock.js';
import type { ModelPort } from './port.js';

export * from './port.js';
export { AnthropicModel, DEFAULT_ANTHROPIC_MODEL, toAnthropicMessages, toAnthropicTools } from './anthropic.js';
export { MockModel, chunkText } from './mock.js';

/**
 * Pick the model from the environment. The mock is the default; the Claude
 * adapter is used only when ANTHROPIC_API_KEY is set (and AGENT_MODEL is not
 * forced to `mock`).
 */
export function createModelFromEnv(env: NodeJS.ProcessEnv = process.env): ModelPort {
  if (env.AGENT_MODEL === 'mock' || !env.ANTHROPIC_API_KEY) {
    const delay = env.MOCK_CHUNK_DELAY_MS ? Number(env.MOCK_CHUNK_DELAY_MS) : undefined;
    return new MockModel(delay !== undefined ? { chunkDelayMs: delay } : {});
  }
  const effort = env.ANTHROPIC_EFFORT as 'low' | 'medium' | 'high' | undefined;
  return new AnthropicModel({
    model: env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL,
    ...(effort ? { effort } : {}),
  });
}
