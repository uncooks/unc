import { and, count, desc, eq, gt, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { validations, type ValidationEffort, type ValidationKind } from "@/server/db/schema";
import { validationEffortBudget } from "@/lib/validation-effort";
import type { Tx } from "@/server/task-state/tx";

/**
 * Re-verification rounds with a completed pass since the last pass that looked
 * at the whole target, which is the length of the current repair chain. A
 * round re-verifies each reporter's findings on its own instance, so its passes
 * count once.
 *
 * Counted over the same population the effort budget spends from — completed,
 * system- or coordinator-requested, this kind — so the bound and the budget
 * cannot disagree about what a round is. A user's ad-hoc validation neither
 * spends budget nor extends the chain. `number` is the project-wide sequence,
 * so it orders passes without depending on `completedAt`, which a repair can
 * backdate.
 */
export async function consecutiveReverifications(
  db: AppDb | Tx,
  taskId: string,
  kind: ValidationKind,
): Promise<number> {
  const counted = and(
    eq(validations.taskId, taskId),
    eq(validations.kind, kind),
    eq(validations.status, "completed"),
    inArray(validations.requesterKind, ["system", "coordinator"]),
  );
  const [latestFresh] = await db
    .select({ number: validations.number })
    .from(validations)
    .where(and(counted, eq(validations.isReverification, false)))
    .orderBy(desc(validations.number))
    .limit(1);
  const [row] = await db
    .select({
      value: sql<number>`count(distinct coalesce(${validations.roundId}, ${validations.id}))::integer`,
    })
    .from(validations)
    .where(
      and(
        counted,
        eq(validations.isReverification, true),
        ...(latestFresh ? [gt(validations.number, latestFresh.number)] : []),
      ),
    );
  return row?.value ?? 0;
}

export interface ValidationBudgetState {
  budget: number;
  completedPasses: number;
  offset: number;
  spent: number;
  remaining: number;
  exhausted: boolean;
}

/** The shared effort-budget calculation for automatic and coordinator passes. */
export async function validationBudgetState(
  db: AppDb | Tx,
  input: {
    taskId: string;
    kind: ValidationKind;
    effort: ValidationEffort;
    offset: number | null;
  },
): Promise<ValidationBudgetState> {
  const [row] = await db
    .select({ value: count() })
    .from(validations)
    .where(
      and(
        eq(validations.taskId, input.taskId),
        eq(validations.kind, input.kind),
        eq(validations.status, "completed"),
        eq(validations.isReverification, false),
        inArray(validations.requesterKind, ["system", "coordinator"]),
      ),
    );
  const budget = validationEffortBudget(input.effort);
  const completedPasses = row?.value ?? 0;
  const offset = input.offset ?? 0;
  const spent = Math.max(0, completedPasses - offset);
  return {
    budget,
    completedPasses,
    offset,
    spent,
    remaining: Math.max(0, budget - spent),
    exhausted: spent >= budget,
  };
}

/**
 * Re-verifications a lineage raised by a user-requested validator gets,
 * whatever the effort. They run past the system chain bound and the spent
 * budget, beside the fresh default pass; once spent, the next submission closes
 * the lineage `budget_exhausted`.
 */
export const USER_LINEAGE_REVERIFICATION_CAP = 2;

/**
 * Re-verifications a lineage went through that found it still present: each
 * one writes exactly one successor row under the root.
 */
export function lineageReverificationCount(rootFindingId: AnyColumn | SQL): SQL<number> {
  return sql<number>`(
    select count(*)::integer
    from validation_findings lineage_successor
    where lineage_successor.lineage_root_finding_id = ${rootFindingId}
      and lineage_successor.supersedes_finding_id is not null
  )`.mapWith(Number);
}

/**
 * A user repair lineage: raised by a user-requested pass, still severe, and
 * waiting on a repair claim the reviewer checks. An owner `answer` is outside
 * it — that lineage keeps its own every-resubmission re-verification.
 */
export function userLineageState(input: {
  rootRequesterKind: string | null;
  severity: string;
  rootDecision: string | null;
  lineageReverifications: number;
}): "protected" | "capped" | null {
  if (input.rootRequesterKind !== "user") return null;
  if (input.severity !== "BLOCKER" && input.severity !== "MAJOR") return null;
  if (
    input.rootDecision !== "fix" &&
    input.rootDecision !== "fixed" &&
    input.rootDecision !== "wont_fix"
  )
    return null;
  return input.lineageReverifications < USER_LINEAGE_REVERIFICATION_CAP ? "protected" : "capped";
}

/** `userLineageState` in SQL, two-valued: a null requester is ordinary. */
export function userLineageSql(
  state: "protected" | "capped" | "any",
  columns: {
    severity: AnyColumn;
    rootId: AnyColumn;
    rootDecision: AnyColumn;
    rootRequesterKind: AnyColumn;
  },
): SQL<boolean> {
  const reverifications = lineageReverificationCount(columns.rootId);
  const bound =
    state === "protected"
      ? sql`${reverifications} < ${USER_LINEAGE_REVERIFICATION_CAP}`
      : state === "capped"
        ? sql`${reverifications} >= ${USER_LINEAGE_REVERIFICATION_CAP}`
        : sql`true`;
  return sql<boolean>`coalesce(
    ${columns.rootRequesterKind} = 'user'
      and ${columns.severity} in ('BLOCKER', 'MAJOR')
      and ${columns.rootDecision} in ('fix', 'fixed', 'wont_fix')
      and ${bound},
    false
  )`;
}
