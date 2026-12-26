import { AGENT_EVENT_TYPES, AgentEvent } from './schemas.js';

/**
 * Server-Sent Events framing.
 *
 * Every AgentEvent is one SSE message: `id` is the event's `seq`, `event` is
 * its type, `data` is the JSON body. `JSON.stringify` never emits a raw
 * newline, so `data` is always a single line.
 */
export function encodeSse(event: AgentEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** A comment line. Used as a heartbeat; decoders ignore it. */
export function encodeSseComment(text = 'ping'): string {
  return `: ${text.replace(/[\r\n]+/g, ' ')}\n\n`;
}

/** Tell the browser how long to wait before reconnecting (EventSource only). */
export function encodeSseRetry(ms: number): string {
  return `retry: ${Math.max(0, Math.floor(ms))}\n\n`;
}

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

/**
 * Incremental SSE parser that follows the WHATWG event-stream rules:
 * LF, CRLF and CR line endings; `:` comments; a single optional space after
 * the colon; multiple `data` lines joined with `\n`; dispatch on a blank
 * line; a trailing message without a blank line is dropped at end of stream.
 */
export class SseDecoder {
  private buffer = '';
  private dataLines: string[] = [];
  private eventName = '';
  private lastId: string | undefined;
  private pendingCr = false;

  /** Feed a chunk; returns the messages it completed. */
  push(chunk: string): SseMessage[] {
    const out: SseMessage[] = [];
    let text = chunk;
    if (this.pendingCr) {
      // A CR ended the previous chunk; a leading LF here belongs to it.
      if (text.startsWith('\n')) text = text.slice(1);
      this.pendingCr = false;
    }
    this.buffer += text;

    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      const line = this.buffer.slice(start, i);
      if (ch === '\r') {
        if (i + 1 === this.buffer.length) {
          this.pendingCr = true;
        } else if (this.buffer[i + 1] === '\n') {
          i++;
        }
      }
      start = i + 1;
      const message = this.processLine(line);
      if (message) out.push(message);
    }
    this.buffer = this.buffer.slice(start);
    return out;
  }

  /** The last `id` seen, as EventSource would send in `Last-Event-ID`. */
  get lastEventId(): string | undefined {
    return this.lastId;
  }

  private processLine(line: string): SseMessage | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data':
        this.dataLines.push(value);
        break;
      case 'event':
        this.eventName = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.lastId = value;
        break;
      default:
        // `retry` and unknown fields do not affect parsing here.
        break;
    }
    return null;
  }

  private dispatch(): SseMessage | null {
    if (this.dataLines.length === 0) {
      this.eventName = '';
      return null;
    }
    const message: SseMessage = {
      event: this.eventName || 'message',
      data: this.dataLines.join('\n'),
    };
    if (this.lastId !== undefined) message.id = this.lastId;
    this.dataLines = [];
    this.eventName = '';
    return message;
  }
}

export type ParseResult =
  | { ok: true; event: AgentEvent }
  | { ok: false; reason: 'invalid_json' | 'unknown_type' | 'invalid_event'; detail?: string };

const KNOWN_TYPES = new Set<string>(AGENT_EVENT_TYPES);

/**
 * Parse and validate one event body. An unknown `type` is reported as
 * `unknown_type` so clients can skip it: new event types are a minor bump.
 */
export function parseAgentEvent(data: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  const type = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
  if (typeof type !== 'string' || !KNOWN_TYPES.has(type)) {
    return { ok: false, reason: 'unknown_type', detail: String(type) };
  }
  const parsed = AgentEvent.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_event', detail: parsed.error.issues[0]?.message };
  }
  return { ok: true, event: parsed.data };
}
