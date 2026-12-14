import type { CollabParentAcceptance } from "./parent-acceptance-schema";
export type { CollabParentAcceptance } from "./parent-acceptance-schema";
import {
  prepareResultReviewTransaction,
  prelockResultReviewTransaction,
  resultReviewTransactionPrelocks,
} from "./review-locks";
import type { Tx } from "@/server/task-state/tx";
import {
  assertCollabParentCommand,
  prelockCollabParentAcceptance,
} from "./collab-parent-authority";
import { acquireGoalChildEntry } from "../goal-child-entry";
import { McpToolError } from "../mcp-tool-error";

/** Provider/cancellation prefixes and then the parent entry precede child ownership. */
export async function prelockCollabParentReview(
  tx: Tx,
  input: {
    taskId: string;
    resultId: string;
    attemptId: string;
    parentAcceptance: CollabParentAcceptance;
  },
  decision: "accept" | "changes_requested",
) {
  await prelockCollabParentAcceptance(tx, input.taskId, input.parentAcceptance);
  const identity = {
    taskId: input.taskId,
    resultId: input.resultId,
    attemptId: input.attemptId,
    decision,
  };
  if (!resultReviewTransactionPrelocks(tx, identity))
    await prelockResultReviewTransaction(tx, await prepareResultReviewTransaction(tx, identity));
}

async function acquireCollabParentCommand(
  tx: Tx,
  childId: string,
  authority: CollabParentAcceptance,
) {
  const entry = await acquireGoalChildEntry(
    tx,
    childId,
    authority.parentTaskId,
    authority.actorAgentId,
  );
  const child = await assertCollabParentCommand(tx, childId, authority, entry?.locked);
  return { entry, child };
}

/** Caller has the authority prefix; this mints the exact parent-first entry. */
export async function authorizeCollabParentCommand(
  tx: Tx,
  childId: string,
  authority: CollabParentAcceptance,
) {
  return (await acquireCollabParentCommand(tx, childId, authority)).entry;
}

export async function authorizeCollabParentAcceptance(
  tx: Tx,
  childId: string,
  authority: CollabParentAcceptance,
) {
  const { entry, child } = await acquireCollabParentCommand(tx, childId, authority);
  if (child.userManaged || child.executionPolicy.deliveryCode === "required")
    throw new McpToolError("user-managed child: members accept and merge this child's PR");
  if (child.goalTaskId !== null)
    throw new McpToolError("collab child uses ordinary Result acceptance");
  return entry;
}
