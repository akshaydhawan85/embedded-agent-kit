import { afterEach, describe, expect, it } from 'vitest';
import { createSession, expectContiguous, headers, ORIGIN, postMessage, readEvents, startServer, supportApp, type TestServer, json } from './helpers.js';

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

describe('sessions and the HTTP contract', () => {
  it('reports health and readiness', async () => {
    t = await startServer();
    expect((await fetch(`${t.server.url}/healthz`)).status).toBe(200);
    const ready = await fetch(`${t.server.url}/readyz`);
    expect(await json(ready)).toEqual({ ready: true, state: 'memory' });
  });

  it('creates a session with the scope frozen from the app config', async () => {
    t = await startServer();
    const res = await fetch(`${t.base}/apps/support/sessions`, { method: 'POST', headers: headers(), body: '{}' });
    expect(res.status).toBe(201);
    expect(res.headers.get('x-agent-protocol')).toBe('1.0.0');
    const body = await json(res);
    expect(body.scope).toEqual({
      tools: [{ name: 'lookup_order', label: 'Looking up your order' }],
      pageActions: { enabled: true, kinds: ['click', 'fill', 'highlight', 'navigate'] },
    });
  });

  it('requires a bearer token', async () => {
    t = await startServer();
    const res = await fetch(`${t.base}/apps/support/sessions`, {
      method: 'POST',
      headers: { ...headers(), authorization: 'Bearer nope' },
      body: '{}',
    });
    expect(res.status).toBe(401);
    expect((await json(res)).error.code).toBe('unauthorized');
  });

  it('refuses a client with a different major protocol version', async () => {
    t = await startServer();
    const res = await fetch(`${t.base}/apps/support/sessions`, {
      method: 'POST',
      headers: headers('alice-token', { 'x-agent-protocol': '2.0.0' }),
      body: '{}',
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('incompatible_protocol');
    const missing = await fetch(`${t.base}/apps/support/sessions`, {
      method: 'POST',
      headers: { authorization: 'Bearer alice-token', 'content-type': 'application/json' },
      body: '{}',
    });
    expect((await json(missing)).error.code).toBe('invalid_protocol_version');
  });

  it('applies CORS per host app', async () => {
    t = await startServer();
    const preflight = await fetch(`${t.base}/apps/support/sessions`, {
      method: 'OPTIONS',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(preflight.headers.get('access-control-allow-headers')).toContain('idempotency-key');

    const evil = await fetch(`${t.base}/apps/support/sessions`, {
      method: 'POST',
      headers: { ...headers(), origin: 'https://evil.test' },
      body: '{}',
    });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();
  });

  it("hides other users' sessions", async () => {
    t = await startServer();
    const sessionId = await createSession(t.base, 'alice-token');
    const res = await fetch(`${t.base}/sessions/${sessionId}`, { headers: headers('bob-token') });
    expect(res.status).toBe(404);
  });

  it('streams a turn as contiguous events from turn_start to turn_end', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, 'Where is order A1001?');
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const turnId = res.headers.get('x-turn-id');
    const events = await readEvents(res);
    expectContiguous(events);
    expect(events[0]).toMatchObject({ type: 'turn_start', turnId, sessionId });
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });
    const text = events.flatMap((e) => (e.type === 'text_delta' ? [e.text] : [])).join('');
    expect(text).toContain('Order A1001 is shipped');
    expect(events.some((e) => e.type === 'suggestions')).toBe(true);
  });

  it('shows tool activity as a label and status only, never inputs or outputs', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const events = await readEvents(await postMessage(t.base, sessionId, 'Where is order A1001?'));
    const activity = events.filter((e) => e.type === 'tool_activity');
    expect(activity.map((e) => e.type === 'tool_activity' && e.status)).toEqual(['started', 'completed']);
    for (const event of activity) {
      expect(Object.keys(event).sort()).toEqual(['activityId', 'label', 'seq', 'status', 'turnId', 'type']);
    }
    expect(JSON.stringify(events)).not.toContain('warehouse 7');
  });

  it('rejects an invalid message body', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, '   ');
    expect(res.status).toBe(400);
    expect((await json(res)).error.code).toBe('invalid_request');
  });

  it('allows one turn at a time per session', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const first = await postMessage(t.base, sessionId, '/slow 30');
    const second = await postMessage(t.base, sessionId, 'hello');
    expect(second.status).toBe(409);
    expect((await json(second)).error.code).toBe('turn_in_progress');
    await readEvents(first);
  });

  it('rate-limits messages per user', async () => {
    t = await startServer({ apps: [{ ...supportApp, limits: { messagesPerMinute: 2 } }] });
    const sessionId = await createSession(t.base);
    await readEvents(await postMessage(t.base, sessionId, 'hello'));
    await readEvents(await postMessage(t.base, sessionId, 'hello again'));
    const third = await postMessage(t.base, sessionId, 'and again');
    expect(third.status).toBe(429);
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await json(third)).error.code).toBe('rate_limited');
  });

  it('caps concurrent turns per user across sessions', async () => {
    t = await startServer({ apps: [{ ...supportApp, limits: { maxConcurrentTurnsPerUser: 1 } }] });
    const a = await createSession(t.base);
    const b = await createSession(t.base);
    const running = await postMessage(t.base, a, '/slow 30');
    const blocked = await postMessage(t.base, b, 'hello');
    expect(blocked.status).toBe(429);
    expect((await json(blocked)).error.code).toBe('too_many_concurrent_turns');
    await readEvents(running);
    const after = await postMessage(t.base, b, 'hello');
    expect(after.status).toBe(200);
    await readEvents(after);
  });
});
