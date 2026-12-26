import type {
  AgentEvent,
  AgentEventDraft,
  FinalTurnStatus,
  RejectReason,
  SessionScope,
  TurnStatus,
  UiActionOutcome,
} from '@embedded-agent-kit/protocol';
import type { TranscriptEntry } from '../model/port.js';

/**
 * State lives behind these ports so any replica can serve any request.
 * Two adapters implement them: in-memory (single process, tests, demo) and
 * Redis (multiple replicas). Both pass the same contract tests.
 *
 * Fencing: every lock grant carries a token from a per-session counter that
 * only goes up. Writes that matter (events, transcript, turn status) carry
 * the token, and the store rejects any token that is not the session's
 * latest. A holder that stalled past its lease cannot corrupt state written
 * by the holder that replaced it.
 */

export interface SessionRecord {
  id: string;
  appId: string;
  userId: string;
  createdAt: number;
  expiresAt: number;
  /** Frozen at session start. */
  scope: SessionScope;
  /** Frozen at session start: byte-identical on every turn. */
  systemPrompt: string;
}

export interface TurnRecord {
  id: string;
  sessionId: string;
  userId: string;
  status: TurnStatus;
  reason?: string;
  /** Fencing token of the lock grant that started the turn. */
  fence: number;
  createdAt: number;
  updatedAt: number;
  requestHash: string;
}

export interface Observation {
  turnId: string;
  actionId: string;
  outcome: UiActionOutcome;
  reason?: RejectReason;
}

export interface LockGrant {
  token: number;
  holder: string;
  expiresAt: number;
}

export type ControlMessage =
  | { type: 'cancel' }
  | { type: 'ui_result'; actionId: string; outcome: UiActionOutcome; reason?: RejectReason };

export type Unsubscribe = () => void;

export interface SessionStore {
  create(session: SessionRecord): Promise<void>;
  get(sessionId: string): Promise<SessionRecord | null>;
  getTranscript(sessionId: string): Promise<TranscriptEntry[]>;
  /** Fenced. */
  putTranscript(sessionId: string, entries: TranscriptEntry[], fence: number): Promise<void>;
  getActiveTurn(sessionId: string): Promise<string | null>;
  /** Fenced. */
  setActiveTurn(sessionId: string, turnId: string, fence: number): Promise<void>;
  addObservation(sessionId: string, observation: Observation): Promise<void>;
  takeObservations(sessionId: string): Promise<Observation[]>;
}

export interface LockStore {
  /** Take the session's turn lock if free or expired. Returns null if held. */
  acquire(sessionId: string, holder: string, ttlMs: number): Promise<LockGrant | null>;
  /** Extend the lease. False if the token no longer holds the lock. */
  renew(sessionId: string, token: number, ttlMs: number): Promise<boolean>;
  /** Release if the token still holds the lock. */
  release(sessionId: string, token: number): Promise<boolean>;
  /** The latest token issued for the session (0 if none). */
  currentFence(sessionId: string): Promise<number>;
}

export interface TurnStore {
  create(turn: TurnRecord): Promise<void>;
  get(turnId: string): Promise<TurnRecord | null>;
  /** Fenced. Moves a running turn to a final status. */
  finish(turnId: string, status: FinalTurnStatus, reason: string | undefined, fence: number): Promise<void>;
  requestCancel(turnId: string): Promise<void>;
  isCancelRequested(turnId: string): Promise<boolean>;
  /** A client is attached to the turn's stream (called on connect and on every heartbeat). */
  touchViewer(turnId: string, now: number): Promise<void>;
  lastViewerAt(turnId: string): Promise<number>;
}

export interface EventLog {
  /**
   * Fenced. Assigns the next `seq` atomically and publishes the event to
   * live subscribers on every replica. Rejects writes after `turn_end`.
   */
  append(sessionId: string, turnId: string, fence: number, draft: AgentEventDraft): Promise<AgentEvent>;
  /** Events with `seq > afterSeq`, in order. */
  read(turnId: string, afterSeq: number): Promise<AgentEvent[]>;
  /** Live events as they are appended (at-most-once; pair with `read`). */
  subscribe(turnId: string, listener: (event: AgentEvent) => void): Promise<Unsubscribe>;
}

export interface ControlChannel {
  publish(turnId: string, message: ControlMessage): Promise<void>;
  subscribe(turnId: string, listener: (message: ControlMessage) => void): Promise<Unsubscribe>;
}

export type IdempotencyClaim =
  | { claimed: true }
  | { claimed: false; turnId: string; requestHash: string };

export interface IdempotencyStore {
  claim(key: string, turnId: string, requestHash: string, ttlMs: number): Promise<IdempotencyClaim>;
  /** Drop a claim whose turn never started. Compare-and-delete on turnId. */
  forget(key: string, turnId: string): Promise<void>;
}

export interface LimitStore {
  /** Fixed-window counter. */
  hit(key: string, limit: number, windowMs: number, now: number): Promise<{ allowed: boolean; retryAfterMs: number }>;
  /** Take one of `max` concurrent slots. Slots expire after `ttlMs` as a safety net. */
  acquireSlot(key: string, slotId: string, max: number, ttlMs: number, now: number): Promise<boolean>;
  releaseSlot(key: string, slotId: string): Promise<void>;
}

export interface StatePort {
  readonly kind: 'memory' | 'redis';
  sessions: SessionStore;
  locks: LockStore;
  turns: TurnStore;
  events: EventLog;
  control: ControlChannel;
  idempotency: IdempotencyStore;
  limits: LimitStore;
  close(): Promise<void>;
}
