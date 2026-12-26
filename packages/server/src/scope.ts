import type { SessionScope, UiActionKind } from '@embedded-agent-kit/protocol';
import type { HostAppConfig } from './config.js';
import type { ToolRegistry } from './tools.js';

/**
 * Scope rules:
 * - A session's scope is computed once, at session start, and stored with
 *   the session. Later config changes never add to it.
 * - Revocations still apply: at execution time the effective scope is the
 *   frozen scope intersected with the app's current config. Narrowing is
 *   always safe; widening needs a new session.
 * - The model keeps seeing the frozen tool list (a stable prompt prefix);
 *   a revoked tool is refused when called.
 */
export function freezeScope(app: HostAppConfig, tools: ToolRegistry): SessionScope {
  const allowed = [...new Set(app.allowedTools)].filter((name) => tools.has(name)).sort();
  return {
    tools: allowed.map((name) => ({ name, label: tools.get(name)!.label })),
    pageActions: {
      enabled: app.pageActions.enabled,
      kinds: app.pageActions.enabled ? [...new Set(app.pageActions.kinds)].sort() : [],
    },
  };
}

export function effectiveScope(frozen: SessionScope, current: HostAppConfig | undefined): SessionScope {
  if (!current) return { tools: [], pageActions: { enabled: false, kinds: [] } };
  const currentTools = new Set(current.allowedTools);
  const currentKinds = new Set<UiActionKind>(current.pageActions.enabled ? current.pageActions.kinds : []);
  const kinds = frozen.pageActions.kinds.filter((kind) => currentKinds.has(kind));
  return {
    tools: frozen.tools.filter((tool) => currentTools.has(tool.name)),
    pageActions: {
      enabled: frozen.pageActions.enabled && current.pageActions.enabled && kinds.length > 0,
      kinds,
    },
  };
}

export function scopeAllowsTool(scope: SessionScope, name: string): boolean {
  return scope.tools.some((tool) => tool.name === name);
}
