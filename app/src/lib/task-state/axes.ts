/**
 * Scalar axes of the composite task state.
 *
 * Pure TS + Zod. No React, no Node built-ins, no value import from `@/server/**`
 * — this module is loaded by the browser, the control plane, and the offline
 * backfill alike, so it must stay dependency-free.
 *
 * The axes are deliberately ORTHOGONAL: `phase` is the durable lifecycle
 * position, `outcome`/`closure` describe how a closed task ended, `planGate`
 * and `assessMode` are phase-local sub-states, and the set axes (see
 * `./sets.ts`) carry everything that can overlap. Nothing here replaces the
 * independent task-configuration axes (`kind`, `lifecycle`, `deliverable`,
 * `origin`) — those remain owned by the tasks row.
 *
 * Every table in this file is written as `satisfies Record<Union, …>` rather
 * than a `switch`, so adding or removing a union member is a compile error at
 * the table rather than a silent fallthrough at some call site.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// phase
// ---------------------------------------------------------------------------

/**
 * Durable lifecycle position. Exactly one value at a time; movement between
 * values is the guarded phase-transition matrix in `./transitions.ts`.
 */
export const taskPhaseEnum = ["setup", "plan", "execute", "assess", "closed"] as const;
export type TaskPhase = (typeof taskPhaseEnum)[number];
export const taskPhaseSchema = z.enum(taskPhaseEnum);

// ---------------------------------------------------------------------------
// outcome + closure cause
// ---------------------------------------------------------------------------

/**
 * How a `closed` task ended. Non-null exactly for `phase === "closed"`; the
 * nullability itself lives on the composite state object, not on this enum.
 */
export const taskOutcomeEnum = ["success", "abandoned", "error"] as const;
export type TaskOutcome = (typeof taskOutcomeEnum)[number];
export const taskOutcomeSchema = z.enum(taskOutcomeEnum);

/** Why a `success` task ended. */
export const successClosureCauseEnum = [
  "user",
  "agent",
  "pr_merged",
  "conversation",
  "goal",
  "periodic",
  "other",
  "unknown",
] as const;
export type SuccessClosureCause = (typeof successClosureCauseEnum)[number];
export const successClosureCauseSchema = z.enum(successClosureCauseEnum);

/** Why an `abandoned` task ended. Abandonment is irreversible — see `./transitions.ts`. */
export const abandonedClosureCauseEnum = [
  "user",
  "agent",
  "pr_closed",
  "goal_cascade",
  "retention",
  "other",
  "unknown",
] as const;
export type AbandonedClosureCause = (typeof abandonedClosureCauseEnum)[number];
export const abandonedClosureCauseSchema = z.enum(abandonedClosureCauseEnum);

/** Why an `error` task ended. Classification is control-plane-owned; `unknown` is the honest fallback. */
export const errorClosureCauseEnum = [
  "agent_exit",
  "plan_validation",
  "code_validation",
  "runtime",
  "external",
  "other",
  "unknown",
] as const;
export type ErrorClosureCause = (typeof errorClosureCauseEnum)[number];
export const errorClosureCauseSchema = z.enum(errorClosureCauseEnum);

/**
 * The cause vocabulary per outcome. `satisfies Record<TaskOutcome, …>` is the
 * point: a new outcome cannot land without its own cause list, and the
 * presentation/label tables key off exactly these arrays.
 */
export const CLOSURE_CAUSES = {
  success: successClosureCauseEnum,
  abandoned: abandonedClosureCauseEnum,
  error: errorClosureCauseEnum,
} satisfies Record<TaskOutcome, readonly string[]>;

/** Union of every cause across every outcome, for label tables and diagnostics. */
export type TaskClosureCause = SuccessClosureCause | AbandonedClosureCause | ErrorClosureCause;

/**
 * The closure record: outcome and its matching cause, bound together so an
 * `error` cause can never be attached to a `success` outcome at the type level.
 */
export const taskClosureSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("success"), cause: successClosureCauseSchema }).strict(),
  z.object({ outcome: z.literal("abandoned"), cause: abandonedClosureCauseSchema }).strict(),
  z.object({ outcome: z.literal("error"), cause: errorClosureCauseSchema }).strict(),
]);
export type TaskClosure = z.infer<typeof taskClosureSchema>;

/**
 * Runtime cross-check that `cause` belongs to `outcome`. The zod union already
 * enforces this on parse; the invariant layer needs the same answer for state
 * objects built in-process (backfill readers, kernel transitions) that never
 * round-trip through a parse.
 */
export function isClosureCauseFor(outcome: TaskOutcome, cause: string): boolean {
  return (CLOSURE_CAUSES[outcome] as readonly string[]).includes(cause);
}

// ---------------------------------------------------------------------------
// phase-local gates
// ---------------------------------------------------------------------------

/**
 * Sub-state of `phase: "plan"`. Exactly one non-`none` value while planning;
 * `none` in every other phase.
 *
 * `approved_release_pending` means the exact approved plan exists and no live
 * bound validation remains — the task is ready to be released into `execute`.
 * Execution release is independent of physical runtime capacity: its durable
 * coordinator wake waits for an agent slot after release commits.
 */
export const planGateEnum = [
  "none",
  "authoring",
  "validating",
  "awaiting_user",
  "awaiting_goalie",
  "approved_release_pending",
] as const;
export type PlanGate = (typeof planGateEnum)[number];
export const planGateSchema = z.enum(planGateEnum);

/**
 * Sub-state of `phase: "assess"`. `deliverable` is a finite task parked for
 * review; `dormant` is a conversational task parked between messages. Exactly
 * one non-`none` value while assessing; `none` in every other phase.
 */
export const assessModeEnum = ["none", "deliverable", "dormant"] as const;
export type AssessMode = (typeof assessModeEnum)[number];
export const assessModeSchema = z.enum(assessModeEnum);

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------

/**
 * Trustworthiness of the snapshot.
 *
 * - `healthy` — derived from a live transition or a fully-determined backfill.
 *   A healthy row never uses any `unknown` marker.
 * - `degraded` — an agent is stuck and nothing is armed to recover it. This is
 *   a statement about the LIVE row, not about its provenance: the snapshot is
 *   fully determined and entirely trustworthy, and the task still needs a human
 *   because the work has stopped and nothing will restart it. Structural, with
 *   no clock in it — an agent in `errored` with no `retry_not_before` marker.
 */
export const taskStateHealthEnum = ["healthy", "degraded"] as const;
export type TaskStateHealth = (typeof taskStateHealthEnum)[number];
export const taskStateHealthSchema = z.enum(taskStateHealthEnum);
