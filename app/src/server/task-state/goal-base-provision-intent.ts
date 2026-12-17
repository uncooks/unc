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
  readTaskRepositoryIdentity,
  repositoryFixed,
  TaskRepositoryUnavailable,
  type PinnedExecutionRepository,
} from "@/server/git/task-repository";
import { readTaskPinnedRepository } from "@/server/git/repository-conflict";
import { remoteCredentialReadiness } from "@/server/git/remote-connection";
import { REPOSITORY_NOT_READY } from "@/lib/task-repository-pair";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { registerTaskCardUpsert } from "./card-cursor";
import type { Tx } from "./tx";

type Goal = typeof tasks.$inferSelect;
type GoalIdentity = Pick<
  Goal,
  "id" | "kind" | "parentTaskId" | "goalTaskId" | "codeTarget" | "deliveryCode"
>;

/**
 * A consent names the selection it was given for: the remote, its verified
 * owner, or both; each one named must match the locked selection.
 */
export type GoalBaseProvisionRequest =
  | { kind: "revoke" }
  | ({
      kind: "create_if_missing";
      expectedCardChangeSeq: number | null;
      branch: string;
      sourceRef: string;
    } & (
      | { remoteId: string; repositoryOwner?: VerifiedRepositoryOwner }
      | { remoteId?: string; repositoryOwner: VerifiedRepositoryOwner }
    ));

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
    .select({ phase: taskStates.phase, role: members.role, accountId: projects.accountId })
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

  // The pinned remote row stays shared-locked (task, then remote, as every
  // pinned read locks) until the grant commits: an identity observation
  // committed first is seen below, a later one waits.
  const pinned = await readTaskPinnedRepository(
    tx,
    { accountId: authority.accountId, projectId: lockedGoal.projectId, taskId: lockedGoal.id },
    { lock: "share" },
  );
  let selected: PinnedExecutionRepository;
  try {
    selected = await readTaskRepositoryIdentity(tx, lockedGoal);
  } catch (error) {
    if (error instanceof TaskRepositoryUnavailable) conflict();
    throw error;
  }
  if (
    lockedGoal.cardChangeSeq !== request.expectedCardChangeSeq ||
    selected.baseBranch !== request.branch ||
    selected.baseBranch === selected.remoteDefaultBranch ||
    selected.remoteDefaultBranch !== request.sourceRef ||
    (request.remoteId !== undefined && selected.ref.remoteId !== request.remoteId) ||
    (request.repositoryOwner !== undefined &&
      !isDeepStrictEqual(selected.verifiedOwner, request.repositoryOwner))
  )
    conflict();
  if (await repositoryFixed(tx, lockedGoal))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This goal's repository is fixed; its base branch can no longer be created",
    });
  // Authority now: the remote must still authenticate and carry no recorded
  // identity conflict.
  const [credential] = await remoteCredentialReadiness(tx, [selected.ref]);
  if (
    pinned?.id !== selected.ref.remoteId ||
    pinned.repositoryConflictRevision !== null ||
    credential?.ready !== true
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: REPOSITORY_NOT_READY,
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

function conflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Goal base selection changed; confirm branch creation again",
  });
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
  intent: ReturnType<typeof goalBaseProvisionIntentSchema.parse>["intent"],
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

/**
 * The grant the setup reports for a goal's saved pair: the latest intent when
 * it is a grant, the goal is eligible and in setup, and the grant names the
 * saved remote (id and URL) and branch. Stored rows only, no provider call.
 */
export async function readGoalBaseProvisionGrant(
  db: AppDbOrTx,
  goal: GoalIdentity & Pick<Goal, "remoteId" | "baseBranch"> & { phase: string },
  remote: { id: string; repoUrl: string },
): Promise<{ remoteId: string; branch: string; sourceRef: string } | null> {
  if (
    !eligible(goal) ||
    goal.phase !== "setup" ||
    goal.remoteId !== remote.id ||
    goal.baseBranch === null
  )
    return null;
  const [event] = await latest(db, goal.id);
  if (!event) return null;
  const parsed = goalBaseProvisionIntentSchema.safeParse(event.payload);
  if (!parsed.success || parsed.data.intent.kind !== "grant") return null;
  const { intent } = parsed.data;
  if (
    intent.remoteId !== remote.id ||
    intent.repoUrl !== remote.repoUrl ||
    intent.branch !== goal.baseBranch
  )
    return null;
  return { remoteId: intent.remoteId, branch: intent.branch, sourceRef: intent.sourceRef };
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
