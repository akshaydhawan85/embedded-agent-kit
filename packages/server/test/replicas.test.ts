import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryState, createRedisState, MockModel, type StatePort } from '../src/index.js';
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
  json,
} from './helpers.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const probe = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 300, maxRetriesPerRequest: 0, retryStrategy: () => null });
probe.on('error', () => undefined);
const hasRedis = await probe.connect().then(
  () => true,
  () => false,
);
probe.disconnect();

let servers: TestServer[] = [];
let states: StatePort[] = [];
afterEach(async () => {
  for (const server of servers) await server.close();
  for (const state of states) await state.close();
  servers = [];
  states = [];
});

/** Two server replicas over shared state: one memory instance, or two Redis connections. */
type Backend = { name: string; make: () => [StatePort, StatePort] };
const backends: Backend[] = [
  {
    name: 'memory',
    make: () => {
      const shared = createMemoryState();
      return [shared, shared];
    },
  },
];
if (hasRedis) {
  backends.push({
    name: 'redis',
    make: () => {
      const prefix = `eaktest:${randomUUID()}:`;
      return [createRedisState({ redis: REDIS_URL, prefix }), createRedisState({ redis: REDIS_URL, prefix })];
    },
  });
}

describe.each(backends)('replicas over $name state', ({ make }) => {
  async function twoReplicas(options: Parameters<typeof startServer>[0] = {}) {
    const [stateA, stateB] = make();
    states = stateA === stateB ? [stateA] : [stateA, stateB];
    const a = await startServer({ model: new MockModel({ chunkDelayMs: 10 }), ...options, state: stateA });
    const b = await startServer({ model: new MockModel({ chunkDelayMs: 10 }), ...options, state: stateB });
    servers = [a, b];
    return { a, b };
  }

  it('resumes on replica B a turn that runs on replica A', async () => {
    const { a, b } = await twoReplicas();
    const sessionId = await createSession(a.base);
    const controller = new AbortController();
    const res = await postMessage(a.base, sessionId, '/slow 30', { signal: controller.signal });
    const turnId = res.headers.get('x-turn-id')!;
    const seen = await readEvents(res, { stopAfter: 4, controller });

    const rest = await readEvents(await getEvents(b.base, sessionId, turnId, 4));
    expectContiguous([...seen, ...rest]);
    expect(rest.at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });
    expect(b.server.turns.running.size).toBe(0); // B only followed; A ran it
    await waitFor(async () => (await b.server.state.turns.get(turnId))?.status === 'completed');
  });

  it('cancels from replica B a turn that runs on replica A', async () => {
    const { a, b } = await twoReplicas();
    const sessionId = await createSession(a.base);
    const res = await postMessage(a.base, sessionId, '/slow 300');
    const turnId = res.headers.get('x-turn-id')!;
    const reading = readEvents(res);
    await sleep(60);
    const cancel = await fetch(`${b.base}/sessions/${sessionId}/turns/${turnId}/cancel`, { method: 'POST', headers: headers() });
    expect(cancel.status).toBe(202);
    expect((await reading).at(-1)).toMatchObject({ type: 'turn_end', status: 'cancelled' });
  });

  it('fences out a stalled replica: its late writes are rejected and the turn ends once', async () => {
    const [stateA, stateB] = make();
    states = stateA === stateB ? [stateA] : [stateA, stateB];
    // Replica A "stalls": its lease renewals silently do nothing, so the lease runs out.
    const stalled: StatePort = { ...stateA, locks: { ...stateA.locks, renew: async () => true } };
    const options = { turns: { lockTtlMs: 150 } };
    const a = await startServer({ ...options, model: new MockModel({ chunkDelayMs: 15 }), state: stalled });
    const b = await startServer({ ...options, state: stateB });
    servers = [a, b];

    const sessionId = await createSession(a.base);
    const oldTurn = (await postMessage(a.base, sessionId, '/slow 100')).headers.get('x-turn-id')!;
    await sleep(250);

    // B takes the expired lock with a newer token and closes A's turn.
    const next = await postMessage(b.base, sessionId, 'hello');
    expect(next.status).toBe(200);
    expect((await readEvents(next)).at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });

    await waitFor(async () => a.server.turns.running.size === 0);
    const log = await stateB.events.read(oldTurn, 0);
    expect(log.filter((e) => e.type === 'turn_end')).toHaveLength(1);
    expect(log.at(-1)).toMatchObject({ type: 'turn_end', status: 'aborted', reason: 'lease_expired' });
    expectContiguous(log);
    expect(await stateB.turns.get(oldTurn)).toMatchObject({ status: 'aborted', reason: 'lease_expired' });
  });
});

describe('graceful shutdown', () => {
  it('lets a running turn finish, reports not ready, and refuses new turns while draining', async () => {
    const t = await startServer({ model: new MockModel({ chunkDelayMs: 10 }) });
    const sessionId = await createSession(t.base);
    const other = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, '/slow 30');
    const reading = readEvents(res);
    await sleep(40);

    const stopping = t.server.shutdown({ drainMs: 5000 });
    expect((await fetch(`${t.server.url}/readyz`)).status).toBe(503);
    const refused = await postMessage(t.base, other, 'hello');
    expect(refused.status).toBe(503);
    expect((await json(refused)).error.code).toBe('shutting_down');

    expect((await reading).at(-1)).toMatchObject({ type: 'turn_end', status: 'completed' });
    await stopping;
  });

  it('aborts turns that outlive the drain timeout', async () => {
    const state = createMemoryState();
    states = [state];
    const t = await startServer({ model: new MockModel({ chunkDelayMs: 20 }), state });
    const sessionId = await createSession(t.base);
    const res = await postMessage(t.base, sessionId, '/slow 500');
    const turnId = res.headers.get('x-turn-id')!;
    const reading = readEvents(res);
    await sleep(40);
    await t.server.shutdown({ drainMs: 50 });
    await reading;
    expect(await state.turns.get(turnId)).toMatchObject({ status: 'aborted', reason: 'server_shutdown' });
  });
});
