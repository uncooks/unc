/**
 * External task-state contracts — MCP, tRPC, and the two WebSockets.
 *
 * Every outward-facing surface switches to the composite state together. There
 * are no mixed-version fields, no per-client capability negotiation and no
 * missing-snapshot fallback: after activation an absent or invalid snapshot is
 * a hard invariant failure, not something a serializer papers over.
 *
 * The one thing that genuinely differs per surface is **date encoding**, and
 * getting it wrong is silent: `JSON.stringify` will happily emit ISO strings
 * for a schema that claims `Date`, and the mismatch only shows up as a parse
 * failure in production. So each surface's encoding is frozen in
 * {@link EXTERNAL_SURFACE_MATRIX} and the two WebSocket schemas are kept
 * deliberately separate rather than folded into one "WS payload".
 */

import { z } from "zod";
import {
  abandonedClosureCauseSchema,
  assessModeEnum,
  errorClosureCauseSchema,
  planGateEnum,
  successClosureCauseSchema,
  taskClosureSchema,
  taskOutcomeEnum,
  taskPhaseEnum,
  taskStateHealthEnum,
  type AssessMode,
  type PlanGate,
  type TaskClosureCause,
  type TaskOutcome,
  type TaskPhase,
  type TaskStateHealth,
} from "@/lib/task-state/axes";
import { taskPresentationSchema } from "@/lib/task-state/presentation-dto";
import { closureCauseLabel } from "@/lib/task-state/presentation";
import {
  activityArraySchema,
  attentionArraySchema,
  modeArraySchema,
  type TaskActivity,
  type TaskAttention,
  type TaskMode,
} from "@/lib/task-state/sets";
import type { TaskState } from "@/lib/task-state/state";

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/**
 * The task-state filter the client cache applies to cached task cards.
 *
 * **Semantics: OR within an axis, AND across axes.** `{ phase: ["plan"],
 * planGate: ["awaiting_user"] }` means "planning and awaiting approval". An
 * omitted axis constrains nothing; an explicitly empty array also constrains
 * nothing (it is an OR over no alternatives, and treating it as "match
 * nothing" would make a UI that clears
 * its filter chips silently return zero rows).
 *
 * For the three set axes, a state matches when its set CONTAINS at least one of
 * the requested members — not when the sets are equal. A task that is both
 * working and running CI matches `activity: ["ci"]`.
 *
 * **`outcome` is the one nullable axis, and `null` is a selectable member.**
 * `outcome` is `null` exactly while a task is live, so `{ outcome: [null] }`
 * means "still open" and `{ outcome: [null, "error"] }` means "open or failed" —
 * the most obvious dashboard filters there are. Excluding `null` would make
 * them unrepresentable and quietly turn every outcome filter into "closed
 * tasks only".
 */
export interface TaskStateFilterInput {
  readonly phase?: readonly TaskPhase[];
  /** `null` selects LIVE tasks. */
  readonly outcome?: readonly (TaskOutcome | null)[];
  readonly planGate?: readonly PlanGate[];
  readonly assessMode?: readonly AssessMode[];
  readonly attention?: readonly TaskAttention[];
  readonly activity?: readonly TaskActivity[];
  readonly mode?: readonly TaskMode[];
  readonly health?: readonly TaskStateHealth[];
}

/**
 * OR within an axis: an absent or empty filter list constrains nothing.
 *
 * `T` admits `null` so the nullable `outcome` axis uses this same predicate
 * rather than a hand-written special case — a `null` member matches a live task
 * exactly the way a named member matches its own outcome.
 */
function scalarAxisMatches<T extends string | null>(
  requested: readonly T[] | undefined,
  value: T,
): boolean {
  if (requested === undefined || requested.length === 0) return true;
  return requested.includes(value);
}

/** OR within an axis, over set membership: the state's set must contain one of the requested members. */
function setAxisMatches<T extends string>(
  requested: readonly T[] | undefined,
  values: readonly T[],
): boolean {
  if (requested === undefined || requested.length === 0) return true;
  return requested.some((member) => values.includes(member));
}

/**
 * Does `state` satisfy `filter`? Pure — the same predicate the SQL layer must
 * reproduce in Wave 4, kept here so a unit test can pin the semantics before
 * any query is written.
 *
 * `outcome` is nullable on the state and `null` is a legal filter member, so a
 * live task matches an absent filter, an empty one, or any filter naming
 * `null`. Wave 4's SQL must reproduce that: `outcome IN (…)` alone silently
 * drops the `null` member, so a filter containing it needs an explicit
 * `outcome IS NULL OR …` arm.
 */
export function matchesTaskStateFilter(
  state: Pick<
    TaskState,
    "phase" | "outcome" | "planGate" | "assessMode" | "attention" | "activity" | "mode" | "health"
  >,
  filter: TaskStateFilterInput,
): boolean {
  if (!scalarAxisMatches(filter.phase, state.phase)) return false;
  if (!scalarAxisMatches<TaskOutcome | null>(filter.outcome, state.outcome)) return false;
  if (!scalarAxisMatches(filter.planGate, state.planGate)) return false;
  if (!scalarAxisMatches(filter.assessMode, state.assessMode)) return false;
  if (!setAxisMatches(filter.attention, state.attention)) return false;
  if (!setAxisMatches(filter.activity, state.activity)) return false;
  if (!setAxisMatches(filter.mode, state.mode)) return false;
  if (!scalarAxisMatches(filter.health, state.health)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// MCP — plain JSON structure plus the text block tools actually render
// ---------------------------------------------------------------------------

/** The refusal message every impossible MCP closure carries. */
export const MCP_CLOSURE_CAUSE_MESSAGE = "closureCause does not match the outcome";

/**
 * Every closure cause across every outcome. The MCP projection FLATTENS the
 * state's `{ outcome, cause }` closure record into one `closureCause` string
 * because an agent reads it as a line of text — but flattening is an encoding
 * choice, not permission to admit an impossible pair, so
 * {@link mcpClosureMustMatchOutcome} re-imposes the discriminated union.
 */
const mcpClosureCauseSchema = z.union([
  successClosureCauseSchema,
  abandonedClosureCauseSchema,
  errorClosureCauseSchema,
]);

/**
 * `closureCause` must be the cause the outcome actually admits, and must be
 * present exactly when the task is closed.
 *
 * The check is `taskClosureSchema.safeParse({ outcome, cause })` rather than a
 * hand-written per-outcome table: `./axes.ts` already owns that vocabulary, and
 * a second copy here would be a place for the two to drift. `outcome:
 * "success"` with `cause: "runtime"`, or an abandoned-only cause on an error,
 * decodes to nothing.
 */
function mcpClosureMustMatchOutcome(
  value: { outcome: TaskOutcome | null; closureCause: TaskClosureCause | null },
  ctx: z.RefinementCtx,
): void {
  if (value.outcome === null) {
    if (value.closureCause === null) return;
    ctx.addIssue({
      code: "custom",
      path: ["closureCause"],
      message: `${MCP_CLOSURE_CAUSE_MESSAGE}: a live task (outcome null) carries no cause, got ${value.closureCause}`,
    });
    return;
  }
  if (value.closureCause === null) {
    ctx.addIssue({
      code: "custom",
      path: ["closureCause"],
      message: `${MCP_CLOSURE_CAUSE_MESSAGE}: outcome ${value.outcome} requires a cause`,
    });
    return;
  }
  const closure = taskClosureSchema.safeParse({
    outcome: value.outcome,
    cause: value.closureCause,
  });
  if (closure.success) return;
  ctx.addIssue({
    code: "custom",
    path: ["closureCause"],
    message: `${MCP_CLOSURE_CAUSE_MESSAGE}: ${value.closureCause} is not a ${value.outcome} cause`,
  });
}

/**
 * What an MCP tool result carries about task state. Plain JSON with ISO dates,
 * because an MCP tool result crosses a `JSON.stringify` boundary.
 *
 * Narrower than the tRPC DTO on purpose: an agent is told what the task IS and which
 * exact rows are current, not what a human could click. `availableActions` is a
 * UI affordance; an agent acts through its own tools, whose preconditions the
 * kernel checks anyway.
 *
 * **Narrower is not laxer.** It decodes under exactly the same canonical rules
 * as the two WebSockets: the set axes are the canonical `./sets.ts` schemas
 * (duplicates and wrong order are rejected, never repaired) and the exact-ref id
 * lists are `canonicalIdListSchema`, so two equivalent states have exactly one
 * MCP serialization — an agent diffing successive tool results must not see a
 * change that is only an array permutation. The closure pair is held to
 * `taskClosureSchema` despite being flattened here.
 */
export const mcpTaskStateSchema = z
  .object({
    cycle: z.number().int().min(1),
    phase: z.enum(taskPhaseEnum),
    outcome: z.enum(taskOutcomeEnum).nullable(),
    /** Flattened from `state.closure`; still bound to `outcome` — see above. */
    closureCause: mcpClosureCauseSchema.nullable(),
    planGate: z.enum(planGateEnum),
    assessMode: z.enum(assessModeEnum),
    attention: attentionArraySchema,
    activity: activityArraySchema,
    mode: modeArraySchema,
    health: z.enum(taskStateHealthEnum),
    phaseChangedAt: z.iso.datetime(),
    finishedAt: z.iso.datetime().nullable(),
    pausedAt: z.iso.datetime().nullable(),
    pausedBy: z.string().nullable(),
  })
  .strict()
  .superRefine(mcpClosureMustMatchOutcome)
  .superRefine((value, ctx) => {
    if ((value.pausedAt !== null) !== (value.pausedBy !== null))
      ctx.addIssue({
        code: "custom",
        path: ["pausedBy"],
        message: "pause timestamp and pausedBy must be present together",
      });
    if (value.phase === "closed" && value.pausedAt !== null)
      ctx.addIssue({
        code: "custom",
        path: ["pausedAt"],
        message: "closed tasks cannot be paused",
      });
  });
export type McpTaskState = z.infer<typeof mcpTaskStateSchema>;

/** State → the structured MCP projection. */
export function toMcpTaskState(state: TaskState): McpTaskState {
  return {
    cycle: state.cycle,
    phase: state.phase,
    outcome: state.outcome,
    closureCause: state.closure === null ? null : state.closure.cause,
    planGate: state.planGate,
    assessMode: state.assessMode,
    attention: state.attention,
    activity: state.activity,
    mode: state.mode,
    health: state.health,
    phaseChangedAt: state.phaseChangedAt.toISOString(),
    finishedAt: state.finishedAt === null ? null : state.finishedAt.toISOString(),
    pausedAt: state.pausedAt?.toISOString() ?? null,
    pausedBy: state.pausedBy,
  };
}

/** Rendered for an empty set axis, so an agent reading the block sees an explicit "nothing" rather than a blank. */
const MCP_EMPTY = "none";

function renderList(values: readonly string[]): string {
  return values.length === 0 ? MCP_EMPTY : values.join(", ");
}

/**
 * The plain-text block MCP tools render into a tool result.
 *
 * Deterministic and line-oriented: agents read it, so the field order is fixed
 * and every line is present even when its value is empty. Lines are omitted
 * only where the concept does not apply (a live task has no outcome line).
 */
export function formatTaskStateForMcp(state: TaskState): string {
  const lines: string[] = [`phase: ${state.phase}`, `cycle: ${String(state.cycle)}`];
  if (state.outcome !== null) {
    const cause = state.closure === null ? MCP_EMPTY : closureCauseLabel(state.closure);
    lines.push(`outcome: ${state.outcome} — ${cause}`);
  }
  if (state.planGate !== "none") lines.push(`plan gate: ${state.planGate}`);
  if (state.assessMode !== "none") lines.push(`assess mode: ${state.assessMode}`);
  lines.push(`attention: ${renderList(state.attention)}`);
  lines.push(`activity: ${renderList(state.activity)}`);
  lines.push(`mode: ${renderList(state.mode)}`);
  if (state.health !== "healthy") lines.push(`health: ${state.health}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// tRPC — superjson end to end, Dates preserved
// ---------------------------------------------------------------------------

/**
 * The tRPC projection: the full DTO with real `Date`s.
 *
 * tRPC in this codebase is superjson end to end, which is why `task.snapshot`
 * already hands the browser a full task row with live `Date` columns. Encoding
 * timestamps as strings here would be a gratuitous difference from every other
 * field on that query.
 */
export const trpcTaskStateSchema = taskPresentationSchema;

// ---------------------------------------------------------------------------
// The surface matrix

// ---------------------------------------------------------------------------

export type ExternalSurface = "mcp" | "trpc" | "ws_user" | "ws_ui";

export interface ExternalSurfaceContract {
  /** How much of the state the surface carries. */
  carries: "dto" | "state" | "card_projection";
  /** How timestamps are encoded — or `none` when the payload carries no timestamp at all. */
  dateEncoding: "iso_string" | "superjson_date" | "none";
  note: string;
}

/**
 * Every external surface that carries task state, and exactly what it carries.
 *
 * `satisfies Record<ExternalSurface, …>` so Wave 4 cannot convert four surfaces
 * and forget the fifth, and so each surface's date encoding is a reviewed
 * decision rather than whatever the first serializer happened to do.
 */
export const EXTERNAL_SURFACE_MATRIX = {
  mcp: {
    carries: "state",
    dateEncoding: "iso_string",
    note: "MCP tool results. Structured mcpTaskStateSchema plus the formatTaskStateForMcp text block; no availableActions — agents act through their own tools. list_tasks filters and returns the compact taskStatusEnum status.",
  },
  trpc: {
    carries: "dto",
    dateEncoding: "superjson_date",
    note: "tRPC is superjson end to end, matching task.snapshot's existing full-row Date behaviour.",
  },
  ws_user: {
    carries: "card_projection",
    dateEncoding: "none",
    note: "Plain JSON.stringify/JSON.parse socket. A `type`-discriminated userSignalSchema member scoped by projectId+taskId like its siblings, carrying the date-free card projection so no coercion step exists; clients filter locally against the cached list.",
  },
  ws_ui: {
    carries: "state",
    dateEncoding: "superjson_date",
    note: "TaskViews patch is an opaque superjson string; the slice schema applies after SuperJSON.parse, so Dates are real Dates.",
  },
} satisfies Record<ExternalSurface, ExternalSurfaceContract>;

/** Every surface name, for exhaustive iteration in tests. */
export const EXTERNAL_SURFACES = [
  "mcp",
  "trpc",
  "ws_user",
  "ws_ui",
] as const satisfies readonly ExternalSurface[];
