import type { ErrorCode } from '@embedded-agent-kit/protocol';

/** An error that maps to an HTTP response with a stable error code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * A write carried a fencing token older than the session's current one: a
 * newer lock holder exists, so this writer must stop.
 */
export class StaleFenceError extends Error {
  constructor(
    readonly sessionId: string,
    readonly token: number,
    readonly current: number,
  ) {
    super(`stale fencing token ${token} for session ${sessionId} (current ${current})`);
    this.name = 'StaleFenceError';
  }
}

/** A write to a turn that already ended. */
export class TurnClosedError extends Error {
  constructor(readonly turnId: string) {
    super(`turn ${turnId} is closed`);
    this.name = 'TurnClosedError';
  }
}
