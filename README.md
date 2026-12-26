# embedded-agent-kit

A kit for putting an AI agent inside an existing web product. The agent chats with the user and can act on the page: open a section, highlight something, fill a field, click a button. It only acts within limits the host page sets, and the page itself checks every action. Replies stream to the browser and survive dropped connections, server restarts and multiple server replicas.

![The demo help center: the agent has opened the refund form, filled the order number and reason, highlighted the details box, and is asking the user before it submits](docs/demo.png)

*The demo help center. The agent has opened the refund form, filled two fields and highlighted a third. Now it waits for the user before it submits. The page is fictional and the model is the built-in deterministic mock.*

## Why

Adding a chat box to a product is easy. Making it reliable and safe takes more work:

- **Streams break.** Laptops sleep, proxies cut idle connections, deploys restart pods. A turn should keep running, and the client should pick up exactly where it left off, with no gaps and no repeats, on whichever replica it reaches.
- **Two writers corrupt a session.** A replica that stalls (GC pause, network partition) can come back thinking it still owns a turn. Its writes must be rejected, not merged.
- **The page is not the model's to command.** Page content is untrusted input. Page actions should run only on elements the host has allowed, after the browser checks the live DOM. Anything that submits or changes data should wait for the user.
- **Scope should not drift.** If the host app's config grows a new tool, sessions that are already running should not suddenly gain it.

## Quick start

Requires Node 22.12 or later.

```bash
npm ci
npm run dev            # agent server on :4100 (mock model) + demo page on :5180
open http://localhost:5180
```

Try *"Where is order A1001?"* (a server-side tool call), then *"I want a refund for order A1002, it arrived damaged"* (navigate, fill, highlight, then a submit that waits for you).

To use Claude instead of the mock, set `ANTHROPIC_API_KEY` before `npm run dev`. The adapter uses the official `@anthropic-ai/sdk` with model `claude-opus-5-5`, streaming and adaptive thinking. It turns on server-side refusal fallbacks (`fallbacks: 'default'`). If the model declines a request on policy grounds, the API re-runs it on a fallback model within the same call, and the rerun is billed at the fallback model's rates. Set `AGENT_MODEL=mock` to keep the mock even when a key is set.

```bash
npm run typecheck && npm test && npm run build
npm run e2e            # Playwright smoke test; starts and stops its own servers
npm run screenshot     # same, and writes docs/demo.png at device scale factor 2
```

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Host page (any framework)"]
    Page["Host DOM<br/>data-agent-id elements"]
    subgraph Shadow["agent-chat (Shadow DOM)"]
      UI["Chat UI (React)"]
      Client["Stream client<br/>resume after=seq"]
      Bridge["Page bridge<br/>allowlist + live DOM checks"]
    end
    UI --> Client
    Client -- "ui_action" --> Bridge
    Bridge -- "checked actions" --> Page
  end

  subgraph Replicas["Agent server replicas"]
    A["Replica A<br/>runs the turn"]
    B["Replica B<br/>serves a resume"]
  end

  Client -- "POST /messages (SSE)" --> A
  Client -. "GET /events?after=n (SSE)" .-> B
  Bridge -- "POST /ui-results" --> B

  subgraph State["State port (memory or Redis)"]
    Lock["Turn lock + fence counter"]
    Log["Per-turn event log<br/>seq 1..n + pub/sub"]
    Meta["Sessions, transcript,<br/>idempotency, rate limits"]
  end

  A -- "fenced writes" --> Lock
  A --> Log
  B --> Log
  A --> Meta
  A -- "model port" --> Model["Mock model<br/>or Claude adapter"]
  A -- "tool port" --> Tools["Host tools<br/>(order lookup, ...)"]
```

- **`packages/protocol`** holds the wire contract: zod schemas for requests and for the streamed `AgentEvent` union, an SSE encoder and incremental decoder, and `PROTOCOL_VERSION` with negotiation.
- **`packages/server`** is an Express server for sessions, turns, the event log, fencing, resume, cancel, idempotency, rate limits and graceful shutdown. State and model sit behind ports.
- **`packages/component`** is the `<agent-chat>` custom element, with the stream client and the page bridge. It ships as one ES module with React bundled in (about 117 kB gzipped, zod included).
- **`apps/demo`** is a fictional support portal with an order lookup form and a refund form, plus its agent server.

## Resume and fencing

Every event a turn produces goes into that turn's log with the next `seq`. The log is the source of truth. A live stream is just a reader that follows the log. Any replica can serve `GET .../events?after=n`: it subscribes first, then reads the backlog, then follows, and drops duplicates by `seq`.

Each write the turn runner makes (append event, write transcript, finish turn) carries the **fencing token** it got when it took the session lock. If its lease lapses and another runner takes over, the counter moves on, and every later write with the old token is rejected.

```mermaid
sequenceDiagram
  autonumber
  participant C as Browser
  participant A as Replica A
  participant S as State (Redis)
  participant B as Replica B

  C->>A: POST /sessions/s/messages (Idempotency-Key k)
  A->>S: acquire lock(s) → fence 7
  A->>S: append(turn, seq 1..3, fence 7)
  A-->>C: SSE seq 1, 2, 3
  Note over C,A: connection drops
  A->>S: append(seq 4..6, fence 7)<br/>(turn keeps running, detached)
  C->>B: GET /turns/t/events?after=3
  B->>S: subscribe, then read log after 3
  S-->>B: seq 4, 5, 6
  B-->>C: SSE seq 4, 5, 6 (then live)
  B->>S: touch viewer (heartbeat)
  Note over A: A stalls, and its lease expires
  B->>S: next message: acquire lock(s) → fence 8
  B->>S: close turn t as aborted (lease_expired)
  A->>S: append(seq 7, fence 7)
  S--xA: rejected: stale fence
  A->>A: stops quietly
```

If nobody is watching a turn (no stream on any replica has sent a heartbeat for `detachGraceMs`, 30 s by default), the turn aborts with `client_gone`. A cancel from any replica reaches the runner over a control channel, and a polled cancel flag backs that up.

## Embedding `<agent-chat>`

```html
<script type="module" src="/vendor/agent-chat.js"></script>

<button data-agent-id="refund-submit" type="submit">Submit refund request</button>

<agent-chat endpoint="https://agent.example.com" app-id="support-portal" heading="Help"></agent-chat>
<script type="module">
  const chat = document.querySelector('agent-chat');

  // A short-lived token for the signed-in user, minted by your backend.
  chat.tokenProvider = () => fetch('/api/agent-token').then((r) => r.text());

  // For single-page apps: route instead of a full page load.
  chat.navigateHandler = (url) => router.push(url.pathname + url.hash);

  // What the agent may touch, and how. Everything else is refused.
  chat.allow([
    { id: 'nav-refunds', actions: ['navigate', 'highlight'] },
    { id: 'refund-order-id', actions: ['fill', 'highlight'] },
    { id: 'refund-submit', actions: ['click'] },          // a submit: the user always confirms
    { role: 'tab', actions: ['click'] },                   // any data-agent-id element with role=tab
  ]);

  chat.addEventListener('agent-action', (e) => console.log(e.detail)); // every outcome, including refusals
</script>
```

On the server, a host app config sets which origins may call it, which tools and page action kinds a session gets, and its limits:

```ts
createAgentServer({
  apps: [{
    appId: 'support-portal',
    name: 'Help Center',
    allowedOrigins: ['https://shop.example.com'],
    allowedTools: ['lookup_order', 'get_refund_policy'],
    pageActions: { enabled: true, kinds: ['navigate', 'highlight', 'fill', 'click'] },
    limits: { messagesPerMinute: 20, maxConcurrentTurnsPerUser: 2 },
  }],
  auth: yourTokenVerifier,
  tools: [lookupOrder, refundPolicy],
  state: createRedisState({ redis: process.env.REDIS_URL }),   // omit for in-memory
});
```

### What the page bridge checks

The browser checks an action before it runs. The checks happen in this order, and each failure has its own reason:

| Check | Refused with |
| --- | --- |
| Action parses against the protocol schema | `invalid_action` |
| Session scope has page actions on, with this kind | `page_actions_disabled`, `kind_not_allowed` |
| Host allowlist grants this kind on this id or role | `not_allowlisted`, `kind_not_allowed` |
| Exactly one element has this `data-agent-id` | `not_found`, `not_unique` |
| Visible: no `hidden`, `inert`, `aria-hidden`, `display:none`, `visibility:hidden`, zero opacity or empty box | `hidden` |
| Enabled: not `disabled`, not in a disabled fieldset, not `aria-disabled` | `disabled` |
| Fill: not read-only; not a password, hidden, file or payment field | `read_only`, `unsafe_field` |
| Fill: value fits the type, min/max, pattern, maxlength or select options | `type_mismatch` |
| Navigate or click on a link: same origin | `cross_origin` |
| Submit, `data-agent-effect="mutating"`, `data-agent-confirm` or `confirm: true`: the user allows it | `declined` |

After the user confirms, the bridge runs the checks again in case the page changed. The server runs its own checks first: page actions on, kind in scope, target declared by the page for that kind. Every refusal is shown in the chat, reported back to the server and fed to the model on the next turn as an observation.

## HTTP API

All `/v1` routes need `Authorization: Bearer <token>` and `x-agent-protocol: 1.x.y`, or `?v=` for transports that cannot set headers. A client with a different major version gets `400 incompatible_protocol`. Errors look like `{ "error": { "code", "message" } }`.

| Method and path | What it does |
| --- | --- |
| `POST /v1/apps/:appId/sessions` | Start a session. The scope (tools, page action kinds) is frozen from the app config now. `201` |
| `GET /v1/sessions/:id` | The session and its frozen scope |
| `POST /v1/sessions/:id/messages` | Start a turn and stream it as SSE. Takes `Idempotency-Key`: a retry returns the same turn (`idempotent-replayed: true`), and the same key with a different body gets `422`. Can return `409 turn_in_progress`, `429 rate_limited`, `429 too_many_concurrent_turns`, `503 shutting_down` |
| `GET /v1/sessions/:id/turns/:turnId` | Turn status: `running`, `completed`, `cancelled`, `aborted`, `failed` |
| `GET /v1/sessions/:id/turns/:turnId/events?after=n` | Replay the events after `n`, then follow live (also reads `Last-Event-ID`). Works on any replica |
| `POST /v1/sessions/:id/turns/:turnId/cancel` | Cancel. `202` while running, `200` if it had already ended |
| `POST /v1/sessions/:id/turns/:turnId/ui-results` | The browser reports a page action outcome. `204` |
| `GET /healthz`, `GET /readyz` | Liveness, and readiness (`503` while draining) |

Streamed events all have `turnId` and a strictly increasing `seq`: `turn_start`, `text_delta`, `tool_activity` (a label and a status only, never tool inputs or outputs), `ui_action`, `ui_action_result`, `suggestions`, `error`, `turn_end`. Clients skip event types they do not know, so new types are a minor version bump. The full rules are in [docs/design.md](docs/design.md#protocol-versioning).

## Tests

`npm test` runs 152 vitest tests: protocol round-trips and version negotiation, fencing, resume and replay, detached turns, cancel, idempotency, frozen scope, page context as data, log redaction, the Claude adapter's request shape against a fake transport, and the page bridge allow and deny cases in jsdom. The 9 Redis state tests and the Redis replica tests are skipped when no Redis is reachable. Run them with `REDIS_URL=redis://127.0.0.1:6379 npm test`. With Redis available, 155 run and pass. `npm run e2e` is a Playwright smoke test against the real demo.

## Honest limits

- **Auth is a port, not a product.** The demo uses a fixed token. A real host has to mint short-lived, user-bound tokens and plug in a verifier.
- **Ordering is per turn.** Turns in a session are serialized by the lock. Events have no ordering across turns beyond that.
- **Cross-replica tests use two server instances in one process** that share a memory store or two Redis connections. They are not separate machines with real partitions. The Redis adapter has not been tested against Redis Cluster; all keys for a session would need a hash tag for that.
- **The event log is kept for the turn's TTL** (one day by default) and is not compacted. Very long turns mean a long replay.
- **The page bridge trusts the DOM it can see.** It cannot tell whether a host's click handler does something other than its markup suggests. Mark such elements `data-agent-effect="mutating"`. Visibility checks see CSS hiding, not elements covered by other elements.
- **Tool outputs go to the model as data.** They are not instructions, but the kit does not filter them. A tool that returns untrusted text should sanitize it.
- **The mock model is a script, not a planner.** It understands the demo's vocabulary and a few test commands. The Claude adapter is covered by request and stream mapping tests against a fake transport, not by live API calls.
- **The bundle includes React and zod** (about 117 kB gzipped). A host that already ships React does not share it.

## License

MIT, see [LICENSE](LICENSE).
