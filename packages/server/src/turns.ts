import {
  type AgentEvent,
  type AgentEventDraft,
  type DeclaredTarget,
  type FinalTurnStatus,
  type PostMessageRequest,
  type RejectReason,
  type SessionScope,
  type TurnStatus,
  type UiActionReport,
  UiAction,
} from '@embedded-agent-kit/protocol';
import { z } from 'zod';
import type { AppRegistry } from './config.js';
import { HttpError, StaleFenceError, TurnClosedError } from './errors.js';
import { newId, sha256, stableStringify } from './ids.js';
import type { Logger } from './logger.js';
import type {
  AssistantEntry,
  ModelPort,
  ModelToolSpec,
  ToolCall,
  ToolResult,
  TranscriptEntry,
  UserEntry,
} from './model/port.js';
import { renderDataBlock, sanitizePageContext } from './page-context.js';
import { effectiveScope, scopeAllowsTool } from './scope.js';
import type { ControlMessage, SessionRecord, StatePort } from './state/ports.js';
import { jsonSchemaOf, PAGE_ACTION_TOOL, PageActionInput, SUGGEST_TOOL, SuggestInput, type ToolRegistry } from './tools.js';

export interface TurnManagerOptions {
  /** Identifies this process in lock holders and logs. */
  replicaId?: string;
  /** Turn lock lease; renewed every third of it while the turn runs. */
  lockTtlMs?: number;
  /** How long a turn keeps running with no client attached. */
  detachGraceMs?: number;
  /** How often the watchdog checks for cancel requests and attached clients. */
  watchdogMs?: number;
  maxTurnMs?: number;
  maxModelSteps?: number;
  toolTimeoutMs?: number;
  idempotencyTtlMs?: number;
  messagesPerMinute?: number;
  maxConcurrentTurnsPerUser?: number;
  /** Coalesce text deltas for this long before writing an event (0 = every chunk). */
  textFlushMs?: number;
}

export interface TurnManagerDeps {
  state: StatePort;
  model: ModelPort;
  tools: ToolRegistry;
  apps: AppRegistry;
  logger: Logger;
  now?: () => number;
}

type AbortCause = 'cancelled' | 'client_gone' | 'timeout' | 'server_shutdown' | 'lease_lost';

class TurnAbort extends Error {
  constructor(readonly cause_: AbortCause) {
    super(`turn aborted: ${cause_}`);
    this.name = 'TurnAbort';
  }
}

interface RunningTurn {
  turnId: string;
  session: SessionRecord;
  request: PostMessageRequest;
  fence: number;
  controller: AbortController;
  cause?: AbortCause;
  leaseLost: boolean;
  entries: TranscriptEntry[];
  partialText: string;
  declaredTargets: DeclaredTarget[];
  startedAt: number;
  done: Promise<void>;
  abort(cause: AbortCause): void;
}

export interface StartResult {
  turnId: string;
  replayed: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Close tool calls that never got results, so the transcript stays valid. */
function closeOpenCalls(entries: TranscriptEntry[]): void {
  const last = entries[entries.length - 1];
  if (last?.role === 'assistant' && last.toolCalls.length) {
    entries.push({
      role: 'tool_results',
      results: last.toolCalls.map((call) => ({ callId: call.id, content: 'Interrupted before it ran.', isError: true })),
    });
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * Runs turns. A turn is not tied to the HTTP request that started it: it
 * runs detached, writes every event to the shared log, and stops only when
 * it finishes, is cancelled, times out, the server shuts down, or no client
 * has been attached for the grace period.
 */
export class TurnManager {
  readonly running = new Map<string, RunningTurn>();
  private draining = false;
  private readonly o: Required<TurnManagerOptions>;
  private readonly now: () => number;

  constructor(
    private readonly deps: TurnManagerDeps,
    options: TurnManagerOptions = {},
  ) {
    const detachGraceMs = options.detachGraceMs ?? 30_000;
    this.o = {
      replicaId: options.replicaId ?? newId('replica'),
      lockTtlMs: options.lockTtlMs ?? 15_000,
      detachGraceMs,
      watchdogMs: options.watchdogMs ?? Math.max(10, Math.min(1000, Math.floor(detachGraceMs / 3))),
      maxTurnMs: options.maxTurnMs ?? 120_000,
      maxModelSteps: options.maxModelSteps ?? 6,
      toolTimeoutMs: options.toolTimeoutMs ?? 15_000,
      idempotencyTtlMs: options.idempotencyTtlMs ?? 24 * 60 * 60 * 1000,
      messagesPerMinute: options.messagesPerMinute ?? 20,
      maxConcurrentTurnsPerUser: options.maxConcurrentTurnsPerUser ?? 2,
      textFlushMs: options.textFlushMs ?? 40,
    };
    this.now = deps.now ?? Date.now;
  }

  get options(): Readonly<Required<TurnManagerOptions>> {
    return this.o;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  // -------------------------------------------------------------------------
  // Starting a turn
  // -------------------------------------------------------------------------

  async start(session: SessionRecord, request: PostMessageRequest, idempotencyKey?: string): Promise<StartResult> {
    if (this.draining) {
      throw new HttpError(503, 'shutting_down', 'server is shutting down; retry', { 'retry-after': '1' });
    }
    const { state, apps } = this.deps;
    const userId = session.userId;
    const requestHash = sha256(stableStringify({ text: request.text, pageContext: request.pageContext ?? null }));
    const turnId = newId('turn');

    let idemKey: string | undefined;
    if (idempotencyKey) {
      idemKey = `${userId}:${session.id}:${idempotencyKey}`;
      const claim = await state.idempotency.claim(idemKey, turnId, requestHash, this.o.idempotencyTtlMs);
      if (!claim.claimed) {
        if (claim.requestHash !== requestHash) {
          throw new HttpError(422, 'idempotency_key_reused', 'this Idempotency-Key was used with a different request');
        }
        return { turnId: await this.awaitTurnRecord(claim.turnId), replayed: true };
      }
    }

    let slotHeld = false;
    try {
      const app = apps.get(session.appId);
      const perMinute = app?.limits.messagesPerMinute ?? this.o.messagesPerMinute;
      const rate = await state.limits.hit(`msg:${userId}`, perMinute, 60_000, this.now());
      if (!rate.allowed) {
        throw new HttpError(429, 'rate_limited', 'too many messages; slow down', {
          'retry-after': String(Math.max(1, Math.ceil(rate.retryAfterMs / 1000))),
        });
      }
      const maxConcurrent = app?.limits.maxConcurrentTurnsPerUser ?? this.o.maxConcurrentTurnsPerUser;
      const slotTtl = this.o.maxTurnMs + this.o.detachGraceMs + this.o.lockTtlMs;
      slotHeld = await state.limits.acquireSlot(`turns:${userId}`, turnId, maxConcurrent, slotTtl, this.now());
      if (!slotHeld) {
        throw new HttpError(429, 'too_many_concurrent_turns', `at most ${maxConcurrent} turns may run at once`, {
          'retry-after': '2',
        });
      }

      const grant = await state.locks.acquire(session.id, `${this.o.replicaId}:${turnId}`, this.o.lockTtlMs);
      if (!grant) throw new HttpError(409, 'turn_in_progress', 'another turn is running in this session');
      try {
        await this.takeOver(session.id, grant.token);
        const at = this.now();
        await state.turns.create({
          id: turnId,
          sessionId: session.id,
          userId,
          status: 'running',
          fence: grant.token,
          createdAt: at,
          updatedAt: at,
          requestHash,
        });
        await state.sessions.setActiveTurn(session.id, turnId, grant.token);
        await state.turns.touchViewer(turnId, at);
        await state.events.append(session.id, turnId, grant.token, { type: 'turn_start', sessionId: session.id });
      } catch (error) {
        await state.locks.release(session.id, grant.token).catch(() => false);
        throw error;
      }
      this.launch(session, request, turnId, grant.token);
      return { turnId, replayed: false };
    } catch (error) {
      if (slotHeld) await state.limits.releaseSlot(`turns:${userId}`, turnId).catch(() => undefined);
      if (idemKey) await state.idempotency.forget(idemKey, turnId).catch(() => undefined);
      throw error;
    }
  }

  /** A replayed key may race the original request; wait for its turn record. */
  private async awaitTurnRecord(turnId: string): Promise<string> {
    for (let i = 0; i < 40; i++) {
      if (await this.deps.state.turns.get(turnId)) return turnId;
      await sleep(50);
    }
    throw new HttpError(409, 'turn_in_progress', 'the original request is still starting; retry');
  }

  /**
   * The previous holder's lease expired while its turn was still running
   * (stalled or crashed replica). Close that turn with our newer token, so
   * its followers get a definite end and its late writes are rejected.
   */
  private async takeOver(sessionId: string, token: number): Promise<void> {
    const { state, logger } = this.deps;
    const previousId = await state.sessions.getActiveTurn(sessionId);
    if (!previousId) return;
    const previous = await state.turns.get(previousId);
    if (!previous || previous.status !== 'running') return;
    logger.warn('taking over a turn whose lease expired', { turnId: previousId, sessionId });
    this.running.get(previousId)?.abort('lease_lost');
    try {
      await state.events.append(sessionId, previousId, token, {
        type: 'turn_end',
        status: 'aborted',
        reason: 'lease_expired',
      });
    } catch (error) {
      if (!(error instanceof TurnClosedError)) throw error;
    }
    await state.turns.finish(previousId, 'aborted', 'lease_expired', token);
    await state.limits.releaseSlot(`turns:${previous.userId}`, previousId).catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Running a turn
  // -------------------------------------------------------------------------

  private launch(session: SessionRecord, request: PostMessageRequest, turnId: string, fence: number): void {
    const controller = new AbortController();
    const rt: RunningTurn = {
      turnId,
      session,
      request,
      fence,
      controller,
      leaseLost: false,
      entries: [],
      partialText: '',
      declaredTargets: [],
      startedAt: this.now(),
      done: Promise.resolve(),
      abort(cause) {
        if (controller.signal.aborted) return;
        rt.cause = cause;
        if (cause === 'lease_lost') rt.leaseLost = true;
        controller.abort(new TurnAbort(cause));
      },
    };
    this.running.set(turnId, rt);
    rt.done = this.run(rt).finally(() => this.running.delete(turnId));
  }

  private emit(rt: RunningTurn, draft: AgentEventDraft): Promise<AgentEvent> {
    return this.deps.state.events.append(rt.session.id, rt.turnId, rt.fence, draft);
  }

  private async run(rt: RunningTurn): Promise<void> {
    const { state } = this.deps;
    const logger = this.deps.logger.child({ turnId: rt.turnId, sessionId: rt.session.id });
    const sessionId = rt.session.id;

    const unsubscribe = await state.control.subscribe(rt.turnId, (message: ControlMessage) => {
      if (message.type === 'cancel') rt.abort('cancelled');
      else void this.recordUiResult(rt, message);
    });
    const renew = setInterval(() => {
      state.locks
        .renew(sessionId, rt.fence, this.o.lockTtlMs)
        .then((ok) => {
          if (!ok) rt.abort('lease_lost');
        })
        .catch(() => undefined);
    }, Math.max(10, Math.floor(this.o.lockTtlMs / 3)));
    const watchdog = setInterval(() => {
      Promise.all([state.turns.isCancelRequested(rt.turnId), state.turns.lastViewerAt(rt.turnId)])
        .then(([cancelled, lastViewer]) => {
          if (cancelled) rt.abort('cancelled');
          else if (this.now() - lastViewer > this.o.detachGraceMs) rt.abort('client_gone');
        })
        .catch(() => undefined);
    }, this.o.watchdogMs);
    const deadline = setTimeout(() => rt.abort('timeout'), this.o.maxTurnMs);

    let status: FinalTurnStatus = 'completed';
    let reason: string | undefined;
    try {
      await this.execute(rt);
    } catch (error) {
      if (rt.cause) {
        status = rt.cause === 'cancelled' ? 'cancelled' : 'aborted';
        reason = rt.cause;
      } else if (error instanceof StaleFenceError || error instanceof TurnClosedError) {
        rt.leaseLost = true;
        status = 'aborted';
        reason = 'lease_lost';
      } else {
        status = 'failed';
        reason = 'internal';
        logger.error('turn failed', { error });
        await this.emit(rt, {
          type: 'error',
          code: 'internal',
          message: 'The assistant hit an error. Please try again.',
          retryable: true,
        }).catch(() => undefined);
      }
      if (!rt.leaseLost) await this.persistPartial(rt).catch(() => undefined);
    } finally {
      clearInterval(renew);
      clearInterval(watchdog);
      clearTimeout(deadline);
      unsubscribe();
    }

    if (!rt.leaseLost) {
      try {
        await this.emit(rt, { type: 'turn_end', status, ...(reason ? { reason } : {}) });
        await state.turns.finish(rt.turnId, status, reason, rt.fence);
      } catch (error) {
        if (error instanceof StaleFenceError || error instanceof TurnClosedError) {
          logger.warn('turn end rejected: a newer lock holder exists', { error });
        } else {
          logger.error('could not record turn end', { error });
        }
      }
      await state.locks.release(sessionId, rt.fence).catch(() => false);
    } else {
      logger.warn('turn stopped without writing: lease lost', { status });
    }
    await state.limits.releaseSlot(`turns:${rt.session.userId}`, rt.turnId).catch(() => undefined);
    logger.info('turn finished', { status, reason, durationMs: this.now() - rt.startedAt });
  }

  private async execute(rt: RunningTurn): Promise<void> {
    const { state, model, apps } = this.deps;
    const { session, request } = rt;
    const signal = rt.controller.signal;

    const transcript = await state.sessions.getTranscript(session.id);
    const observations = await state.sessions.takeObservations(session.id);
    const pageContext = sanitizePageContext(request.pageContext);
    const user: UserEntry = { role: 'user', text: request.text };
    if (pageContext) user.pageContext = renderDataBlock('page_context', pageContext);
    if (observations.length) {
      user.observations = renderDataBlock(
        'observations',
        observations.map(({ actionId, outcome, reason }) => ({ actionId, outcome, ...(reason ? { reason } : {}) })),
      );
    }
    rt.entries = [...transcript, user];
    rt.declaredTargets = pageContext?.targets ?? [];
    const tools = this.modelTools(session.scope);

    for (let step = 0; step < this.o.maxModelSteps; step++) {
      signal.throwIfAborted();
      const assistant = await this.modelStep(rt, tools);
      rt.entries.push(assistant);
      if (!assistant.toolCalls.length) break;
      // Revocations apply now; additions made after the session started never do.
      const scope = effectiveScope(session.scope, apps.get(session.appId));
      const results: ToolResult[] = [];
      for (const call of assistant.toolCalls) {
        signal.throwIfAborted();
        results.push(await this.runToolCall(rt, call, scope));
      }
      rt.entries.push({ role: 'tool_results', results });
    }
    closeOpenCalls(rt.entries);
    await state.sessions.putTranscript(session.id, rt.entries, rt.fence);
  }

  private async persistPartial(rt: RunningTurn): Promise<void> {
    if (!rt.entries.length) return;
    const entries = [...rt.entries];
    closeOpenCalls(entries);
    if (rt.partialText) {
      entries.push({ role: 'assistant', text: `${rt.partialText} [interrupted]`, toolCalls: [] });
    }
    await this.deps.state.sessions.putTranscript(rt.session.id, entries, rt.fence);
  }

  private async modelStep(rt: RunningTurn, tools: ModelToolSpec[]): Promise<AssistantEntry> {
    const signal = rt.controller.signal;
    let message: AssistantEntry | undefined;
    let stopReason: string | undefined;
    let buffer = '';
    let lastFlush = this.now();
    const flush = async () => {
      if (!buffer) return;
      const text = buffer;
      buffer = '';
      lastFlush = this.now();
      await this.emit(rt, { type: 'text_delta', text });
    };

    rt.partialText = '';
    for await (const event of this.deps.model.step(
      { system: rt.session.systemPrompt, tools, transcript: rt.entries },
      signal,
    )) {
      signal.throwIfAborted();
      if (event.type === 'text') {
        if (!event.text) continue;
        rt.partialText += event.text;
        buffer += event.text;
        if (this.o.textFlushMs === 0 || buffer.length >= 200 || this.now() - lastFlush >= this.o.textFlushMs) {
          await flush();
        }
      } else {
        message = event.message;
        stopReason = event.stopReason;
      }
    }
    await flush();
    rt.partialText = '';
    if (!message) throw new Error('model stream ended without a message');
    if (stopReason === 'refusal') {
      await this.emit(rt, {
        type: 'error',
        code: 'model_declined',
        message: 'The assistant could not help with that request.',
        retryable: false,
      });
    } else if (stopReason === 'max_tokens') {
      await this.emit(rt, {
        type: 'error',
        code: 'output_truncated',
        message: 'The answer was cut short.',
        retryable: true,
      });
    }
    return message;
  }

  /** Tool list the model sees. Built from the frozen scope, so it is stable for the session. */
  private modelTools(scope: SessionScope): ModelToolSpec[] {
    const specs: ModelToolSpec[] = [];
    for (const { name } of scope.tools) {
      const tool = this.deps.tools.get(name);
      if (tool) specs.push({ name, description: tool.description, inputSchema: jsonSchemaOf(tool.input) });
    }
    if (scope.pageActions.enabled && scope.pageActions.kinds.length) {
      const kinds = scope.pageActions.kinds as [string, ...string[]];
      specs.push({
        name: PAGE_ACTION_TOOL,
        description:
          `Propose one action on the user's page (${kinds.join(', ')}). Use only target ids listed in ` +
          'page_context.targets with that action. The browser checks the live page and may refuse; ' +
          'clicks that submit or change data need the user to confirm. `value` is required for fill.',
        inputSchema: jsonSchemaOf(PageActionInput.extend({ kind: z.enum(kinds) })),
      });
    }
    specs.push({
      name: SUGGEST_TOOL,
      description: 'Offer the user up to four short follow-up replies, shown as buttons.',
      inputSchema: jsonSchemaOf(SuggestInput),
    });
    return specs;
  }

  private errorResult(call: ToolCall, message: string): ToolResult {
    return { callId: call.id, content: message, isError: true };
  }

  private async runToolCall(rt: RunningTurn, call: ToolCall, scope: SessionScope): Promise<ToolResult> {
    const logger = this.deps.logger.child({ turnId: rt.turnId, sessionId: rt.session.id });
    if (call.name === PAGE_ACTION_TOOL) return this.proposePageAction(rt, call, scope);
    if (call.name === SUGGEST_TOOL) {
      const parsed = SuggestInput.safeParse(call.input);
      if (!parsed.success) return this.errorResult(call, 'Invalid suggestions: give 1 to 4 short strings.');
      await this.emit(rt, { type: 'suggestions', items: parsed.data.items });
      return { callId: call.id, content: 'Shown to the user.', isError: false };
    }

    const tool = this.deps.tools.get(call.name);
    if (!tool || !scopeAllowsTool(scope, call.name)) {
      logger.warn('tool call refused: not in session scope', { tool: call.name });
      return this.errorResult(call, 'This tool is not available in this session.');
    }
    const parsed = tool.input.safeParse(call.input);
    if (!parsed.success) {
      return this.errorResult(call, `Invalid input: ${parsed.error.issues[0]?.message ?? 'does not match the schema'}`);
    }

    const signal = rt.controller.signal;
    const activityId = newId('act');
    await this.emit(rt, { type: 'tool_activity', activityId, label: tool.label, status: 'started' });
    try {
      const output = await withTimeout(
        tool.run(parsed.data, { userId: rt.session.userId, sessionId: rt.session.id, appId: rt.session.appId, signal }),
        tool.timeoutMs ?? this.o.toolTimeoutMs,
        signal,
      );
      await this.emit(rt, { type: 'tool_activity', activityId, label: tool.label, status: 'completed' });
      const content = JSON.stringify(output ?? null);
      return { callId: call.id, content: content.length > 20_000 ? `${content.slice(0, 20_000)}…` : content, isError: false };
    } catch (error) {
      if (signal.aborted) throw error;
      logger.warn('tool failed', { tool: call.name, error });
      await this.emit(rt, { type: 'tool_activity', activityId, label: tool.label, status: 'failed' });
      return this.errorResult(call, 'The tool failed. Tell the user this step could not be completed.');
    }
  }

  private async proposePageAction(rt: RunningTurn, call: ToolCall, scope: SessionScope): Promise<ToolResult> {
    const parsed = PageActionInput.safeParse(call.input);
    if (!parsed.success) return this.errorResult(call, 'Invalid page action.');
    const input = parsed.data;
    const actionId = newId('act');
    const reject = async (reason: RejectReason, message: string): Promise<ToolResult> => {
      await this.emit(rt, { type: 'ui_action_result', actionId, outcome: 'rejected', reason });
      return this.errorResult(call, message);
    };

    if (!scope.pageActions.enabled) return reject('page_actions_disabled', 'Page actions are disabled in this session.');
    if (!scope.pageActions.kinds.includes(input.kind)) {
      return reject('kind_not_allowed', `The ${input.kind} action is not allowed in this session.`);
    }
    const target = rt.declaredTargets.find((candidate) => candidate.id === input.targetId);
    if (!target || !target.actions.includes(input.kind)) {
      return reject('not_allowlisted', `The page does not offer "${input.targetId}" for ${input.kind}.`);
    }
    const action = UiAction.safeParse({
      kind: input.kind,
      actionId,
      targetId: input.targetId,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.kind === 'fill' ? { value: input.value } : {}),
    });
    if (!action.success) return reject('invalid_action', 'Invalid page action (fill needs a value).');

    await this.emit(rt, { type: 'ui_action', action: action.data });
    return {
      callId: call.id,
      content: JSON.stringify({
        status: 'proposed',
        actionId,
        note: 'The browser checks and runs it. Its outcome arrives as an observation; do not assume it ran.',
      }),
      isError: false,
    };
  }

  private async recordUiResult(rt: RunningTurn, message: Extract<ControlMessage, { type: 'ui_result' }>) {
    try {
      await this.emit(rt, {
        type: 'ui_action_result',
        actionId: message.actionId,
        outcome: message.outcome,
        ...(message.reason ? { reason: message.reason } : {}),
      });
    } catch {
      // The turn already ended; the observation is still stored for the next turn.
    }
  }

  // -------------------------------------------------------------------------
  // Requests about a turn
  // -------------------------------------------------------------------------

  async cancel(session: SessionRecord, turnId: string): Promise<TurnStatus> {
    const { state } = this.deps;
    const turn = await state.turns.get(turnId);
    if (!turn || turn.sessionId !== session.id) throw new HttpError(404, 'not_found', 'turn not found');
    if (turn.status !== 'running') return turn.status;
    await state.turns.requestCancel(turnId);
    await state.control.publish(turnId, { type: 'cancel' });
    this.running.get(turnId)?.abort('cancelled');
    return 'running';
  }

  async reportUiResult(session: SessionRecord, turnId: string, report: UiActionReport): Promise<void> {
    const { state } = this.deps;
    const turn = await state.turns.get(turnId);
    if (!turn || turn.sessionId !== session.id) throw new HttpError(404, 'not_found', 'turn not found');
    await state.sessions.addObservation(session.id, {
      turnId,
      actionId: report.actionId,
      outcome: report.outcome,
      ...(report.reason ? { reason: report.reason } : {}),
    });
    if (turn.status === 'running') {
      await state.control.publish(turnId, {
        type: 'ui_result',
        actionId: report.actionId,
        outcome: report.outcome,
        ...(report.reason ? { reason: report.reason } : {}),
      });
    }
  }

  /**
   * Called by idle followers. If the turn is still marked running but no
   * live holder renews its lease (the replica died), close it as aborted.
   */
  async reapIfOrphaned(turnId: string): Promise<void> {
    if (this.running.has(turnId)) return;
    const { state } = this.deps;
    const turn = await state.turns.get(turnId);
    if (!turn || turn.status !== 'running') return;
    const grant = await state.locks.acquire(turn.sessionId, `${this.o.replicaId}:reaper`, this.o.lockTtlMs);
    if (!grant) return;
    try {
      await this.takeOver(turn.sessionId, grant.token);
    } finally {
      await state.locks.release(turn.sessionId, grant.token).catch(() => false);
    }
  }

  /** Stop accepting turns, let running ones finish for up to `timeoutMs`, then abort the rest. */
  async drain(timeoutMs: number): Promise<void> {
    this.draining = true;
    const pending = [...this.running.values()].map((rt) => rt.done);
    if (pending.length) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
    }
    const rest = [...this.running.values()];
    for (const rt of rest) rt.abort('server_shutdown');
    await Promise.allSettled(rest.map((rt) => rt.done));
  }
}
