import { type AgentEvent, encodeSse } from '@embedded-agent-kit/protocol';
import { act } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentChatElement, defineAgentChat } from '../src/index.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => defineAgentChat());
afterEach(() => {
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

const flush = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

function sse(events: AgentEvent[]) {
  return new Response(events.map((event) => encodeSse(event)).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'x-turn-id': events[0]!.turnId },
  });
}

async function mount(fetchImpl: typeof fetch) {
  const element = document.createElement('agent-chat') as AgentChatElement;
  element.setAttribute('endpoint', 'http://agent.test');
  element.setAttribute('app-id', 'support-portal');
  element.setAttribute('token', 'dev-token');
  element.setAttribute('open', '');
  element.geometry = 'skip';
  element.fetchImpl = fetchImpl;
  await act(async () => {
    document.body.append(element);
  });
  return element;
}

async function send(element: AgentChatElement, text: string) {
  const shadow = element.shadowRoot!;
  const textarea = shadow.querySelector('textarea')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(textarea, text);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    shadow.querySelector<HTMLButtonElement>('button.send')!.click();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  await flush();
}

const session = {
  sessionId: 'ses_1',
  protocolVersion: '1.0.0',
  scope: { tools: ['lookup_order'], pageActions: { enabled: true, kinds: ['navigate', 'highlight', 'fill', 'click'] } },
};

describe('<agent-chat>', () => {
  it('renders inside an open shadow root that host styles cannot reach', async () => {
    const style = document.createElement('style');
    style.textContent = 'button { color: rgb(255, 0, 0) !important } .panel { display: none }';
    document.head.append(style);
    const element = await mount(vi.fn() as unknown as typeof fetch);
    const shadow = element.shadowRoot!;
    expect(shadow.mode).toBe('open');
    expect(shadow.querySelector('.panel')).not.toBeNull();
    expect(document.querySelector('.panel')).toBeNull();
    expect(shadow.querySelector('style')!.textContent).toContain(':host {\n  all: initial;');
    expect(getComputedStyle(shadow.querySelector('.panel')!).display).not.toBe('none');
  });

  it('streams a reply, runs allowed page actions and reports each outcome', async () => {
    document.body.innerHTML = `
      <input data-agent-id="refund-order-id" />
      <input type="password" data-agent-id="account-password" />`;
    const t = 'turn_1';
    const calls: Array<{ url: string; body?: string }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, ...(init?.body ? { body: String(init.body) } : {}) });
      if (url.endsWith('/sessions')) return new Response(JSON.stringify(session), { status: 201 });
      if (url.endsWith('/messages')) {
        return sse([
          { type: 'turn_start', turnId: t, seq: 1, sessionId: 'ses_1' },
          { type: 'text_delta', turnId: t, seq: 2, text: 'Filling in the form.' },
          { type: 'ui_action', turnId: t, seq: 3, action: { actionId: 'act_1', kind: 'fill', targetId: 'refund-order-id', value: 'A1002' } },
          { type: 'ui_action', turnId: t, seq: 4, action: { actionId: 'act_2', kind: 'fill', targetId: 'account-password', value: 'x' } },
          { type: 'suggestions', turnId: t, seq: 5, items: ['Submit it'] },
          { type: 'turn_end', turnId: t, seq: 6, status: 'completed' },
        ]);
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const element = await mount(fetchImpl);
    element.allow([
      { id: 'refund-order-id', actions: ['fill'] },
      { id: 'account-password', actions: ['fill'] },
    ]);
    const outcomes: unknown[] = [];
    document.addEventListener('agent-action', (event) => outcomes.push((event as CustomEvent).detail));

    await send(element, 'Start a refund for A1002');
    const shadow = element.shadowRoot!;
    expect(shadow.querySelector('.bubble.user')!.textContent).toBe('Start a refund for A1002');
    expect(shadow.querySelector('.bubble.assistant')!.textContent).toContain('Filling in the form.');
    expect(document.querySelector<HTMLInputElement>('[data-agent-id="refund-order-id"]')!.value).toBe('A1002');
    expect(document.querySelector<HTMLInputElement>('[data-agent-id="account-password"]')!.value).toBe('');
    expect(outcomes).toEqual([
      { actionId: 'act_1', outcome: 'executed', kind: 'fill', targetId: 'refund-order-id' },
      { actionId: 'act_2', outcome: 'rejected', reason: 'unsafe_field', detail: 'password field', kind: 'fill', targetId: 'account-password' },
    ]);
    const reports = calls.filter((call) => call.url.endsWith('/ui-results')).map((call) => JSON.parse(call.body!));
    expect(reports).toEqual([
      { actionId: 'act_1', outcome: 'executed' },
      { actionId: 'act_2', outcome: 'rejected', reason: 'unsafe_field' },
    ]);
    expect([...shadow.querySelectorAll('.notice')].map((node) => node.textContent)).toEqual([
      'Filled “refund-order-id”',
      "Couldn't fill “account-password”: that field is protected.",
    ]);
    expect(shadow.querySelector('.suggestion')!.textContent).toBe('Submit it');

    const post = calls.find((call) => call.url.endsWith('/messages'))!;
    const sent = JSON.parse(post.body!);
    expect(sent.pageContext.targets.map((target: { id: string }) => target.id)).toEqual(['refund-order-id']);
  });

  it('shows a confirmation card before a submit click and reports a decline', async () => {
    document.body.innerHTML = `<form><button type="submit" data-agent-id="refund-submit">Submit refund</button></form>`;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    document.querySelector('form')!.addEventListener('submit', submitted);
    const t = 'turn_2';
    const reports: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/sessions')) return new Response(JSON.stringify(session), { status: 201 });
      if (url.endsWith('/messages')) {
        return sse([
          { type: 'turn_start', turnId: t, seq: 1, sessionId: 'ses_1' },
          { type: 'ui_action', turnId: t, seq: 2, action: { actionId: 'act_9', kind: 'click', targetId: 'refund-submit', reason: 'Submits your refund request.' } },
          { type: 'turn_end', turnId: t, seq: 3, status: 'completed' },
        ]);
      }
      reports.push(String(init?.body));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const element = await mount(fetchImpl);
    element.allow([{ id: 'refund-submit', actions: ['click'] }]);
    await send(element, 'Submit it');
    const shadow = element.shadowRoot!;
    const card = shadow.querySelector('[role="alertdialog"]')!;
    expect(card.textContent).toContain('“Submit refund”');
    expect(card.textContent).toContain('Submits your refund request.');
    expect(submitted).not.toHaveBeenCalled();

    await act(async () => {
      [...card.querySelectorAll('button')].find((button) => button.textContent === "Don't allow")!.click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await flush();
    expect(shadow.querySelector('[role="alertdialog"]')).toBeNull();
    expect(submitted).not.toHaveBeenCalled();
    expect(reports.map((body) => JSON.parse(body))).toEqual([{ actionId: 'act_9', outcome: 'rejected', reason: 'declined' }]);
  });
});
