/**
 * Structured JSON logger that redacts credentials and conversation content.
 *
 * Two rules:
 * 1. Keys that name a secret (authorization, token, api key, password,
 *    cookie, idempotency key) are replaced outright.
 * 2. Keys that hold conversation content (text, content, pageContext, ...)
 *    are replaced with their length only, so logs can show that a message
 *    was 212 characters without showing what it said.
 * Every remaining string is also scanned for bearer tokens, API keys and
 * JWTs, in case one leaked into an error message or URL.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

const SECRET_KEY =
  /^(authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|bearer|api[_-]?key|x-api-key|anthropic[_-]?api[_-]?key|idempotency[_-]?key|session[_-]?token)$/i;
const SECRET_KEY_LOOSE = /(token|secret|password|api[_-]?key|authorization)/i;
const CONTENT_KEY =
  /^(text|content|body|prompt|user[_-]?text|message[_-]?text|page[_-]?context|fields|selection|value|input|output|transcript|delta)$/i;

const STRING_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]'],
  [/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{8,}/g, '[redacted key]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[redacted jwt]'],
  [/([?&](?:token|access_token|api_key|key|sig|signature)=)[^&\s]+/gi, '$1[redacted]'],
];

export const REDACTED = '[redacted]';

export function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of STRING_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

function contentPlaceholder(value: unknown): string {
  if (typeof value === 'string') return `[redacted text: ${value.length} chars]`;
  if (Array.isArray(value)) return `[redacted: ${value.length} items]`;
  return REDACTED;
}

/** Deep copy with the redaction rules applied. Never mutates its input. */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8) return '[depth limit]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) };
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (SECRET_KEY.test(key) || SECRET_KEY_LOOSE.test(key)) out[key] = REDACTED;
    else if (CONTENT_KEY.test(key)) out[key] = contentPlaceholder(inner);
    else out[key] = redact(inner, depth + 1, seen);
  }
  return out;
}

export interface LoggerOptions {
  level?: LogLevel;
  sink?: (line: string) => void;
  base?: Record<string, unknown>;
  clock?: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const threshold = LEVELS[options.level ?? 'info'];
  const sink = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));
  const clock = options.clock ?? (() => new Date());
  const make = (base: Record<string, unknown>): Logger => {
    const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
      if (LEVELS[level] < threshold) return;
      const record = redact({ ...base, ...fields }) as Record<string, unknown>;
      sink(JSON.stringify({ ts: clock().toISOString(), level, msg: redactString(msg), ...record }));
    };
    return {
      debug: (msg, fields) => write('debug', msg, fields),
      info: (msg, fields) => write('info', msg, fields),
      warn: (msg, fields) => write('warn', msg, fields),
      error: (msg, fields) => write('error', msg, fields),
      child: (fields) => make({ ...base, ...fields }),
    };
  };
  return make(options.base ?? {});
}

/** A logger that drops everything. Handy in tests. */
export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  },
};
