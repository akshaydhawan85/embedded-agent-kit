import type { AgentEvent, CreateSessionResponse, PageContext, RejectReason, UiAction } from '@embedded-agent-kit/protocol';
import { type KeyboardEvent, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { type AllowRule, type BridgeResult, PageBridge } from '../bridge.js';
import { chatReducer, initialChatState } from '../chat-state.js';
import { AgentClient } from '../client.js';

/** What the custom element provides to the React tree. */
export interface ChatHost {
  endpoint: string;
  appId: string;
  heading: string;
  startOpen: boolean;
  geometry: 'strict' | 'skip';
  getToken(): string | Promise<string>;
  rules(): AllowRule[];
  navigate?: (url: URL) => void;
  extraPageContext(): Partial<PageContext>;
  fetch?: typeof fetch;
  highlight(element: HTMLElement): void;
  emit(name: string, detail: unknown): void;
}

interface PendingConfirm {
  id: string;
  label: string;
  reason?: string;
  resolve: (approved: boolean) => void;
}

const REASON_TEXT: Record<RejectReason, string> = {
  page_actions_disabled: 'page actions are off',
  kind_not_allowed: 'that action is not allowed here',
  not_allowlisted: 'this page does not allow it',
  not_found: 'it is not on the page',
  not_unique: 'more than one element matched',
  hidden: 'it is not visible',
  disabled: 'it is disabled',
  read_only: 'the field is read-only',
  type_mismatch: 'the value does not fit the field',
  unsafe_field: 'that field is protected',
  cross_origin: 'the link leaves this site',
  declined: 'you declined',
  invalid_action: 'the request was malformed',
};

const VERB: Record<UiAction['kind'], [string, string]> = {
  navigate: ['Opened', 'open'],
  highlight: ['Highlighted', 'highlight'],
  fill: ['Filled', 'fill'],
  click: ['Clicked', 'click'],
};

/** Let the host re-render after a navigation before the next action is checked. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(resolve, 0));
    else setTimeout(resolve, 16);
  });
}

let counter = 0;
const localId = () => `local-${++counter}`;

export function ChatPanel({ host }: { host: ChatHost }) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [open, setOpen] = useState(host.startOpen);
  const [draft, setDraft] = useState('');
  const [confirms, setConfirms] = useState<PendingConfirm[]>([]);
  const session = useRef<CreateSessionResponse | null>(null);
  const reading = useRef<AbortController | null>(null);
  const handled = useRef(new Set<string>());
  const labels = useRef(new Map<string, string>());
  const log = useRef<HTMLDivElement | null>(null);

  const client = useMemo(
    () =>
      new AgentClient({
        endpoint: host.endpoint,
        appId: host.appId,
        getToken: () => host.getToken(),
        ...(host.fetch ? { fetch: host.fetch } : {}),
        onConnection: (connection) => dispatch({ type: 'connection', state: connection }),
      }),
    [host],
  );

  const bridge = useMemo(
    () =>
      new PageBridge({
        rules: () => host.rules(),
        scope: () => session.current?.scope.pageActions ?? { enabled: false, kinds: [] },
        confirm: ({ action, label }) =>
          new Promise<boolean>((resolve) => {
            setOpen(true);
            setConfirms((list) => [
              ...list,
              { id: action.actionId, label, ...(action.reason ? { reason: action.reason } : {}), resolve },
            ]);
          }),
        ...(host.navigate ? { navigate: (url: URL) => host.navigate!(url) } : {}),
        highlight: (element) => host.highlight(element),
        geometry: host.geometry,
      }),
    [host],
  );

  useEffect(() => {
    log.current?.scrollTo?.({ top: log.current.scrollHeight });
  }, [state.messages, confirms]);

  useEffect(() => () => reading.current?.abort(), []);

  const pageContext = (): PageContext => {
    const scope = session.current?.scope.pageActions;
    const kinds = scope?.enabled ? scope.kinds : [];
    return {
      url: location.href,
      title: document.title.slice(0, 200),
      route: (location.hash || location.pathname).slice(0, 200),
      targets: kinds.length ? bridge.declaredTargets(kinds) : [],
      ...host.extraPageContext(),
    };
  };

  const describe = (result: BridgeResult, action: UiAction) => {
    const target = labels.current.get(action.targetId) ?? action.targetId;
    const [done, verb] = VERB[action.kind];
    return result.outcome === 'executed'
      ? { text: `${done} “${target}”`, tone: 'success' as const }
      : { text: `Couldn't ${verb} “${target}”: ${REASON_TEXT[result.reason]}.`, tone: 'warn' as const };
  };

  const runAction = async (sessionId: string, event: Extract<AgentEvent, { type: 'ui_action' }>) => {
    const { action } = event;
    labels.current.set(
      action.targetId,
      bridge.declaredTargets().find((target) => target.id === action.targetId)?.label ?? action.targetId,
    );
    const result = await bridge.execute(action);
    handled.current.add(result.actionId);
    const { text, tone } = describe(result, action);
    dispatch({ type: 'notice', id: localId(), text, tone });
    host.emit('agent-action', { ...result, kind: action.kind, targetId: action.targetId });
    client
      .reportAction(sessionId, event.turnId, {
        actionId: result.actionId,
        outcome: result.outcome,
        ...(result.outcome === 'rejected' ? { reason: result.reason } : {}),
      })
      .catch(() => undefined);
    if (action.kind === 'navigate' && result.outcome === 'executed') await settle();
  };

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || state.busy) return;
    setDraft('');
    dispatch({ type: 'user', id: localId(), text: message });
    const controller = new AbortController();
    reading.current = controller;
    let actions = Promise.resolve();
    try {
      session.current ??= await client.createSession();
      const sessionId = session.current.sessionId;
      for await (const event of client.sendMessage(sessionId, message, { pageContext: pageContext(), signal: controller.signal })) {
        dispatch({ type: 'event', event });
        if (event.type === 'ui_action') {
          actions = actions.then(() => runAction(sessionId, event)).catch(() => undefined);
        } else if (event.type === 'ui_action_result' && event.outcome === 'rejected' && !handled.current.has(event.actionId)) {
          // Refused by the server before it reached the page.
          handled.current.add(event.actionId);
          dispatch({ type: 'notice', id: localId(), text: `An action was refused: ${REASON_TEXT[event.reason ?? 'invalid_action']}.`, tone: 'warn' });
        }
      }
      await actions;
    } catch (error) {
      if (!controller.signal.aborted) {
        dispatch({ type: 'notice', id: localId(), text: (error as Error).message || 'Connection failed.', tone: 'error' });
      }
    } finally {
      dispatch({ type: 'idle' });
      if (reading.current === controller) reading.current = null;
    }
  };

  const stop = async () => {
    if (session.current && state.turnId) await client.cancel(session.current.sessionId, state.turnId).catch(() => undefined);
  };

  const answer = (confirm: PendingConfirm, approved: boolean) => {
    setConfirms((list) => list.filter((item) => item !== confirm));
    confirm.resolve(approved);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send(draft);
    }
  };

  if (!open) {
    return (
      <button type="button" className="launcher" aria-label={`Open ${host.heading}`} onClick={() => setOpen(true)}>
        ?
      </button>
    );
  }

  const statusText =
    state.connection === 'reconnecting' ? 'Reconnecting…' : state.connection === 'connecting' ? 'Connecting…' : state.busy ? 'Replying…' : 'Online';

  return (
    <section className="panel" aria-label={host.heading}>
      <header className="header">
        <span className="title">{host.heading}</span>
        <span className="status" role="status">
          <span className={`dot ${state.connection}`} />
          {statusText}
        </span>
        <button type="button" className="icon-button" aria-label="Close" onClick={() => setOpen(false)}>
          ×
        </button>
      </header>
      <div className="log" ref={log} aria-live="polite">
        {state.messages.length === 0 && <p className="empty">Ask about an order, a refund, or where to find something on this page.</p>}
        {state.messages.map((message) => {
          if (message.role === 'notice') {
            return (
              <div key={message.id} className={`notice ${message.tone}`}>
                {message.text}
              </div>
            );
          }
          if (message.role === 'user') {
            return (
              <div key={message.id} className="bubble user">
                {message.text}
              </div>
            );
          }
          if (!message.text && message.tools.length === 0 && !message.streaming) return null;
          return (
            <div key={message.id} className={`bubble assistant${message.streaming ? ' streaming' : ''}`} data-turn={message.id}>
              {message.tools.length > 0 && (
                <div className="tools">
                  {message.tools.map((tool) => (
                    <span key={tool.activityId} className={`chip ${tool.status}`}>
                      {tool.status === 'started' ? `${tool.label}…` : tool.status === 'failed' ? `${tool.label} failed` : `${tool.label} ✓`}
                    </span>
                  ))}
                </div>
              )}
              {message.text}
            </div>
          );
        })}
      </div>
      {confirms.map((confirm) => (
        <div key={confirm.id} className="confirm" role="alertdialog" aria-label="Confirm action">
          <p>
            The assistant wants to click <strong>“{confirm.label}”</strong>.
          </p>
          {confirm.reason && <p className="why">{confirm.reason}</p>}
          <div className="row">
            <button type="button" className="btn primary" onClick={() => answer(confirm, true)}>
              Allow
            </button>
            <button type="button" className="btn" onClick={() => answer(confirm, false)}>
              Don't allow
            </button>
          </div>
        </div>
      ))}
      {state.suggestions.length > 0 && !state.busy && (
        <div className="suggestions">
          {state.suggestions.map((suggestion) => (
            <button key={suggestion} type="button" className="suggestion" onClick={() => void send(suggestion)}>
              {suggestion}
            </button>
          ))}
        </div>
      )}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          void send(draft);
        }}
      >
        <textarea
          aria-label="Message"
          placeholder="Ask a question…"
          value={draft}
          maxLength={4000}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {state.busy ? (
          <button type="button" className="send stop" onClick={() => void stop()}>
            Stop
          </button>
        ) : (
          <button type="submit" className="send" disabled={!draft.trim()}>
            Send
          </button>
        )}
      </form>
    </section>
  );
}
