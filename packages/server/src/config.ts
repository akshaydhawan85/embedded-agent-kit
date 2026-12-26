import { Id, UiActionKind } from '@embedded-agent-kit/protocol';
import { z } from 'zod';

/**
 * One host application that embeds the agent. Everything a session is
 * allowed to do comes from here, and it is copied into the session when the
 * session starts.
 */
export const HostAppConfig = z.object({
  appId: Id,
  name: z.string().min(1).max(80),
  /** Exact browser origins allowed to call the API (scheme://host[:port]). */
  allowedOrigins: z.array(z.string().regex(/^https?:\/\/[^/\s]+$/, 'origin must be scheme://host[:port]')),
  /** Server tool names this app's sessions may use. */
  allowedTools: z.array(z.string().min(1).max(64)).default([]),
  pageActions: z
    .object({
      enabled: z.boolean(),
      kinds: z.array(UiActionKind).default([]),
    })
    .default({ enabled: false, kinds: [] }),
  /** Trusted, operator-written guidance appended to the system prompt. */
  instructions: z.string().max(4000).optional(),
  limits: z
    .object({
      messagesPerMinute: z.number().int().positive().optional(),
      maxConcurrentTurnsPerUser: z.number().int().positive().optional(),
    })
    .default({}),
});
export type HostAppConfig = z.infer<typeof HostAppConfig>;
export type HostAppConfigInput = z.input<typeof HostAppConfig>;

/**
 * Registry of host apps. Config can change while the server runs (an admin
 * edits an app); running sessions keep the scope they started with.
 */
export class AppRegistry {
  private readonly apps = new Map<string, HostAppConfig>();

  constructor(apps: HostAppConfigInput[] = []) {
    for (const app of apps) this.upsert(app);
  }

  upsert(input: HostAppConfigInput): HostAppConfig {
    const app = HostAppConfig.parse(input);
    this.apps.set(app.appId, app);
    return app;
  }

  remove(appId: string): void {
    this.apps.delete(appId);
  }

  get(appId: string): HostAppConfig | undefined {
    return this.apps.get(appId);
  }

  list(): HostAppConfig[] {
    return [...this.apps.values()];
  }
}
