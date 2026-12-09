import { requiresGoalChildMemberApproval } from "../child-routing";
import { isAutonomousTask, hasConversationRetention } from "@/lib/task-policy";
import type { ResultProviderReceipt } from "@/server/db/json-types";

export interface MemberCompletionTask {
  executionPolicy: import("@/server/db/json-types").TaskExecutionPolicy;
  kind: "regular" | "manager" | "goal" | "collab";
  origin: "ui" | "channel";
  deliveryCode: "required" | "not_required" | null;
  goalTaskId: string | null;
  parentTaskId?: string | null;
  userManaged?: boolean;
  validationEffort: string;
}

export type ResultAcceptanceClass =
  | "member_review"
  | "repository_merge"
  | "goal_child_member_approval"
  | "goal_child"
  | "goal_parent"
  | "postmerge_repair"
  | "unsupported";

export type ResultAcceptanceAuthority =
  | "collab_parent"
  | "ordinary_member"
  | "member_merge"
  | "provider_merge"
  | "goal_child"
  | "automatic";

/**
 * The frozen repository snapshot carries no change against its base: the
 * runtime found the submitted head's tree equal to its fork point's. Such a
 * Result is never pushed, opens no PR and has no merge to wait for.
 */
export function isEmptyRepositoryReceipt(
  receipt: ResultProviderReceipt | null | undefined,
): boolean {
  return receipt?.emptyDiff === true;
}

/**
 * Classify acceptance policy from the task and its frozen primary Result type.
 * Root goal repository Results admit member acceptance and member merge.
 * A post-merge document repair replacement carries the already-merged
 * repository snapshot, so it has no merge left and accepts like a member review
 * on any task kind, goal parents included. An empty repository snapshot has
 * nothing to merge either, so outside goals it accepts like a member review.
 */
export function classifyResultAcceptance(
  task: MemberCompletionTask,
  primaryType: string | null,
  options: { postmergeRepair?: boolean; emptyRepository?: boolean } = {},
): ResultAcceptanceClass {
  if (requiresGoalChildMemberApproval(task)) return "goal_child_member_approval";
  if (options.postmergeRepair === true && primaryType === "repository_snapshot") {
    return "postmerge_repair";
  }
  if (task.kind === "goal") return "goal_parent";
  if (task.goalTaskId !== null) return "goal_child";
  if (primaryType === "document_proposal") return "member_review";
  if (primaryType === "repository_snapshot") {
    return options.emptyRepository === true ? "member_review" : "repository_merge";
  }
  if (
    primaryType !== null &&
    hasConversationRetention(task) &&
    task.executionPolicy.deliveryCode === "not_required"
  ) {
    return "member_review";
  }
  return isMemberCompletableResultConsumer(task) ? "member_review" : "unsupported";
}

export function resultAcceptanceAllows(
  acceptanceClass: ResultAcceptanceClass,
  authority: ResultAcceptanceAuthority,
  context?: { task: Pick<MemberCompletionTask, "kind" | "goalTaskId">; primaryType: string | null },
): boolean {
  if (acceptanceClass === "goal_parent") {
    return (
      context?.task.kind === "goal" &&
      context.task.goalTaskId === null &&
      context.primaryType === "repository_snapshot" &&
      (authority === "ordinary_member" || authority === "member_merge")
    );
  }
  if (acceptanceClass === "member_review" || acceptanceClass === "postmerge_repair") {
    return (
      authority === "ordinary_member" ||
      authority === "automatic" ||
      (authority === "collab_parent" && acceptanceClass === "member_review")
    );
  }
  if (acceptanceClass === "repository_merge") {
    return (
      authority === "ordinary_member" ||
      authority === "member_merge" ||
      authority === "provider_merge"
    );
  }
  return (
    (acceptanceClass === "goal_child" || acceptanceClass === "goal_child_member_approval") &&
    authority === "goal_child"
  );
}

/** Consumers that allow a member to accept an exact submitted Result. */
export function isMemberCompletableResultConsumer(task: MemberCompletionTask): boolean {
  if (task.kind === "goal" || task.goalTaskId !== null) {
    return false;
  }
  return isAutonomousTask(task) || task.executionPolicy.deliveryCode === "not_required";
}
