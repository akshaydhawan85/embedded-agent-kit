import { afterEach, describe, expect, it } from 'vitest';
import { MockModel } from '../src/index.js';
import {
  createSession,
  expectContiguous,
  getEvents,
  headers,
  postMessage,
  readEvents,
  sleep,
  startServer,
  type TestServer,
  waitFor,
} from './helpers.js';

let t: TestServer;
afterEach(async () => {
  await t?.close();
});

describe('resume after a dropped stream', () => {
  it('replays exactly the missed events, with no duplicates', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const controller = new AbortController();
    const res = await postMessage(t.base, sessionId, '/slow 25', { signal: controller.signal });
    const turnId = res.headers.get('x-turn-id')!;
    const seen = await readEvents(res, { stopAfter: 6, controller });
    expect(seen).toHaveLength(6);

    await waitFor(async () => (await t.server.state.turns.get(turnId))?.status === 'completed');
    const rest = await readEvents(await getEvents(t.base, sessionId, turnId, seen.at(-1)!.seq));

    expect(rest[0]!.seq).toBe(7);
    const all = [...seen, ...rest];
    expectContiguous(all);
    expect(all).toEqual(await t.server.state.events.read(turnId, 0));
    expect(all.at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });
  });

  it('follows a still-running turn live after replaying the backlog', async () => {
    t = await startServer({ model: new MockModel({ chunkDelayMs: 10 }) });
    const sessionId = await createSession(t.base);
    const controller = new AbortController();
    const res = await postMessage(t.base, sessionId, '/slow 40', { signal: controller.signal });
    const turnId = res.headers.get('x-turn-id')!;
    const seen = await readEvents(res, { stopAfter: 3, controller });
    await sleep(60);
    expect((await t.server.state.turns.get(turnId))?.status).toBe('running');

    const rest = await readEvents(await getEvents(t.base, sessionId, turnId, 3));
    expectContiguous([...seen, ...rest]);
    expect(rest.at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });
  });

  it('accepts Last-Event-ID as the resume point', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, 'hello');
    const turnId = res.headers.get('x-turn-id')!;
    const all = await readEvents(res);
    const resumed = await readEvents(
      await fetch(`${t.base}/sessions/${sessionId}/turns/${turnId}/events`, {
        headers: headers('alice-token', { 'last-event-id': '2' }),
      }),
    );
    expect(resumed).toEqual(all.slice(2));
  });

  it('rejects a malformed resume point', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, 'hello');
    const turnId = res.headers.get('x-turn-id')!;
    await readEvents(res);
    const bad = await fetch(`${t.base}/sessions/${sessionId}/turns/${turnId}/events?after=-1`, { headers: headers() });
    expect(bad.status).toBe(400);
  });
});

describe('detached turns', () => {
  it('keep running when the stream drops and finish if a client comes back within the grace period', async () => {
    t = await startServer({ model: new MockModel({ chunkDelayMs: 10 }), turns: { detachGraceMs: 400 } });
    const sessionId = await createSession(t.base);
    const controller = new AbortController();
    const res = await postMessage(t.base, sessionId, '/slow 40', { signal: controller.signal });
    const turnId = res.headers.get('x-turn-id')!;
    await readEvents(res, { stopAfter: 2, controller });
    await sleep(150);
    const rest = await readEvents(await getEvents(t.base, sessionId, turnId, 2));
    expect(rest.at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });
  });

  it('abort after the grace period when no client is attached', async () => {
    t = await startServer({ model: new MockModel({ chunkDelayMs: 20 }), turns: { detachGraceMs: 200, watchdogMs: 25 } });
    const sessionId = await createSession(t.base);
    const controller = new AbortController();
    const res = await postMessage(t.base, sessionId, '/slow 200', { signal: controller.signal });
    const turnId = res.headers.get('x-turn-id')!;
    await readEvents(res, { stopAfter: 2, controller });

    const turn = await waitFor(async () => {
      const record = await t.server.state.turns.get(turnId);
      return record?.status !== 'running' ? record : null;
    });
    expect(turn).toMatchObject({ status: 'aborted', reason: 'client_gone' });
    const log = await t.server.state.events.read(turnId, 0);
    expect(log.at(-1)).toMatchObject({ type: 'turn_end', status: 'aborted', reason: 'client_gone' });
    expect(log.filter((e) => e.type === 'text_delta').length).toBeLessThan(200);
    // The lock is free again: the next message starts a new turn.
    const next = await postMessage(t.base, sessionId, 'hello');
    expect(next.status).toBe(200);
    await readEvents(next);
  });
});

describe('cancel', () => {
  it('stops a running turn and ends it as cancelled', async () => {
    t = await startServer({ model: new MockModel({ chunkDelayMs: 10 }) });
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, '/slow 200');
    const turnId = res.headers.get('x-turn-id')!;
    const reading = readEvents(res);
    await sleep(50);
    const cancel = await fetch(`${t.base}/sessions/${sessionId}/turns/${turnId}/cancel`, {
      method: 'POST',
      headers: headers(),
    });
    expect(cancel.status).toBe(202);
    const events = await reading;
    expect(events.at(-1)).toMatchObject({ type: 'turn_end', status: 'cancelled', reason: 'cancelled' });
    expect(events.filter((e) => e.type === 'text_delta').length).toBeLessThan(200);
  });

  it('reports the final status for a finished turn and hides turns from other users', async () => {
    t = await startServer();
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, 'hello');
    const turnId = res.headers.get('x-turn-id')!;
    await readEvents(res);
    const done = await fetch(`${t.base}/sessions/${sessionId}/turns/${turnId}/cancel`, { method: 'POST', headers: headers() });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ turnId, status: 'completed' });
    const other = await fetch(`${t.base}/sessions/${sessionId}/turns/${turnId}/cancel`, {
      method: 'POST',
      headers: headers('bob-token'),
    });
    expect(other.status).toBe(404);
  });
});
