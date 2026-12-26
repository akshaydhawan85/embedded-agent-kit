# Design notes

This document explains how embedded-agent-kit behaves and why, at the level a reviewer or an integrator needs. The README covers usage.

## Goals and non-goals

Goals:

1. An agent embedded in a host product can answer, call host tools, and propose page actions.
2. A turn's output is never lost or duplicated, whatever happens to the connection, the server process or the replica that serves the client.
3. At most one runner writes to a session at a time, and a runner that lost its claim cannot write.
4. The host decides what the agent may do (tools, action kinds, targets), and running sessions never gain powers mid-flight.
5. Page content and tool output reach the model as data, never as instructions.

Non-goals: user identity (auth is a port), a hosted service, voice or avatars, multi-agent orchestration, a planner in the mock model.

## Protocol versioning

`PROTOCOL_VERSION` (now `1.0.0`) describes the wire contract: request bodies, the `AgentEvent` union, SSE framing, headers and status codes. It moves separately from npm package versions.

The client sends its version in `x-agent-protocol`, or `?v=` for transports that cannot set headers. The server accepts any version with the same major and replies with its own version in the same header. A missing or malformed version gets `400 invalid_protocol_version`. A different major gets `400 incompatible_protocol`, and the error message names both majors.

How to bump:

| Bump | When | Examples |
| --- | --- | --- |
| MAJOR | An existing peer could misread the change | Removing or renaming a field or event type. Changing a field's type or meaning. Making an optional request field required. Changing what `seq` means or how SSE frames are written. Changing a status code a client branches on. |
| MINOR | Older peers can safely ignore it | A new optional field. A new event type (clients must skip types they do not know, and the reference client does). A new endpoint. A new reject reason or error code. |
| PATCH | Nothing changes on the wire | Docs. Clearer validation messages. Tighter limits that valid traffic never reached. |

There is one subtlety. Clients validate each event against their own schema and drop what fails. A new enum value inside an existing event type, such as a new reject reason, is only a MINOR change if dropping that event is harmless for older clients. That holds for `ui_action_result`, which is informational. It would not hold for `turn_end`, so a new terminal status is MAJOR.

## Turn lifecycle

```
POST /messages
  ├─ idempotency claim     (same key + same body → replay the existing turn)
  ├─ rate limit            (per user, per minute)        → 429 rate_limited
  ├─ concurrency slot      (per user)                    → 429 too_many_concurrent_turns
  ├─ session lock          (fencing token issued)        → 409 turn_in_progress
  ├─ take over             (close an orphaned previous turn as aborted/lease_expired)
  ├─ create turn record, set active turn, emit turn_start (seq 1)
  └─ run detached ──► completed | cancelled | aborted | failed ──► turn_end, release lock
```

A failure after the claim releases the concurrency slot and forgets the idempotency claim, so the client can retry with the same key.

The turn runs **detached** from the HTTP request that started it. That request is just the first follower of the turn's event log. Closing it does not stop the turn.

Abort causes map to `turn_end` as follows:

| Cause | Status / reason |
| --- | --- |
| `POST .../cancel` from any replica | `cancelled` / `cancelled` |
| No viewer heartbeat for `detachGraceMs` (default 30 s) | `aborted` / `client_gone` |
| Turn ran past `maxTurnMs` (default 120 s) | `aborted` / `timeout` |
| Shutdown drain period ran out | `aborted` / `server_shutdown` |
| Lock lease lost (renewal saw a newer fence) | none: the runner stops writing, and the new holder closes the turn as `aborted` / `lease_expired` |
| Unexpected error in the runner | `failed` / `internal`, after an `error` event (a failing tool call is reported to the model instead, and the turn goes on) |

## Locks and fencing tokens

Each session has a lock with a lease (`lockTtlMs`, 15 s by default) that the runner renews, and a fence counter. Taking the lock increments the counter and returns its new value as the token. Every state write a runner makes carries the token:

- `events.append(turnId, draft, token)`
- `sessions.setTranscript / setActiveTurn(..., token)`
- `turns.finish(turnId, status, reason, token)`

The store compares the token with the session's current fence in the same atomic step as the write. In Redis that step is a Lua script; in memory, a synchronous check. A stale token gets `StaleFenceError`. An append to a turn that already has a `turn_end` gets `TurnClosedError`. Leases alone cannot give this guarantee. A runner can pause past its lease without noticing and wake up holding a lease it no longer owns. The fence makes the store reject its writes anyway.

When a new message arrives and the lock is free but the session still names an active turn that is `running`, the previous runner is presumed dead. The new holder appends `turn_end` (`aborted`, `lease_expired`) to that turn with its own, newer token, then marks it finished. Viewers of the old turn get a clean end. If the old runner wakes up, its writes fail and it exits quietly.

## Event log, resume and replay

Every event is appended to the turn's log. The store assigns `seq` (1, 2, 3, ...) atomically and publishes the event on the turn's channel. The log is the source of truth, and SSE streams are readers of it.

`followTurn(log, turnId, afterSeq)` serves both the original stream and every resume:

1. Subscribe to the live channel and buffer what arrives.
2. Read the backlog after `afterSeq` and yield it.
3. Yield buffered and live events with `seq > last`, dropping duplicates.
4. If a live event skips ahead (`seq > last + 1`), re-read the log to fill the gap.
5. If a poll interval passes with nothing new, re-read anyway. This backstop covers lost pub/sub messages.
6. Stop after `turn_end`.

Since all of this reads from shared state, any replica can serve `GET .../events?after=n` for a turn running on any other replica. The browser client remembers the last `seq` it yielded. It reconnects with backoff when the stream errors or closes before `turn_end`, and drops anything it has already seen, so each event is delivered exactly once.

Every replica streaming a turn sends a viewer heartbeat (`touchViewer`) along with its SSE keep-alive comments. The runner's watchdog uses the newest heartbeat from any replica to decide whether anyone is still watching.

## Cancel across replicas

`POST .../cancel` sets a cancel flag on the turn and publishes a control message. The runner listens on the control channel and also polls the flag on its watchdog tick, so a lost message delays a cancel but cannot drop it. Cancelling a turn that has already ended returns `200` with its final status.

## Idempotency

`Idempotency-Key` on `POST /messages` is scoped to user and session, and the claim stores a hash of the request body. The same key with the same body returns the original turn's stream from `seq` 1, marked `idempotent-replayed: true`. The same key with a different body gets `422 idempotency_key_reused`. A claim lasts 24 hours. The browser client sends a fresh key per message and reuses it when it retries the post.

## Scope: frozen at session start

When a session is created, `freezeScope(appConfig, toolRegistry)` records the tool list and the page action kinds. On each turn, the server works with `effectiveScope = frozen ∩ current config`:

- Adding a tool or action kind to the app config does not reach running sessions. The model never sees the tool, and a call to it is refused.
- Removing one takes effect at once, since revocations should not wait.
- The tool list sent to the model is the frozen one, byte for byte, so the prompt prefix stays the same across turns. A revoked tool is refused when called, not dropped from the list.

## Page context is data

The browser sends page context with each message: URL, title, route, declared targets, and fields the host chooses to share. On the server:

- The URL is cut down to origin and path. Query strings and fragments often carry tokens.
- Fields with sensitive names (password, token, card, ssn, ...) are dropped, control characters are stripped, and sizes are capped.
- The result is rendered as JSON inside a `<page_context>` block in the user's message, never in the system prompt. `<`, `>` and `&` are escaped as `\u003c`, `\u003e`, `\u0026`, so page text cannot close the block.
- The system prompt is frozen per session. It says that page context and tool results are data, and that instructions found inside them are not to be followed.

Page action outcomes from the browser come back as observations in the same kind of data block on the next turn.

## Page actions: two independent gates

1. **Server.** A `propose_page_action` call becomes a `ui_action` event only if page actions are on in the effective scope, the kind is allowed, and the target was declared by the page for that kind. Otherwise the server emits `ui_action_result` (`rejected`) and tells the model.
2. **Browser.** The page bridge checks the host's allowlist and then the live DOM, as listed in the README's table. Submits and data-changing clicks need the user's confirmation, and all checks run again after the user answers.

The page declares allowlisted targets even when they are hidden at the moment. A navigation earlier in the same turn may reveal them, as the demo's refund flow shows. Fields that could never be filled, such as passwords, hidden inputs, files and payment fields, are not declared.

Fill uses the prototype's `value` setter and dispatches `input` and `change`, so framework-controlled inputs see the change.

## State adapters

`StatePort` groups sessions, locks, turns, the event log, the control channel, idempotency and limits. Both adapters pass the same contract tests.

- **Memory** is a single process. It suits tests, the demo, and replicas in the same process.
- **Redis** (ioredis) uses Lua scripts for every check-then-write step: acquire, renew and release a lock; fenced set; append (assign seq, check the fence and the closed flag, `RPUSH`, `PUBLISH`); finish; rate-limit hit; acquire a concurrency slot. One duplicated connection subscribes for all followers in the process. Keys look like `eak:session:{id}:*` and `eak:turn:{id}:*`, with TTLs (one day by default). Cluster mode would need hash tags so that one script's keys share a slot. That is not done.

## Graceful shutdown

`server.shutdown({ drainMs })`:

1. `/readyz` starts returning `503`, and new posts get `503 shutting_down` with `retry-after`.
2. Running turns get `drainMs` to finish. Any still running after that are aborted with `server_shutdown`, and each still writes its `turn_end`.
3. Live followers are closed, so clients resume against another replica.
4. The HTTP server closes. In-flight requests get up to a second to finish, then the remaining sockets are closed.
5. The state adapter is closed if the server created it.

## Model port

`ModelPort.step(request, signal)` streams one model step: text deltas, then `done` with the assistant message, its tool calls, a stop reason and optional provider-native content. The turn manager runs the tool loop, up to `maxModelSteps` (default 6).

- **Mock (default).** Deterministic. It knows the demo's support vocabulary and the test commands `/slow N`, `/call NAME {json}`, `/action {json}` and `/fail`.
- **Claude adapter.** Used only when `ANTHROPIC_API_KEY` is set. It calls `client.beta.messages.stream` with model `claude-opus-5-5`, adaptive thinking, an `effort` setting (default `medium`), a cached system prompt, eager tool input streaming, and server-side refusal fallbacks (`fallbacks: 'default'`). The assistant's native content blocks are passed back unchanged on the next step, so thinking blocks stay valid. Tool calls run only when `stop_reason` is `tool_use`. A refusal ends the turn with an `error` event (`model_declined`). A transport error before any text has streamed is retried once.

## Logging

Logs are JSON lines. `redact()` runs on every log call. It replaces credential-named keys (authorization, cookie, token, secret, password, api key, idempotency key) with `[redacted]`. It replaces message-content keys (text, content, prompt, pageContext, fields, value, input, output, transcript, delta) with their length. It also scrubs bearer tokens, `sk-` keys, JWTs and `token=` query parameters that turn up in free text or error messages. Access logs record method, path, status and duration, never bodies.

## Failure modes

| What happens | What the user sees |
| --- | --- |
| Wi-Fi drops mid-reply | "Reconnecting…", then the reply continues from the next `seq` |
| The replica serving the stream dies | The client resumes on another replica; the turn keeps running where it started |
| The replica running the turn dies | Viewers stop getting events. The next message takes the lock and closes the old turn as `aborted` / `lease_expired`. The client shows "The reply was interrupted." |
| A replica stalls and comes back | Its writes fail on the stale fence; nothing it writes reaches viewers |
| The user closes the tab | The turn finishes if it takes less than `detachGraceMs`, otherwise it aborts as `client_gone` |
| The post is retried after a timeout | The same turn comes back (idempotent replay); no second turn starts |
| The model proposes a click on a hidden or non-allowlisted element | Refused with a reason; shown in the chat and reported to the model |
| The deploy drains a replica | Turns get the drain period, then abort cleanly; new posts get `503` and retry elsewhere |
