import { EventEmitter } from 'node:events';
import type { AgentEvent, AgentEventDraft, FinalTurnStatus } from '@embedded-agent-kit/protocol';
import { StaleFenceError, TurnClosedError } from '../errors.js';
import type { TranscriptEntry } from '../model/port.js';
import type {
  ControlMessage,
  IdempotencyClaim,
  LockGrant,
  Observation,
  SessionRecord,
  StatePort,
  TurnRecord,
} from './ports.js';

export interface MemoryStateOptions {
  now?: () => number;
}

interface LockEntry {
  token: number;
  holder: string;
  expiresAt: number;
}

/** Single-process state. Same semantics as the Redis adapter. */
export function createMemoryState(options: MemoryStateOptions = {}): StatePort {
  const now = options.now ?? Date.now;
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  const sessions = new Map<string, SessionRecord>();
  const transcripts = new Map<string, TranscriptEntry[]>();
  const activeTurns = new Map<string, string>();
  const observations = new Map<string, Observation[]>();
  const fences = new Map<string, number>();
  const locks = new Map<string, LockEntry>();
  const turns = new Map<string, TurnRecord>();
  const cancels = new Set<string>();
  const viewers = new Map<string, number>();
  const logs = new Map<string, AgentEvent[]>();
  const closed = new Set<string>();
  const idempotency = new Map<string, { turnId: string; requestHash: string; expiresAt: number }>();
  const windows = new Map<string, { count: number; resetAt: number }>();
  const slots = new Map<string, Map<string, number>>();

  const checkFence = (sessionId: string, fence: number) => {
    const current = fences.get(sessionId) ?? 0;
    if (fence !== current) throw new StaleFenceError(sessionId, fence, current);
  };

  const emit = (channel: string, payload: unknown) => {
    for (const listener of bus.listeners(channel)) {
      try {
        (listener as (value: unknown) => void)(structuredClone(payload));
      } catch {
        // A failing subscriber must not break the writer.
      }
    }
  };

  const subscribe = async <T>(channel: string, listener: (value: T) => void) => {
    const wrapped = (value: unknown) => listener(value as T);
    bus.on(channel, wrapped);
    return () => {
      bus.off(channel, wrapped);
    };
  };

  return {
    kind: 'memory',
    sessions: {
      async create(session) {
        sessions.set(session.id, structuredClone(session));
      },
      async get(sessionId) {
        const session = sessions.get(sessionId);
        if (!session) return null;
        if (session.expiresAt <= now()) return null;
        return structuredClone(session);
      },
      async getTranscript(sessionId) {
        return structuredClone(transcripts.get(sessionId) ?? []);
      },
      async putTranscript(sessionId, entries, fence) {
        checkFence(sessionId, fence);
        transcripts.set(sessionId, structuredClone(entries));
      },
      async getActiveTurn(sessionId) {
        return activeTurns.get(sessionId) ?? null;
      },
      async setActiveTurn(sessionId, turnId, fence) {
        checkFence(sessionId, fence);
        activeTurns.set(sessionId, turnId);
      },
      async addObservation(sessionId, observation) {
        const list = observations.get(sessionId) ?? [];
        list.push({ ...observation });
        observations.set(sessionId, list.slice(-50));
      },
      async takeObservations(sessionId) {
        const list = observations.get(sessionId) ?? [];
        observations.delete(sessionId);
        return list;
      },
    },
    locks: {
      async acquire(sessionId, holder, ttlMs): Promise<LockGrant | null> {
        const existing = locks.get(sessionId);
        if (existing && existing.expiresAt > now()) return null;
        const token = (fences.get(sessionId) ?? 0) + 1;
        fences.set(sessionId, token);
        const grant = { token, holder, expiresAt: now() + ttlMs };
        locks.set(sessionId, grant);
        return { ...grant };
      },
      async renew(sessionId, token, ttlMs) {
        const existing = locks.get(sessionId);
        if (!existing || existing.token !== token || existing.expiresAt <= now()) return false;
        existing.expiresAt = now() + ttlMs;
        return true;
      },
      async release(sessionId, token) {
        const existing = locks.get(sessionId);
        if (!existing || existing.token !== token) return false;
        locks.delete(sessionId);
        return true;
      },
      async currentFence(sessionId) {
        return fences.get(sessionId) ?? 0;
      },
    },
    turns: {
      async create(turn) {
        turns.set(turn.id, structuredClone(turn));
      },
      async get(turnId) {
        const turn = turns.get(turnId);
        return turn ? structuredClone(turn) : null;
      },
      async finish(turnId, status: FinalTurnStatus, reason, fence) {
        const turn = turns.get(turnId);
        if (!turn) return;
        checkFence(turn.sessionId, fence);
        if (turn.status !== 'running') return;
        turn.status = status;
        if (reason) turn.reason = reason;
        turn.updatedAt = now();
      },
      async requestCancel(turnId) {
        cancels.add(turnId);
      },
      async isCancelRequested(turnId) {
        return cancels.has(turnId);
      },
      async touchViewer(turnId, at) {
        viewers.set(turnId, Math.max(viewers.get(turnId) ?? 0, at));
      },
      async lastViewerAt(turnId) {
        return viewers.get(turnId) ?? 0;
      },
    },
    events: {
      async append(sessionId, turnId, fence, draft: AgentEventDraft) {
        checkFence(sessionId, fence);
        if (closed.has(turnId)) throw new TurnClosedError(turnId);
        const log = logs.get(turnId) ?? [];
        const event = { ...draft, turnId, seq: log.length + 1 } as AgentEvent;
        log.push(structuredClone(event));
        logs.set(turnId, log);
        if (event.type === 'turn_end') closed.add(turnId);
        emit(`events:${turnId}`, event);
        return event;
      },
      async read(turnId, afterSeq) {
        return structuredClone((logs.get(turnId) ?? []).slice(Math.max(0, afterSeq)));
      },
      subscribe: (turnId, listener) => subscribe<AgentEvent>(`events:${turnId}`, listener),
    },
    control: {
      async publish(turnId, message: ControlMessage) {
        emit(`control:${turnId}`, message);
      },
      subscribe: (turnId, listener) => subscribe<ControlMessage>(`control:${turnId}`, listener),
    },
    idempotency: {
      async claim(key, turnId, requestHash, ttlMs): Promise<IdempotencyClaim> {
        const existing = idempotency.get(key);
        if (existing && existing.expiresAt > now()) {
          return { claimed: false, turnId: existing.turnId, requestHash: existing.requestHash };
        }
        idempotency.set(key, { turnId, requestHash, expiresAt: now() + ttlMs });
        return { claimed: true };
      },
      async forget(key, turnId) {
        if (idempotency.get(key)?.turnId === turnId) idempotency.delete(key);
      },
    },
    limits: {
      async hit(key, limit, windowMs, at) {
        const window = windows.get(key);
        if (!window || window.resetAt <= at) {
          windows.set(key, { count: 1, resetAt: at + windowMs });
          return { allowed: true, retryAfterMs: 0 };
        }
        window.count += 1;
        if (window.count > limit) return { allowed: false, retryAfterMs: window.resetAt - at };
        return { allowed: true, retryAfterMs: 0 };
      },
      async acquireSlot(key, slotId, max, ttlMs, at) {
        const held = slots.get(key) ?? new Map<string, number>();
        for (const [id, expiresAt] of held) if (expiresAt <= at) held.delete(id);
        if (held.has(slotId)) return true;
        if (held.size >= max) {
          slots.set(key, held);
          return false;
        }
        held.set(slotId, at + ttlMs);
        slots.set(key, held);
        return true;
      },
      async releaseSlot(key, slotId) {
        slots.get(key)?.delete(slotId);
      },
    },
    async close() {
      bus.removeAllListeners();
    },
  };
}
