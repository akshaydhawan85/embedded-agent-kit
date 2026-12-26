import { Redis } from 'ioredis';
import type { AgentEvent, AgentEventDraft, TurnStatus } from '@embedded-agent-kit/protocol';
import { StaleFenceError, TurnClosedError } from '../errors.js';
import type { TranscriptEntry } from '../model/port.js';
import type {
  ControlMessage,
  IdempotencyClaim,
  Observation,
  SessionRecord,
  StatePort,
  TurnRecord,
  Unsubscribe,
} from './ports.js';

/**
 * Redis adapter. Every check-then-write runs as one Lua script, so the
 * fencing check, the `seq` assignment and the publish happen atomically
 * with respect to every other replica.
 */

export interface RedisStateOptions {
  /** A connected client, or a redis:// URL. */
  redis: Redis | string;
  /** Key prefix, so several deployments can share one Redis. */
  prefix?: string;
  /** How long fencing counters and transcripts outlive their last write. */
  sessionTtlMs?: number;
  /** How long turn logs are kept for replay. */
  turnTtlMs?: number;
}

const ACQUIRE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
local token = redis.call('INCR', KEYS[2])
redis.call('PEXPIRE', KEYS[2], ARGV[3])
redis.call('SET', KEYS[1], token .. ':' .. ARGV[1], 'PX', ARGV[2])
return token`;

const RENEW = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
if string.match(v, '^(%d+):') ~= ARGV[1] then return 0 end
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1`;

const RELEASE = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
if string.match(v, '^(%d+):') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1`;

const FENCED_SET = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current ~= tonumber(ARGV[1]) then return {0, current} end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return {1, current}`;

// ARGV[2] is the event JSON without its opening brace; seq goes first.
const APPEND = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current ~= tonumber(ARGV[1]) then return {-1, current} end
if redis.call('EXISTS', KEYS[3]) == 1 then return {-2, current} end
local n = redis.call('LLEN', KEYS[2]) + 1
local s = '{"seq":' .. n .. ',' .. ARGV[2]
redis.call('RPUSH', KEYS[2], s)
redis.call('PEXPIRE', KEYS[2], ARGV[3])
if ARGV[4] == '1' then redis.call('SET', KEYS[3], '1', 'PX', ARGV[3]) end
redis.call('PUBLISH', ARGV[5], s)
return {n, current}`;

const FINISH = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if current ~= tonumber(ARGV[1]) then return {0, current} end
if redis.call('HGET', KEYS[2], 'status') ~= 'running' then return {1, current} end
redis.call('HSET', KEYS[2], 'status', ARGV[2], 'reason', ARGV[3], 'updatedAt', ARGV[4])
return {1, current}`;

const FORGET = `
local v = redis.call('GET', KEYS[1])
if v and cjson.decode(v).turnId == ARGV[1] then redis.call('DEL', KEYS[1]) end
return 1`;

const HIT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
return {n, ttl}`;

const ACQUIRE_SLOT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZSCORE', KEYS[1], ARGV[2]) then return 1 end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[4], ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1`;

export function createRedisState(options: RedisStateOptions): StatePort {
  const ownsClient = typeof options.redis === 'string';
  const redis =
    typeof options.redis === 'string'
      ? new Redis(options.redis, { maxRetriesPerRequest: 2, enableOfflineQueue: true })
      : options.redis;
  const subscriber = redis.duplicate();
  const p = options.prefix ?? 'eak:';
  const sessionTtl = options.sessionTtlMs ?? 24 * 60 * 60 * 1000;
  const turnTtl = options.turnTtlMs ?? 24 * 60 * 60 * 1000;

  const k = {
    session: (id: string) => `${p}session:${id}`,
    transcript: (id: string) => `${p}session:${id}:transcript`,
    active: (id: string) => `${p}session:${id}:active`,
    obs: (id: string) => `${p}session:${id}:obs`,
    fence: (id: string) => `${p}session:${id}:fence`,
    lock: (id: string) => `${p}session:${id}:lock`,
    turn: (id: string) => `${p}turn:${id}`,
    log: (id: string) => `${p}turn:${id}:log`,
    closed: (id: string) => `${p}turn:${id}:closed`,
    cancel: (id: string) => `${p}turn:${id}:cancel`,
    viewer: (id: string) => `${p}turn:${id}:viewer`,
    eventsChannel: (id: string) => `${p}turn:${id}:events`,
    controlChannel: (id: string) => `${p}turn:${id}:control`,
    idem: (key: string) => `${p}idem:${key}`,
    rate: (key: string) => `${p}rate:${key}`,
    slots: (key: string) => `${p}slots:${key}`,
  };

  // One subscriber connection; channels are subscribed while they have listeners.
  const listeners = new Map<string, Set<(message: string) => void>>();
  subscriber.on('message', (channel: string, message: string) => {
    for (const listener of listeners.get(channel) ?? []) {
      try {
        listener(message);
      } catch {
        // A failing subscriber must not break the others.
      }
    }
  });

  async function listen(channel: string, listener: (message: string) => void): Promise<Unsubscribe> {
    let set = listeners.get(channel);
    if (!set) {
      set = new Set();
      listeners.set(channel, set);
      await subscriber.subscribe(channel);
    }
    set.add(listener);
    return () => {
      const current = listeners.get(channel);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        listeners.delete(channel);
        subscriber.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  const fencedSet = async (sessionId: string, key: string, value: string, fence: number) => {
    const [ok, current] = (await redis.eval(FENCED_SET, 2, k.fence(sessionId), key, fence, value, sessionTtl)) as [
      number,
      number,
    ];
    if (ok !== 1) throw new StaleFenceError(sessionId, fence, current);
  };

  const parseTurn = (hash: Record<string, string>): TurnRecord | null => {
    if (!hash.id) return null;
    const turn: TurnRecord = {
      id: hash.id,
      sessionId: hash.sessionId ?? '',
      userId: hash.userId ?? '',
      status: (hash.status ?? 'running') as TurnStatus,
      fence: Number(hash.fence),
      createdAt: Number(hash.createdAt),
      updatedAt: Number(hash.updatedAt),
      requestHash: hash.requestHash ?? '',
    };
    if (hash.reason) turn.reason = hash.reason;
    return turn;
  };

  return {
    kind: 'redis',
    sessions: {
      async create(session: SessionRecord) {
        const ttl = Math.max(1000, session.expiresAt - Date.now());
        await redis.set(k.session(session.id), JSON.stringify(session), 'PX', ttl);
      },
      async get(sessionId) {
        const raw = await redis.get(k.session(sessionId));
        return raw ? (JSON.parse(raw) as SessionRecord) : null;
      },
      async getTranscript(sessionId) {
        const raw = await redis.get(k.transcript(sessionId));
        return raw ? (JSON.parse(raw) as TranscriptEntry[]) : [];
      },
      async putTranscript(sessionId, entries, fence) {
        await fencedSet(sessionId, k.transcript(sessionId), JSON.stringify(entries), fence);
      },
      async getActiveTurn(sessionId) {
        return redis.get(k.active(sessionId));
      },
      async setActiveTurn(sessionId, turnId, fence) {
        await fencedSet(sessionId, k.active(sessionId), turnId, fence);
      },
      async addObservation(sessionId, observation: Observation) {
        await redis
          .multi()
          .rpush(k.obs(sessionId), JSON.stringify(observation))
          .ltrim(k.obs(sessionId), -50, -1)
          .pexpire(k.obs(sessionId), sessionTtl)
          .exec();
      },
      async takeObservations(sessionId) {
        const result = await redis.multi().lrange(k.obs(sessionId), 0, -1).del(k.obs(sessionId)).exec();
        const items = (result?.[0]?.[1] as string[] | undefined) ?? [];
        return items.map((item) => JSON.parse(item) as Observation);
      },
    },
    locks: {
      async acquire(sessionId, holder, ttlMs) {
        const token = Number(await redis.eval(ACQUIRE, 2, k.lock(sessionId), k.fence(sessionId), holder, ttlMs, sessionTtl));
        if (!token) return null;
        return { token, holder, expiresAt: Date.now() + ttlMs };
      },
      async renew(sessionId, token, ttlMs) {
        return Number(await redis.eval(RENEW, 1, k.lock(sessionId), token, ttlMs)) === 1;
      },
      async release(sessionId, token) {
        return Number(await redis.eval(RELEASE, 1, k.lock(sessionId), token)) === 1;
      },
      async currentFence(sessionId) {
        return Number((await redis.get(k.fence(sessionId))) ?? 0);
      },
    },
    turns: {
      async create(turn) {
        const fields: Record<string, string> = {
          id: turn.id,
          sessionId: turn.sessionId,
          userId: turn.userId,
          status: turn.status,
          reason: turn.reason ?? '',
          fence: String(turn.fence),
          createdAt: String(turn.createdAt),
          updatedAt: String(turn.updatedAt),
          requestHash: turn.requestHash,
        };
        await redis.multi().hset(k.turn(turn.id), fields).pexpire(k.turn(turn.id), turnTtl).exec();
      },
      async get(turnId) {
        return parseTurn(await redis.hgetall(k.turn(turnId)));
      },
      async finish(turnId, status, reason, fence) {
        const sessionId = await redis.hget(k.turn(turnId), 'sessionId');
        if (!sessionId) return;
        const [ok, current] = (await redis.eval(
          FINISH,
          2,
          k.fence(sessionId),
          k.turn(turnId),
          fence,
          status,
          reason ?? '',
          Date.now(),
        )) as [number, number];
        if (ok !== 1) throw new StaleFenceError(sessionId, fence, current);
      },
      async requestCancel(turnId) {
        await redis.set(k.cancel(turnId), '1', 'PX', turnTtl);
      },
      async isCancelRequested(turnId) {
        return (await redis.exists(k.cancel(turnId))) === 1;
      },
      async touchViewer(turnId, now) {
        await redis.set(k.viewer(turnId), String(now), 'PX', turnTtl);
      },
      async lastViewerAt(turnId) {
        return Number((await redis.get(k.viewer(turnId))) ?? 0);
      },
    },
    events: {
      async append(sessionId, turnId, fence, draft: AgentEventDraft) {
        const body = JSON.stringify({ turnId, ...draft }).slice(1);
        const [seq, current] = (await redis.eval(
          APPEND,
          3,
          k.fence(sessionId),
          k.log(turnId),
          k.closed(turnId),
          fence,
          body,
          turnTtl,
          draft.type === 'turn_end' ? '1' : '0',
          k.eventsChannel(turnId),
        )) as [number, number];
        if (seq === -1) throw new StaleFenceError(sessionId, fence, current);
        if (seq === -2) throw new TurnClosedError(turnId);
        return { ...draft, turnId, seq } as AgentEvent;
      },
      async read(turnId, afterSeq) {
        const items = await redis.lrange(k.log(turnId), Math.max(0, afterSeq), -1);
        return items.map((item) => JSON.parse(item) as AgentEvent);
      },
      subscribe: (turnId, listener) =>
        listen(k.eventsChannel(turnId), (message) => listener(JSON.parse(message) as AgentEvent)),
    },
    control: {
      async publish(turnId, message: ControlMessage) {
        await redis.publish(k.controlChannel(turnId), JSON.stringify(message));
      },
      subscribe: (turnId, listener) =>
        listen(k.controlChannel(turnId), (message) => listener(JSON.parse(message) as ControlMessage)),
    },
    idempotency: {
      async claim(key, turnId, requestHash, ttlMs): Promise<IdempotencyClaim> {
        for (let attempt = 0; attempt < 3; attempt++) {
          const ok = await redis.set(k.idem(key), JSON.stringify({ turnId, requestHash }), 'PX', ttlMs, 'NX');
          if (ok === 'OK') return { claimed: true };
          const raw = await redis.get(k.idem(key));
          if (raw) {
            const existing = JSON.parse(raw) as { turnId: string; requestHash: string };
            return { claimed: false, turnId: existing.turnId, requestHash: existing.requestHash };
          }
        }
        throw new Error('idempotency claim did not settle');
      },
      async forget(key, turnId) {
        await redis.eval(FORGET, 1, k.idem(key), turnId);
      },
    },
    limits: {
      async hit(key, limit, windowMs) {
        const [count, ttl] = (await redis.eval(HIT, 1, k.rate(key), windowMs)) as [number, number];
        if (count > limit) return { allowed: false, retryAfterMs: Math.max(0, ttl) };
        return { allowed: true, retryAfterMs: 0 };
      },
      async acquireSlot(key, slotId, max, ttlMs, now) {
        const ok = await redis.eval(ACQUIRE_SLOT, 1, k.slots(key), now, slotId, max, now + ttlMs, ttlMs);
        return Number(ok) === 1;
      },
      async releaseSlot(key, slotId) {
        await redis.zrem(k.slots(key), slotId);
      },
    },
    async close() {
      listeners.clear();
      subscriber.disconnect();
      if (ownsClient) await redis.quit().catch(() => undefined);
    },
  };
}
