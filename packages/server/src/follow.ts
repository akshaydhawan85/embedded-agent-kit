import type { AgentEvent } from '@embedded-agent-kit/protocol';
import type { EventLog } from './state/ports.js';

export interface FollowOptions {
  /** Re-read the log this often in case a live message was lost. */
  pollMs?: number;
  /** Called on every poll with no new events (used to reap orphaned turns). */
  onIdle?: () => Promise<void> | void;
}

/**
 * Replay a turn from `afterSeq`, then follow it live until `turn_end`.
 *
 * Subscribe first, then read the backlog, then drain live events, so an
 * event appended between the read and the subscribe is never lost. Every
 * event is emitted once, in `seq` order: anything at or below the last
 * emitted seq is skipped, and a gap triggers a re-read from the log.
 * Pub/sub is at-most-once, so a timer re-reads the log as a backstop.
 */
export async function* followTurn(
  log: EventLog,
  turnId: string,
  afterSeq: number,
  signal: AbortSignal,
  options: FollowOptions = {},
): AsyncGenerator<AgentEvent> {
  const pollMs = options.pollMs ?? 1000;
  const live: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  const unsubscribe = await log.subscribe(turnId, (event) => {
    live.push(event);
    wake?.();
  });
  const onAbort = () => wake?.();
  signal.addEventListener('abort', onAbort);

  let last = afterSeq;
  try {
    const fromLog = async function* (): AsyncGenerator<AgentEvent> {
      for (const event of await log.read(turnId, last)) {
        if (event.seq !== last + 1) break;
        last = event.seq;
        yield event;
      }
    };

    for await (const event of fromLog()) {
      yield event;
      if (event.type === 'turn_end') return;
    }

    while (!signal.aborted) {
      let progressed = false;
      while (live.length) {
        const event = live.shift()!;
        if (event.seq <= last) continue;
        if (event.seq > last + 1) {
          // Missed something: the log is the source of truth.
          live.length = 0;
          for await (const missed of fromLog()) {
            progressed = true;
            yield missed;
            if (missed.type === 'turn_end') return;
          }
          continue;
        }
        last = event.seq;
        progressed = true;
        yield event;
        if (event.type === 'turn_end') return;
      }
      if (signal.aborted) return;

      const timedOut = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          wake = null;
          resolve(true);
        }, pollMs);
        wake = () => {
          clearTimeout(timer);
          wake = null;
          resolve(false);
        };
        if (live.length || signal.aborted) wake();
      });

      if (timedOut && !progressed) {
        for await (const event of fromLog()) {
          progressed = true;
          yield event;
          if (event.type === 'turn_end') return;
        }
        if (!progressed) await options.onIdle?.();
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    unsubscribe();
  }
}
