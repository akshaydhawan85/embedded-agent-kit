import { z } from 'zod';

export interface ToolContext {
  userId: string;
  sessionId: string;
  appId: string;
  signal: AbortSignal;
}

/**
 * A server-side tool the host app provides (order lookup, policy search...).
 * `label` is the only thing the browser ever sees about it.
 */
export interface ServerTool<I = unknown> {
  name: string;
  label: string;
  description: string;
  input: z.ZodType<I>;
  run(input: I, ctx: ToolContext): Promise<unknown>;
  timeoutMs?: number;
}

export function defineTool<I>(tool: ServerTool<I>): ServerTool<I> {
  return tool;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ServerTool<unknown>>();

  constructor(tools: ServerTool<any>[] = []) {
    for (const tool of tools) this.register(tool);
  }

  register(tool: ServerTool<any>): void {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name)) throw new Error(`invalid tool name: ${tool.name}`);
    if (tool.name === PAGE_ACTION_TOOL || tool.name === SUGGEST_TOOL) {
      throw new Error(`tool name is reserved: ${tool.name}`);
    }
    this.tools.set(tool.name, tool as ServerTool<unknown>);
  }

  get(name: string): ServerTool<unknown> | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }
}

/** Built-in pseudo-tool through which the model proposes page actions. */
export const PAGE_ACTION_TOOL = 'propose_page_action';
/** Built-in pseudo-tool through which the model offers reply suggestions. */
export const SUGGEST_TOOL = 'suggest_replies';

export const PageActionInput = z.object({
  kind: z.enum(['navigate', 'highlight', 'fill', 'click']),
  targetId: z.string().min(1).max(128),
  value: z.string().max(2000).optional(),
  reason: z.string().max(280).optional(),
});
export type PageActionInput = z.infer<typeof PageActionInput>;

export const SuggestInput = z.object({
  items: z.array(z.string().min(1).max(120)).min(1).max(4),
});

export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}
