import { and, desc, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { isDeepStrictEqual } from "node:util";
import {
  goalBaseProvisionIntentSchema,
  type BaseBranchProvisionPayload,
} from "@/lib/task-state/first-start-provision";
import { events, members, projects, tasks, taskStates } from "@/server/db/schema";
import { insertTaskEventRow } from "@/server/engine/events";
import {
  readTaskExecutionRepository,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { registerTaskCardUpsert } from "./card-cursor";
import type { Tx } from "./tx";

type Goal = typeof tasks.$inferSelect;
type GoalIdentity = Pick<
  Goal,
  "id" | "kind" | "parentTaskId" | "goalTaskId" | "codeTarget" | "deliveryCode"
>;

export type GoalBaseProvisionRequest =
  | { kind: "revoke" }
  | {
      kind: "create_if_missing";
      expectedCardChangeSeq: number | null;
      branch: string;
      repositoryOwner: VerifiedRepositoryOwner;
      sourceRef: string;
    };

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

/** Called inside a setup save after project and goal ownership have been locked. */
export async function saveGoalBaseProvisionIntent(
  tx: Tx,
  lockedGoal: Goal,
  actor: { userId: string },
  request: GoalBaseProvisionRequest,
) {
  const [authority] = await tx
    .select({ phase: taskStates.phase, role: members.role })
    .from(taskStates)
    .innerJoin(projects, eq(projects.id, lockedGoal.projectId))
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, actor.userId)),
    )
    .where(eq(taskStates.taskId, lockedGoal.id))
    .for("share", { of: members, noWait: true })
    .limit(1);
  if (!authority || !["owner", "admin", "member"].includes(authority.role))
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Only a project editor can authorize creating a base branch",
    });
  if (authority.phase !== "setup" || (request.kind !== "revoke" && !eligible(lockedGoal)))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Only a standalone goal in setup can authorize creating a base branch",
    });

  if (request.kind === "revoke") {
    if (await revokeGoalBaseProvisionIntent(tx, lockedGoal.id, actor.userId))
      advanceConsentRevision(tx, lockedGoal);
    return;
  }

  const selected = await readTaskExecutionRepository(tx, lockedGoal);
  if (
    lockedGoal.cardChangeSeq !== request.expectedCardChangeSeq ||
    selected.kind !== "pinned" ||
    selected.baseBranch !== request.branch ||
    selected.baseBranch === selected.remoteDefaultBranch ||
    selected.remoteDefaultBranch !== request.sourceRef ||
    !isDeepStrictEqual(selected.verifiedOwner, request.repositoryOwner)
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "Goal base selection changed; confirm branch creation again",
    });
  await appendIntent(tx, lockedGoal.id, actor.userId, {
    kind: "grant",
    remoteId: selected.ref.remoteId,
    repoUrl: selected.savedUrl,
    repositoryOwner: selected.verifiedOwner,
    branch: request.branch,
    sourceRef: request.sourceRef,
  });
  advanceConsentRevision(tx, lockedGoal);
}

function advanceConsentRevision(tx: Tx, goal: Pick<Goal, "id" | "projectId">) {
  // A grant or explicit revoke changes what a confirmation means even if its card text is unchanged.
  registerTaskCardUpsert(
    tx,
    { taskId: goal.id, projectId: goal.projectId },
    {
      armDueWork: false,
      touchUpdatedAt: false,
    },
  );
}

/** An actual selection edit invalidates consent, including a later A → B → A edit. */
export async function revokeGoalBaseProvisionIntent(tx: Tx, taskId: string, userId?: string) {
  const [existing] = await latest(tx, taskId);
  if (!existing) return false;
  const parsed = goalBaseProvisionIntentSchema.safeParse(existing.payload);
  if (parsed.success && parsed.data.intent.kind === "revoke") return false;
  await appendIntent(tx, taskId, userId ?? null, { kind: "revoke" });
  return true;
}

async function appendIntent(
  tx: Tx,
  taskId: string,
  actorId: string | null,
  intent: import("@/lib/task-state/first-start-provision").GoalBaseProvisionIntent["intent"],
) {
  await insertTaskEventRow(tx, {
    taskId,
    agentId: null,
    eventType: "GoalBaseProvisionIntent",
    source: actorId === null ? "system" : "user",
    publication: "caller",
    payload: goalBaseProvisionIntentSchema.parse({
      type: "GoalBaseProvisionIntent",
      actorId,
      intent,
    }),
  });
}

/** Source ref is the consent-time ref. A later default change cannot retarget it. */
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
  return {
    projectId: selected.ref.projectId,
    repoUrl: intent.repoUrl,
    branch: intent.branch,
    defaultBranch: intent.sourceRef,
    bound: {
      remoteId: intent.remoteId,
      repositoryOwner: intent.repositoryOwner,
      intentEventId: event.id,
    },
  };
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
