import { and, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { isDeepStrictEqual } from "node:util";
import {
  goalBaseProvisionIntentSchema,
  type BaseBranchProvisionPayload,
} from "@/lib/task-state/first-start-provision";
import { events, type tasks } from "@/server/db/schema";
import { insertTaskEventRow } from "@/server/engine/events";
import {
  readTaskExecutionRepository,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "./tx";

type Goal = typeof tasks.$inferSelect;
type GoalIdentity = Pick<
  Goal,
  "id" | "kind" | "parentTaskId" | "goalTaskId" | "codeTarget" | "deliveryCode"
>;

function eligible(goal: GoalIdentity) {
  return (
    goal.kind === "goal" &&
    goal.parentTaskId === null &&
    goal.goalTaskId === null &&
    goal.codeTarget === null &&
    goal.deliveryCode === "required"
  );
}

function latest(db: AppDbOrTx, taskId: string) {
  return db
    .select({ id: events.id, payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "GoalBaseProvisionIntent")))
    .orderBy(desc(events.id))
    .limit(1);
}

/**
 * Records that a goal's first start may create its base branch, and returns
 * the recipe that names this record. Null, with nothing written, for a goal
 * that starts from its remote's default branch and for any other task.
 *
 * Called inside the start transaction with the task locked, so a refused start
 * leaves no grant behind.
 */
export async function grantGoalBaseProvision(
  tx: Tx,
  goal: GoalIdentity & Pick<Goal, "createdBy">,
  selected: PinnedExecutionRepository,
  startedBy: string | undefined,
): Promise<BaseBranchProvisionPayload | null> {
  if (
    !eligible(goal) ||
    selected.taskWitness?.id !== goal.id ||
    selected.baseBranch === selected.remoteDefaultBranch
  )
    return null;
  const grant = {
    kind: "grant" as const,
    remoteId: selected.ref.remoteId,
    repoUrl: selected.savedUrl,
    repositoryOwner: selected.verifiedOwner,
    branch: selected.baseBranch,
    sourceRef: selected.remoteDefaultBranch,
  };
  const event = await insertTaskEventRow(tx, {
    taskId: goal.id,
    agentId: null,
    eventType: "GoalBaseProvisionIntent",
    source: startedBy === undefined ? "system" : "user",
    publication: "caller",
    payload: goalBaseProvisionIntentSchema.parse({
      type: "GoalBaseProvisionIntent",
      // A grant always names a user; a start can have none behind it.
      actorId: startedBy ?? goal.createdBy,
      intent: grant,
    }),
  });
  if (!event) throw new Error("Goal base provision grant was not recorded");
  return provisionRecipe(selected.ref.projectId, grant, event.id);
}

type ProvisionGrant = Extract<
  ReturnType<typeof goalBaseProvisionIntentSchema.parse>["intent"],
  { kind: "grant" }
>;

function provisionRecipe(
  projectId: string,
  grant: ProvisionGrant,
  intentEventId: string,
): BaseBranchProvisionPayload {
  return {
    projectId,
    repoUrl: grant.repoUrl,
    branch: grant.branch,
    defaultBranch: grant.sourceRef,
    bound: {
      remoteId: grant.remoteId,
      repositoryOwner: grant.repositoryOwner,
      intentEventId,
    },
  };
}

/**
 * The recipe of the goal's latest grant, while that grant names the current
 * selection. The source ref is the one granted at start: a later default
 * change cannot retarget it.
 */
export async function readSelectedBaseProvisionIntent(
  db: AppDbOrTx,
  goal: GoalIdentity,
  selected: PinnedExecutionRepository,
): Promise<BaseBranchProvisionPayload | null> {
  if (!eligible(goal) || selected.taskWitness?.id !== goal.id) return null;
  const [event] = await latest(db, goal.id);
  if (!event) return null;
  const parsed = goalBaseProvisionIntentSchema.safeParse(event.payload);
  if (!parsed.success || parsed.data.intent.kind !== "grant") return null;
  const { intent } = parsed.data;
  if (
    intent.remoteId !== selected.ref.remoteId ||
    intent.repoUrl !== selected.savedUrl ||
    intent.branch !== selected.baseBranch ||
    !isDeepStrictEqual(intent.repositoryOwner, selected.verifiedOwner)
  )
    return null;
  return provisionRecipe(selected.ref.projectId, intent, event.id);
}

export class SelectedBaseProvisionRecipeChanged extends TRPCError {
  constructor() {
    super({ code: "CONFLICT", message: "Base branch provisioning authority changed" });
  }
}

export async function assertSelectedBaseProvisionRecipe(
  db: AppDbOrTx,
  task: Goal,
  recipe: BaseBranchProvisionPayload,
): Promise<PinnedExecutionRepository> {
  const selected = await readTaskExecutionRepository(db, task);
  const witness =
    selected.kind === "pinned" ? await readSelectedBaseProvisionIntent(db, task, selected) : null;
  const bound = recipe.bound;
  const expected = bound && {
    ...recipe,
    bound: {
      remoteId: bound.remoteId,
      repositoryOwner: bound.repositoryOwner,
      intentEventId: bound.intentEventId,
    },
  };
  if (!expected || !witness || selected.kind !== "pinned" || !isDeepStrictEqual(witness, expected))
    throw new SelectedBaseProvisionRecipeChanged();
  return selected;
}
