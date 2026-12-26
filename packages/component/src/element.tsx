import type { PageContext } from '@embedded-agent-kit/protocol';
import { createRoot, type Root } from 'react-dom/client';
import type { AllowRule } from './bridge.js';
import { type ChatHost, ChatPanel } from './ui/ChatPanel.js';
import { styles } from './ui/styles.js';

/**
 * `<agent-chat endpoint="/agent" app-id="support-portal">`
 *
 * Attributes: endpoint, app-id, token (dev only; prefer `tokenProvider`),
 * heading, open, inline.
 * Properties: `allow(rules)`, `tokenProvider`, `navigateHandler`,
 * `pageContextProvider`.
 * Events: `agent-action` (detail: the outcome of every page action).
 */
export class AgentChatElement extends HTMLElement {
  static observedAttributes = ['endpoint', 'app-id', 'token', 'heading', 'open'];

  /** Returns a short-lived token for the signed-in user. */
  tokenProvider?: () => string | Promise<string>;
  /** SPA navigation hook. Without it, navigate uses `location.assign`. */
  navigateHandler?: (url: URL) => void;
  /** Extra page context, for example field values the host chooses to share. */
  pageContextProvider?: () => Partial<PageContext>;
  /** For tests. */
  fetchImpl?: typeof fetch;
  geometry: 'strict' | 'skip' = 'strict';

  private rules: AllowRule[] = [];
  private root: Root | undefined;
  private mount: HTMLDivElement | undefined;
  private host: ChatHost | undefined;

  /** Declare which page elements the agent may act on, and how. */
  allow(rules: AllowRule[]): void {
    this.rules = rules.map((rule) => ({ ...rule, actions: [...rule.actions] }));
  }

  connectedCallback(): void {
    if (!this.shadowRoot) {
      const shadow = this.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = styles;
      this.mount = document.createElement('div');
      this.mount.className = 'eak-root';
      shadow.append(style, this.mount);
    }
    this.root ??= createRoot(this.mount!);
    this.render();
  }

  disconnectedCallback(): void {
    this.root?.unmount();
    this.root = undefined;
    this.host = undefined;
  }

  attributeChangedCallback(name: string): void {
    // A different server or app needs a fresh client and session.
    if (name === 'endpoint' || name === 'app-id') this.host = undefined;
    this.render();
  }

  private chatHost(): ChatHost {
    this.host ??= {
      endpoint: this.getAttribute('endpoint') ?? '',
      appId: this.getAttribute('app-id') ?? '',
      heading: this.getAttribute('heading') ?? 'Assistant',
      startOpen: this.hasAttribute('open'),
      geometry: this.geometry,
      getToken: () => this.tokenProvider?.() ?? this.getAttribute('token') ?? '',
      rules: () => this.rules,
      // Read at call time: hosts often set the handler after the element connects.
      navigate: (url: URL) => (this.navigateHandler ? this.navigateHandler(url) : window.location.assign(url.href)),
      extraPageContext: () => this.pageContextProvider?.() ?? {},
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      highlight: (element) => this.highlight(element),
      emit: (name, detail) => this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true })),
    };
    return this.host;
  }

  private render(): void {
    if (!this.root || !this.isConnected) return;
    const host = this.chatHost();
    this.root.render(<ChatPanel key={`${host.endpoint}|${host.appId}`} host={host} />);
  }

  /** Draw a ring over a host element, from inside our shadow root. */
  private highlight(element: HTMLElement): void {
    const shadow = this.shadowRoot;
    if (!shadow) return;
    const box = element.getBoundingClientRect();
    const ring = document.createElement('div');
    ring.className = 'highlight';
    Object.assign(ring.style, {
      left: `${box.left - 6}px`,
      top: `${box.top - 6}px`,
      width: `${box.width + 12}px`,
      height: `${box.height + 12}px`,
    });
    shadow.append(ring);
    setTimeout(() => {
      ring.style.opacity = '0';
      setTimeout(() => ring.remove(), 400);
    }, 2200);
  }
}

export function defineAgentChat(tagName = 'agent-chat'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, class extends AgentChatElement {});
  }
}
