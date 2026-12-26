import { describe, expect, it } from 'vitest';
import { createLogger, redact, redactString } from '../src/index.js';

function capture() {
  const lines: string[] = [];
  const logger = createLogger({ sink: (line) => lines.push(line), clock: () => new Date(0) });
  return { logger, lines, last: () => JSON.parse(lines.at(-1)!) };
}

describe('log redaction', () => {
  it('replaces credential fields outright', () => {
    const { logger, last } = capture();
    logger.info('request', {
      headers: { authorization: 'Bearer abc.def.ghi', cookie: 'sid=1', 'x-api-key': 'k' },
      apiKey: 'sk-live-123',
      refreshToken: 'r',
      idempotencyKey: 'key-1',
    });
    expect(last()).toMatchObject({
      headers: { authorization: '[redacted]', cookie: '[redacted]', 'x-api-key': '[redacted]' },
      apiKey: '[redacted]',
      refreshToken: '[redacted]',
      idempotencyKey: '[redacted]',
    });
  });

  it('keeps only the length of message text and page context', () => {
    const { logger, lines } = capture();
    logger.info('turn', { text: 'my order number is A1001 and my address is 1 Main St', pageContext: { title: 'Orders' } });
    expect(lines[0]).toContain('[redacted text: 52 chars]');
    expect(lines[0]).not.toContain('Main St');
    expect(lines[0]).not.toContain('Orders');
  });

  it('scrubs tokens that leak into free text, error messages and URLs', () => {
    expect(redactString('failed with Bearer eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl')).toBe('failed with Bearer [redacted]');
    expect(redactString('key sk-ant-api03-abcdefghijkl leaked')).toBe('key [redacted key] leaked');
    expect(redactString('GET /cb?code=1&token=s3cret&x=2')).toBe('GET /cb?code=1&token=[redacted]&x=2');
    const { logger, last } = capture();
    logger.error('upstream failed', { error: new Error('401 for Bearer abcdef123456') });
    expect(last().error).toEqual({ name: 'Error', message: '401 for Bearer [redacted]' });
  });

  it('handles nesting, arrays and cycles without mutating its input', () => {
    const input: Record<string, unknown> = { list: [{ token: 't' }, 'Bearer zzzzzzzz'], nested: { deeper: { password: 'p' } } };
    input.self = input;
    const out = redact(input) as Record<string, any>;
    expect(out.list).toEqual([{ token: '[redacted]' }, 'Bearer [redacted]']);
    expect(out.nested.deeper.password).toBe('[redacted]');
    expect(out.self).toBe('[circular]');
    expect((input.list as any[])[0].token).toBe('t');
  });

  it('respects the level threshold', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'warn', sink: (line) => lines.push(line) });
    logger.info('hidden');
    logger.child({ component: 'turns' }).warn('shown');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'warn', msg: 'shown', component: 'turns' });
  });
});
