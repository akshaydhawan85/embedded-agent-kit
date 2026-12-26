import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '@embedded-agent-kit/protocol';
import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryState, createRedisState, StaleFenceError, type StatePort, TurnClosedError } from '../src/index.js';
import { sleep, waitFor } from './helpers.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

async function redisReachable(): Promise<boolean> {
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 300,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.ping();
    return true;
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

const hasRedis = await redisReachable();

const turn = (id: string, sessionId: string, fence: number) => ({
  id,
  sessionId,
  userId: 'alice',
  status: 'running' as const,
  fence,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  requestHash: 'h',
});

function stateContract(make: () => StatePort) {
  let state: StatePort;
  beforeEach(() => {
    state = make();
  });
  afterEach(async () => {
    await state.close();
  });

  it('issues increasing fencing tokens and refuses a lock that is held', async () => {
    const first = await state.locks.acquire('s1', 'a', 1000);
    expect(first?.token).toBe(1);
    expect(await state.locks.acquire('s1', 'b', 1000)).toBeNull();
    expect(await state.locks.release('s1', first!.token)).toBe(true);
    const second = await state.locks.acquire('s1', 'b', 1000);
    expect(second?.token).toBe(2);
    expect(await state.locks.currentFence('s1')).toBe(2);
  });

  it('rejects every write from a stale lock holder once a newer holder exists', async () => {
    const stale = await state.locks.acquire('s1', 'replica-a', 30);
    await state.turns.create(turn('t1', 's1', stale!.token));
    await state.events.append('s1', 't1', stale!.token, { type: 'turn_start', sessionId: 's1' });
    await sleep(60); // replica A stalls past its lease
    const fresh = await state.locks.acquire('s1', 'replica-b', 1000);
    expect(fresh!.token).toBeGreaterThan(stale!.token);

    await expect(state.events.append('s1', 't1', stale!.token, { type: 'text_delta', text: 'late' })).rejects.toBeInstanceOf(
      StaleFenceError,
    );
    await expect(state.sessions.putTranscript('s1', [], stale!.token)).rejects.toBeInstanceOf(StaleFenceError);
    await expect(state.sessions.setActiveTurn('s1', 't1', stale!.token)).rejects.toBeInstanceOf(StaleFenceError);
    await expect(state.turns.finish('t1', 'completed', undefined, stale!.token)).rejects.toBeInstanceOf(StaleFenceError);
    expect(await state.locks.renew('s1', stale!.token, 1000)).toBe(false);
    expect(await state.locks.release('s1', stale!.token)).toBe(false);
    expect(await state.locks.acquire('s1', 'replica-c', 1000)).toBeNull();

    const event = await state.events.append('s1', 't1', fresh!.token, { type: 'turn_end', status: 'aborted' });
    expect(event.seq).toBe(2);
    expect((await state.events.read('t1', 0)).map((e) => e.type)).toEqual(['turn_start', 'turn_end']);
  });

  it('assigns contiguous seq numbers and replays from any point', async () => {
    const grant = await state.locks.acquire('s1', 'a', 1000);
    for (let i = 0; i < 5; i++) {
      await state.events.append('s1', 't1', grant!.token, { type: 'text_delta', text: `c${i}` });
    }
    const all = await state.events.read('t1', 0);
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(all[0]).toMatchObject({ turnId: 't1', type: 'text_delta', text: 'c0' });
    expect((await state.events.read('t1', 3)).map((e) => e.seq)).toEqual([4, 5]);
    expect(await state.events.read('t1', 5)).toEqual([]);
  });

  it('closes a turn at turn_end', async () => {
    const grant = await state.locks.acquire('s1', 'a', 1000);
    await state.events.append('s1', 't1', grant!.token, { type: 'turn_end', status: 'completed' });
    await expect(state.events.append('s1', 't1', grant!.token, { type: 'text_delta', text: 'x' })).rejects.toBeInstanceOf(
      TurnClosedError,
    );
  });

  it('publishes appended events to live subscribers', async () => {
    const grant = await state.locks.acquire('s1', 'a', 1000);
    const received: AgentEvent[] = [];
    const unsubscribe = await state.events.subscribe('t1', (event) => received.push(event));
    await state.events.append('s1', 't1', grant!.token, { type: 'text_delta', text: 'hi' });
    await waitFor(async () => received.length === 1);
    expect(received[0]).toMatchObject({ seq: 1, text: 'hi' });
    unsubscribe();
  });

  it('moves a turn to a final status only once, with the current token', async () => {
    const grant = await state.locks.acquire('s1', 'a', 1000);
    await state.turns.create(turn('t1', 's1', grant!.token));
    await state.turns.finish('t1', 'cancelled', 'cancelled', grant!.token);
    await state.turns.finish('t1', 'completed', undefined, grant!.token);
    expect(await state.turns.get('t1')).toMatchObject({ status: 'cancelled', reason: 'cancelled' });
  });

  it('claims an idempotency key once and forgets only its own claim', async () => {
    expect(await state.idempotency.claim('k', 't1', 'h1', 1000)).toEqual({ claimed: true });
    expect(await state.idempotency.claim('k', 't2', 'h2', 1000)).toEqual({ claimed: false, turnId: 't1', requestHash: 'h1' });
    await state.idempotency.forget('k', 't2');
    expect((await state.idempotency.claim('k', 't3', 'h3', 1000)).claimed).toBe(false);
    await state.idempotency.forget('k', 't1');
    expect(await state.idempotency.claim('k', 't3', 'h3', 1000)).toEqual({ claimed: true });
  });

  it('counts a fixed rate window and caps concurrent slots', async () => {
    const now = Date.now();
    expect((await state.limits.hit('u', 2, 1000, now)).allowed).toBe(true);
    expect((await state.limits.hit('u', 2, 1000, now)).allowed).toBe(true);
    const third = await state.limits.hit('u', 2, 1000, now);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterMs).toBeGreaterThan(0);

    expect(await state.limits.acquireSlot('slots', 'a', 1, 1000, now)).toBe(true);
    expect(await state.limits.acquireSlot('slots', 'b', 1, 1000, now)).toBe(false);
    await state.limits.releaseSlot('slots', 'a');
    expect(await state.limits.acquireSlot('slots', 'b', 1, 1000, now)).toBe(true);
    // An expired slot (crashed replica) frees itself.
    expect(await state.limits.acquireSlot('slots', 'c', 1, 1000, now + 2000)).toBe(true);
  });

  it('stores observations until the next turn takes them', async () => {
    await state.sessions.addObservation('s1', { turnId: 't1', actionId: 'a1', outcome: 'rejected', reason: 'hidden' });
    expect(await state.sessions.takeObservations('s1')).toEqual([
      { turnId: 't1', actionId: 'a1', outcome: 'rejected', reason: 'hidden' },
    ]);
    expect(await state.sessions.takeObservations('s1')).toEqual([]);
  });
}

describe('memory state', () => {
  stateContract(() => createMemoryState());
});

describe.skipIf(!hasRedis)(`redis state (${REDIS_URL})`, () => {
  stateContract(() => createRedisState({ redis: REDIS_URL, prefix: `eaktest:${randomUUID()}:` }));
});
