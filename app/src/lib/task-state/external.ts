/** MCP task-state projections. */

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
  type TaskClosureCause,
  type TaskOutcome,
} from "@/lib/task-state/axes";
import { closureCauseLabel } from "@/lib/task-state/presentation";
import { activityArraySchema, attentionArraySchema, modeArraySchema } from "@/lib/task-state/sets";
import type { TaskState } from "@/lib/task-state/state";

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
