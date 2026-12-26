import { afterEach, describe, expect, it } from 'vitest';
import { createSession, postMessage, readEvents, startServer, type TestServer, json } from './helpers.js';

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

describe('Idempotency-Key on message posts', () => {
  it('returns the same turn and the same events when a post is retried', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const first = await postMessage(t.base, sessionId, 'Where is order A1001?', { idempotencyKey: 'key-1' });
    const firstEvents = await readEvents(first);

    const retry = await postMessage(t.base, sessionId, 'Where is order A1001?', { idempotencyKey: 'key-1' });
    expect(retry.status).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(retry.headers.get('x-turn-id')).toBe(first.headers.get('x-turn-id'));
    expect(await readEvents(retry)).toEqual(firstEvents);
  });

  it('settles concurrent duplicates on one turn', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const [a, b] = await Promise.all([
      postMessage(t.base, sessionId, 'hello', { idempotencyKey: 'race' }),
      postMessage(t.base, sessionId, 'hello', { idempotencyKey: 'race' }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.headers.get('x-turn-id')).toBe(b.headers.get('x-turn-id'));
    await Promise.all([readEvents(a), readEvents(b)]);
  });

  it('refuses a reused key with a different body', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    await readEvents(await postMessage(t.base, sessionId, 'hello', { idempotencyKey: 'key-2' }));
    const reused = await postMessage(t.base, sessionId, 'something else', { idempotencyKey: 'key-2' });
    expect(reused.status).toBe(422);
    expect((await json(reused)).error.code).toBe('idempotency_key_reused');
  });

  it('starts separate turns for separate keys, and frees a key whose turn never started', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const running = await postMessage(t.base, sessionId, '/slow 20', { idempotencyKey: 'k-a' });
    const conflict = await postMessage(t.base, sessionId, 'hello', { idempotencyKey: 'k-b' });
    expect(conflict.status).toBe(409);
    await readEvents(running);
    // k-b was released when its request failed, so a retry now runs.
    const retry = await postMessage(t.base, sessionId, 'hello', { idempotencyKey: 'k-b' });
    expect(retry.status).toBe(200);
    expect(retry.headers.get('idempotent-replayed')).toBeNull();
    expect(retry.headers.get('x-turn-id')).not.toBe(running.headers.get('x-turn-id'));
    await readEvents(retry);
  });
});
