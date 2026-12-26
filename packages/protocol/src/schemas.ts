import { z } from 'zod';

/** Opaque identifiers: sessions, turns, actions, activities. */
export const Id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/, 'ids use letters, digits and _ . : -');

/** Position of an event inside its turn. Starts at 1, strictly increasing, no gaps. */
export const Seq = z.number().int().positive();

// ---------------------------------------------------------------------------
// Page actions
// ---------------------------------------------------------------------------

export const UI_ACTION_KINDS = ['navigate', 'highlight', 'fill', 'click'] as const;
export const UiActionKind = z.enum(UI_ACTION_KINDS);
export type UiActionKind = z.infer<typeof UiActionKind>;

/** Host-chosen element id (the value of `data-agent-id` on the page). */
export const TargetId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, 'target ids use letters, digits, _ and -');

const actionFields = {
  actionId: Id,
  targetId: TargetId,
  /** Short human-readable reason, shown to the user next to the action. */
  reason: z.string().max(280).optional(),
};

export const UiAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('navigate'), ...actionFields }),
  z.object({ kind: z.literal('highlight'), ...actionFields }),
  z.object({ kind: z.literal('fill'), ...actionFields, value: z.string().max(2000) }),
  z.object({ kind: z.literal('click'), ...actionFields }),
]);
export type UiAction = z.infer<typeof UiAction>;

/** Why a proposed page action did not run. Reported back as an event. */
export const REJECT_REASONS = [
  'page_actions_disabled',
  'kind_not_allowed',
  'not_allowlisted',
  'not_found',
  'not_unique',
  'hidden',
  'disabled',
  'read_only',
  'type_mismatch',
  'unsafe_field',
  'cross_origin',
  'declined',
  'invalid_action',
] as const;
export const RejectReason = z.enum(REJECT_REASONS);
export type RejectReason = z.infer<typeof RejectReason>;

export const UiActionOutcome = z.enum(['executed', 'rejected']);
export type UiActionOutcome = z.infer<typeof UiActionOutcome>;

// ---------------------------------------------------------------------------
// Streamed events
// ---------------------------------------------------------------------------

export const TURN_STATUSES = ['running', 'completed', 'cancelled', 'aborted', 'failed'] as const;
export const TurnStatus = z.enum(TURN_STATUSES);
export type TurnStatus = z.infer<typeof TurnStatus>;
export const FinalTurnStatus = z.enum(['completed', 'cancelled', 'aborted', 'failed']);
export type FinalTurnStatus = z.infer<typeof FinalTurnStatus>;

const eventBase = { turnId: Id, seq: Seq };

export const TurnStartEvent = z.object({
  type: z.literal('turn_start'),
  ...eventBase,
  sessionId: Id,
});

export const TextDeltaEvent = z.object({
  type: z.literal('text_delta'),
  ...eventBase,
  text: z.string().max(8000),
});

/**
 * A server-side tool is running. Carries a public label only: never the tool
 * input, output, internal name or error detail.
 */
export const ToolActivityEvent = z.object({
  type: z.literal('tool_activity'),
  ...eventBase,
  activityId: Id,
  label: z.string().min(1).max(80),
  status: z.enum(['started', 'completed', 'failed']),
});

/** The agent proposes a page action. The browser decides whether it runs. */
export const UiActionEvent = z.object({
  type: z.literal('ui_action'),
  ...eventBase,
  action: UiAction,
});

/** What happened to a proposed page action, as reported by the browser or the server. */
export const UiActionResultEvent = z.object({
  type: z.literal('ui_action_result'),
  ...eventBase,
  actionId: Id,
  outcome: UiActionOutcome,
  reason: RejectReason.optional(),
});

export const SuggestionsEvent = z.object({
  type: z.literal('suggestions'),
  ...eventBase,
  items: z.array(z.string().min(1).max(120)).min(1).max(4),
});

export const ErrorEvent = z.object({
  type: z.literal('error'),
  ...eventBase,
  code: z.string().min(1).max(64),
  message: z.string().max(500),
  retryable: z.boolean(),
});

/** Always the last event of a turn. */
export const TurnEndEvent = z.object({
  type: z.literal('turn_end'),
  ...eventBase,
  status: FinalTurnStatus,
  reason: z.string().max(64).optional(),
});

export const AgentEvent = z.discriminatedUnion('type', [
  TurnStartEvent,
  TextDeltaEvent,
  ToolActivityEvent,
  UiActionEvent,
  UiActionResultEvent,
  SuggestionsEvent,
  ErrorEvent,
  TurnEndEvent,
]);
export type AgentEvent = z.infer<typeof AgentEvent>;
export type AgentEventType = AgentEvent['type'];
export const AGENT_EVENT_TYPES: readonly AgentEventType[] = AgentEvent.options.map(
  (option) => option.shape.type.value,
);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** An event before the event log assigns `turnId` and `seq`. */
export type AgentEventDraft = DistributiveOmit<AgentEvent, 'turnId' | 'seq'>;

export function isTurnEnd(event: AgentEvent): event is z.infer<typeof TurnEndEvent> {
  return event.type === 'turn_end';
}

// ---------------------------------------------------------------------------
// Requests and responses
// ---------------------------------------------------------------------------

/** An element the host page lets the agent act on. */
export const DeclaredTarget = z.object({
  id: TargetId,
  label: z.string().max(120).optional(),
  role: z.string().max(32).optional(),
  actions: z.array(UiActionKind).max(UI_ACTION_KINDS.length),
});
export type DeclaredTarget = z.infer<typeof DeclaredTarget>;

const MAX_FIELDS = 30;

/**
 * What the host page tells the agent about itself. Always treated as data:
 * the server never concatenates it into instructions.
 */
export const PageContext = z.object({
  url: z.string().max(2048).optional(),
  title: z.string().max(200).optional(),
  route: z.string().max(200).optional(),
  targets: z.array(DeclaredTarget).max(50).optional(),
  fields: z
    .record(z.string().max(64), z.string().max(500))
    .refine((value) => Object.keys(value).length <= MAX_FIELDS, `at most ${MAX_FIELDS} fields`)
    .optional(),
  selection: z.string().max(1000).optional(),
});
export type PageContext = z.infer<typeof PageContext>;

export const ScopeTool = z.object({ name: z.string(), label: z.string() });

/** What a session may do. Fixed when the session starts. */
export const SessionScope = z.object({
  tools: z.array(ScopeTool),
  pageActions: z.object({
    enabled: z.boolean(),
    kinds: z.array(UiActionKind),
  }),
});
export type SessionScope = z.infer<typeof SessionScope>;

export const CreateSessionRequest = z.object({
  pageContext: PageContext.optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

export const CreateSessionResponse = z.object({
  sessionId: Id,
  appId: Id,
  protocolVersion: z.string(),
  scope: SessionScope,
  expiresAt: z.string(),
});
export type CreateSessionResponse = z.infer<typeof CreateSessionResponse>;

export const PostMessageRequest = z.object({
  text: z.string().trim().min(1).max(4000),
  pageContext: PageContext.optional(),
});
export type PostMessageRequest = z.infer<typeof PostMessageRequest>;

/** Browser report for a proposed page action. */
export const UiActionReport = z
  .object({
    actionId: Id,
    outcome: UiActionOutcome,
    reason: RejectReason.optional(),
  })
  .refine((value) => value.outcome === 'executed' || value.reason !== undefined, {
    message: 'a rejected action needs a reason',
  });
export type UiActionReport = z.infer<typeof UiActionReport>;

export const CancelTurnResponse = z.object({
  turnId: Id,
  status: TurnStatus,
});

export const ERROR_CODES = [
  'invalid_request',
  'invalid_protocol_version',
  'incompatible_protocol',
  'unauthorized',
  'origin_not_allowed',
  'not_found',
  'turn_in_progress',
  'idempotency_key_reused',
  'rate_limited',
  'too_many_concurrent_turns',
  'shutting_down',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorBody = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

/** Response headers. */
export const TURN_ID_HEADER = 'x-turn-id';
export const SESSION_ID_HEADER = 'x-session-id';
export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const IDEMPOTENT_REPLAY_HEADER = 'idempotent-replayed';
