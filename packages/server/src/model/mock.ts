import type {
  AssistantEntry,
  ModelPort,
  ModelStepEvent,
  ModelStepRequest,
  ToolCall,
  ToolResultsEntry,
  TranscriptEntry,
  UserEntry,
} from './port.js';

/**
 * Deterministic stand-in for a real model. Same transcript in, same events
 * out, so tests and the demo never depend on a network or a key.
 *
 * It understands a small support-desk vocabulary (order status, refunds,
 * refund policy) and a few scripted commands used by tests:
 *   /slow N            stream N chunks
 *   /call NAME {json}  call a tool by name, whether or not it is offered
 *   /action {json}     propose one page action
 *   /fail              throw inside the model
 */

export interface MockModelOptions {
  /** Delay between streamed chunks. */
  chunkDelayMs?: number;
}

const ORDER_ID = /\b([A-Z]\d{4})\b/i;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Split text into word-sized chunks, keeping the spaces. */
export function chunkText(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [];
}

interface Plan {
  text: string;
  calls: Array<{ name: string; input: unknown }>;
}

function lastUser(transcript: TranscriptEntry[]): { user: UserEntry | undefined; tail: TranscriptEntry[] } {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const entry = transcript[i]!;
    if (entry.role === 'user') return { user: entry, tail: transcript.slice(i + 1) };
  }
  return { user: undefined, tail: [] };
}

function offered(request: ModelStepRequest, name: string): boolean {
  return request.tools.some((tool) => tool.name === name);
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** What the model says on the first step of a turn. */
function firstStep(request: ModelStepRequest, text: string): Plan {
  const lower = text.toLowerCase();

  const slow = /^\/slow\s+(\d+)/.exec(text);
  if (slow) {
    const n = Math.min(500, Number(slow[1]));
    return { text: Array.from({ length: n }, (_, i) => `chunk${i + 1} `).join(''), calls: [] };
  }
  const call = /^\/call\s+([a-z_][a-z0-9_]*)\s*(.*)$/s.exec(text);
  if (call) {
    return { text: `Calling ${call[1]}. `, calls: [{ name: call[1]!, input: parseJson(call[2] || '{}') ?? {} }] };
  }
  const action = /^\/action\s+(.*)$/s.exec(text);
  if (action) {
    return { text: 'Proposing a page action. ', calls: [{ name: 'propose_page_action', input: parseJson(action[1]!) ?? {} }] };
  }
  if (text.startsWith('/fail')) throw new Error('mock model failure');

  const orderId = ORDER_ID.exec(text)?.[1]?.toUpperCase();

  if (/refund/.test(lower) && !/polic/.test(lower)) {
    if (!offered(request, 'propose_page_action')) {
      return {
        text:
          'You can request a refund from the Refunds page: open it from the top menu, enter your order number, ' +
          'pick a reason and submit the form.',
        calls: [],
      };
    }
    const reason = /damag|broken/.test(lower) ? 'damaged' : /wrong/.test(lower) ? 'wrong_item' : /late/.test(lower) ? 'late' : 'other';
    const calls: Plan['calls'] = [
      { name: 'propose_page_action', input: { kind: 'navigate', targetId: 'nav-refunds', reason: 'Open the refund form' } },
    ];
    if (orderId) {
      calls.push({ name: 'propose_page_action', input: { kind: 'fill', targetId: 'refund-order-id', value: orderId, reason: 'Order number' } });
    }
    calls.push(
      { name: 'propose_page_action', input: { kind: 'fill', targetId: 'refund-reason', value: reason, reason: 'Reason for the refund' } },
      { name: 'propose_page_action', input: { kind: 'highlight', targetId: 'refund-details', reason: 'Add any details here' } },
      { name: 'propose_page_action', input: { kind: 'click', targetId: 'refund-submit', reason: 'Submit the refund request' } },
    );
    return {
      text: orderId
        ? `I can start a refund for order ${orderId}. I'll open the refund form and fill in what I know. `
        : "I'll open the refund form for you. ",
      calls,
    };
  }

  if (/polic|return window|how long/.test(lower) && offered(request, 'get_refund_policy')) {
    return { text: 'Let me check the refund policy. ', calls: [{ name: 'get_refund_policy', input: {} }] };
  }

  if (orderId && /order|where|status|track|deliver|ship/.test(lower)) {
    if (!offered(request, 'lookup_order')) {
      return { text: `I can't look up orders in this session, but the Orders page shows the status of ${orderId}.`, calls: [] };
    }
    return { text: `Let me look up order ${orderId}. `, calls: [{ name: 'lookup_order', input: { orderId } }] };
  }

  return {
    text:
      'I can help with order status, refunds and finding your way around this page. ' +
      'Try asking "Where is order A1001?"',
    calls: [{ name: 'suggest_replies', input: { items: ['Where is order A1001?', 'I want a refund for order A1002'] } }],
  };
}

/** What the model says after its tool calls came back. */
function followUp(request: ModelStepRequest, results: ToolResultsEntry, previous: AssistantEntry): Plan {
  const byId = new Map(results.results.map((result) => [result.callId, result]));
  const lines: string[] = [];
  const calls: Plan['calls'] = [];
  let wantsSuggestions = false;

  for (const call of previous.toolCalls) {
    const result = byId.get(call.id);
    if (!result) continue;
    if (call.name === 'suggest_replies') continue;
    if (call.name === 'propose_page_action') {
      wantsSuggestions = true;
      continue;
    }
    if (result.isError) {
      lines.push(`I couldn't use ${call.name}: ${result.content}`);
      continue;
    }
    const data = parseJson(result.content) as Record<string, unknown> | undefined;
    if (call.name === 'lookup_order' && data) {
      if (data.found === false) {
        lines.push(`I couldn't find order ${String(data.orderId)}. Check the number on your confirmation email.`);
      } else {
        lines.push(
          `Order ${String(data.orderId)} is ${String(data.status)}` +
            (data.carrier ? `, shipped with ${String(data.carrier)}` : '') +
            (data.eta ? ` and expected on ${String(data.eta)}` : '') +
            '.',
        );
      }
      wantsSuggestions = true;
    } else if (call.name === 'get_refund_policy' && data) {
      lines.push(String(data.summary ?? 'Here is the refund policy.'));
      wantsSuggestions = true;
    } else {
      lines.push(`Done: ${call.name}.`);
    }
  }

  const proposedActions = previous.toolCalls.some((call) => call.name === 'propose_page_action');
  if (proposedActions) {
    lines.push('Please check the form, then confirm the submit when you are ready.');
  }
  if (wantsSuggestions && offered(request, 'suggest_replies')) {
    calls.push({
      name: 'suggest_replies',
      input: { items: proposedActions ? ['What is the refund policy?', 'Where is order A1001?'] : ['I want a refund for this order', 'What is the refund policy?'] },
    });
  }
  return { text: lines.join(' '), calls };
}

export class MockModel implements ModelPort {
  readonly id = 'mock';
  private readonly chunkDelayMs: number;

  constructor(options: MockModelOptions = {}) {
    this.chunkDelayMs = options.chunkDelayMs ?? 15;
  }

  async *step(request: ModelStepRequest, signal: AbortSignal): AsyncIterable<ModelStepEvent> {
    const { user, tail } = lastUser(request.transcript);
    const lastEntry = tail[tail.length - 1];
    let plan: Plan;
    if (!user) {
      plan = { text: 'Hello.', calls: [] };
    } else if (lastEntry?.role === 'tool_results') {
      const previous = tail[tail.length - 2];
      const onlyTerminal =
        previous?.role === 'assistant' && previous.toolCalls.every((call) => call.name === 'suggest_replies');
      plan =
        previous?.role === 'assistant' && !onlyTerminal
          ? followUp(request, lastEntry, previous)
          : { text: '', calls: [] };
      // Stop after one follow-up round so a turn always ends.
      if (tail.filter((entry) => entry.role === 'tool_results').length > 1) {
        plan = { text: plan.text, calls: plan.calls.filter((c) => c.name === 'suggest_replies') };
        if (tail.filter((entry) => entry.role === 'tool_results').length > 2) plan = { text: '', calls: [] };
      }
    } else {
      plan = firstStep(request, user.text.trim());
    }

    for (const chunk of chunkText(plan.text)) {
      if (this.chunkDelayMs > 0) await sleep(this.chunkDelayMs, signal);
      else if (signal.aborted) throw signal.reason ?? new Error('aborted');
      yield { type: 'text', text: chunk };
    }

    const step = request.transcript.length;
    const toolCalls: ToolCall[] = plan.calls.map((call, index) => ({
      id: `mock_${step}_${index}`,
      name: call.name,
      input: call.input,
    }));
    yield {
      type: 'done',
      message: { role: 'assistant', text: plan.text, toolCalls },
      stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
    };
  }
}
