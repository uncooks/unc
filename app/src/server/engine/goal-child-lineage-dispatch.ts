import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { agents, resultItems } from "@/server/db/schema";
import { ProjectRepositoryMismatchError } from "@/server/git/errors";
import {
  executionGitRepository,
  sameVerifiedGitRepository,
} from "@/server/git/verified-repository-owner";
import { defineDispatchOwnerPolicy } from "@/server/runtime/dispatch-policy-registry";
import type { DispatchPolicy } from "@/server/runtime/dispatch-policy-schema";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { RepoRuntimeTarget } from "./repo-runtime";

export const GOAL_CHILD_LINEAGE_OWNER = "goal-child-lineage-owner";

export type GoalChildLineageAgentLock = Pick<
  typeof agents.$inferSelect,
  "id" | "taskId" | "executionRepo" | "runtimeId"
>;
const capturing = new WeakMap<AppDbOrTx, { agent?: GoalChildLineageAgentLock }>();

/** Capture only a lock obtained by the lineage policy on this dispatch transaction. */
export async function captureGoalChildLineageAgentLock(
  tx: AppDbOrTx,
  check: () => Promise<void> | undefined,
): Promise<GoalChildLineageAgentLock | undefined> {
  const slot: { agent?: GoalChildLineageAgentLock } = {};
  if ("$client" in tx || capturing.has(tx)) {
    await check();
    return undefined;
  }
  capturing.set(tx, slot);
  try {
    await check();
    return slot.agent;
  } finally {
    capturing.delete(tx);
  }
}

const ownerSchema = z.strictObject({
  review: z.strictObject({
    taskId: z.string(),
    goalTaskId: z.string(),
    resultId: z.string(),
    attemptId: z.string(),
    goalieAgentId: z.number().int(),
    goalieProcess: z.strictObject({
      executionGeneration: z.number().int(),
      spawnIncarnationId: z.string().nullable(),
    }),
  }),
  freeze: z.strictObject({
    coordinatorAgentId: z.number().int(),
    executionGeneration: z.number().int(),
    branch: z.string(),
    freezeToken: z.string(),
  }),
  goalBranch: z.string(),
  headSha: z.string(),
});

export function goalChildLineageCommandMatches(
  owner: DispatchPolicy,
  target: Omit<RepoRuntimeTarget, "authority">,
  command: RuntimeCommandBody,
): boolean {
  const { review, goalBranch, headSha } = ownerSchema.parse(owner.args);
  return (
    target.taskId === review.goalTaskId &&
    target.taskRuntimeId === target.runtimeId &&
    target.fallbackAgentId === null &&
    command.type === "InspectGitMerge" &&
    command.agentId === String(review.goalieAgentId) &&
    command.submittedSha === headSha &&
    command.canonicalBranchRef === `refs/heads/${goalBranch}`
  );
}

export const goalChildLineageDispatchOwner = defineDispatchOwnerPolicy(
  GOAL_CHILD_LINEAGE_OWNER,
  ownerSchema,
  async (tx, { review, freeze, goalBranch, headSha }) => {
    const { lockGoalChildResultReviewAuthority } = await import("./results/review");
    const goalie = await lockGoalChildResultReviewAuthority(tx, review);
    const [writer] = await tx
      .select()
      .from(agents)
      .where(and(eq(agents.id, freeze.coordinatorAgentId), eq(agents.taskId, review.taskId)))
      .for("share")
      .limit(1);
    const [snapshot] = await tx
      .select({ id: resultItems.id })
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, review.attemptId),
          eq(resultItems.registeredType, "goal_child_snapshot"),
          eq(resultItems.role, "primary"),
          eq(resultItems.snapshotSourceTaskId, review.taskId),
          eq(resultItems.snapshotBranch, freeze.branch),
          eq(resultItems.snapshotHeadSha, headSha),
        ),
      )
      .for("share")
      .limit(1);
    const goalRepo = executionGitRepository(goalie.executionRepo);
    const childRepo = executionGitRepository(writer?.executionRepo ?? null);
    if (
      goalie.branchName !== goalBranch ||
      goalie.executionRepo?.readOnly !== false ||
      writer?.wireName !== "coordinator" ||
      writer.executionGeneration !== freeze.executionGeneration ||
      writer.branchName !== freeze.branch ||
      writer.goalAcceptanceFreezeToken !== freeze.freezeToken ||
      writer.goalAcceptanceFreezeStopConfirmedAt === null ||
      writer.state !== "unknown" ||
      !snapshot ||
      !goalRepo ||
      !childRepo ||
      !sameVerifiedGitRepository(goalRepo, childRepo)
    ) {
      throw new ProjectRepositoryMismatchError();
    }
    const slot = capturing.get(tx);
    if (slot) slot.agent = goalie;
  },
);
