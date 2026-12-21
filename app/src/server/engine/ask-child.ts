/**
 * `ask_child`: a goalie or collab coordinator asks a live direct child's
 * coordinator a question.
 *
 * Two todos form one cross-task pair (`linkedTodoId` both ways): the asker's
 * own source question on the parent task (created by and targeted at the
 * asker, so it stays awaiting a response) and the mirrored question on the
 * child task, targeted at the child coordinator with no creating agent. A
 * linked child stamps both with its retained admission for deletion settlement
 * and read-time projection. The child answers its
 * todo through `answer_question`; that commit arms
 * `parent_answer_propagation:<mirror id>` (`parent-answer-propagation.ts`),
 * which closes the source and delivers the answer to the asker.
 *
 * Both inputs go through `bridge-input.ts`, which revives a finally stopped
 * recipient instead of letting the drain drop the input. Neither side leaves
 * Result review, and the child is never shown anything of the parent beyond
 * the question.
 */
import {
  applyParentAgentTaskRefsInTransaction,
  discoverParentAgentTaskRefsInTransaction,
  validateParentAgentTaskRefsInTransaction,
  type PreparedParentAgentTaskRefs,
  publishParentAgentDocumentGrants,
  type ParentAgentDocumentGrants,
} from "@/server/engine/parent-agent-document-refs";
import { eq, max } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { agents, projects, taskStates, tasks, todos } from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockNormalWorkAccounts, lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import {
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
} from "./task-ref-attachments";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { Tx } from "@/server/task-state/tx";
import { formatTaskRef } from "@/lib/unc-ref";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import { deliverBridgeInput, reserveBridgeInputInTransaction } from "./bridge-input";
import { loadChildAdmission } from "./child-admissions";
import { getCoordinatorAgentForTask } from "./coordinator";
import { childAdmissionMarker } from "./handoff-event";
import { PARENT_PEER_LABEL } from "@/lib/cross-task-peer";
import { takeOverTerminalMemoryRepairCycle } from "./memory/terminal-repair-owner";
import { McpToolError } from "./mcp-tool-error";
import {
  ASK_CHILD_CLOSED_REFUSAL,
  ASK_CHILD_NO_COORDINATOR_REFUSAL,
  formatAskChildSourceContent,
  formatParentQuestionLine,
} from "./messages";
import { lockParentCommandAuthority, resolveDirectChild } from "./parent-authority";
import { readTaskLifecycleState } from "./task-lifecycle-state";
import { productionTaskEntityMutationBoundary, publishCommittedTaskMutation } from "./user-signals";

interface AskChildInput {
  ref: string;
  content: string;
}

interface AskChildPrefix {
  input: AskChildInput;
  child: typeof tasks.$inferSelect;
  refs: PreparedParentAgentTaskRefs | undefined;
}

const askChildPrefixes = new WeakMap<object, AskChildPrefix>();

async function prepareAskChild(
  tx: Tx,
  session: ResolvedMcpSession,
  input: AskChildInput,
): Promise<AskChildPrefix> {
  const child = await resolveDirectChild(tx, session, input.ref, { discoveryOnly: true });
  const refs = await discoverParentAgentTaskRefsInTransaction(tx, {
    session,
    destinationProjectId: child.projectId,
    taskId: child.id,
    markdown: [input.content],
  });
  if (session.childParent === "collab")
    await lockNormalWorkAccounts(tx, { accountIds: [session.accountId] });
  if (refs) await lockTaskRefAttachmentAuthorityInTransaction(tx, refs.attachmentRefs);
  const admitted = await resolveDirectChild(tx, session, input.ref, { authorityOnly: true });
  if (admitted.id !== child.id) throw new McpToolError("child parent relation changed");
  if (session.childParent === "collab")
    await lockNormalWorkProjects(
      tx,
      refs?.attachmentRefs.projectIds ?? [session.projectId, child.projectId],
    );
  if (refs) await lockTaskRefAttachmentOwnersInTransaction(tx, refs.attachmentRefs);
  await lockParentCommandAuthority(tx, session, session.taskId, child.id);
  return { input, child, refs };
}

/** MCP `beforeTaskLock`: linked-child and citation authority before the owner batch. */
export function askChildPrelock(session: ResolvedMcpSession, input: AskChildInput) {
  return {
    beforeTaskLock: async (tx: Tx) => {
      askChildPrefixes.set(tx, await prepareAskChild(tx, session, input));
    },
  };
}

export async function mcpAskChild(
  db: AppDb,
  session: ResolvedMcpSession,
  input: AskChildInput,
): Promise<{ id: number; todoId: string }> {
  const prefix = askChildPrefixes.get(db);
  if (!("$client" in db) && prefix?.input !== input)
    throw new McpToolError("cited refs changed; retry");
  const target =
    prefix?.child ?? (await resolveDirectChild(db, session, input.ref, { discoveryOnly: true }));
  let documentGrants: ParentAgentDocumentGrants | null = null;
  const boundary = productionTaskEntityMutationBoundary(db);
  const run = async (tx: Tx) => {
    documentGrants = null;
    const prepared = prefix ?? (await prepareAskChild(tx, session, input));
    const child = await resolveDirectChild(tx, session, input.ref);
    if (child.id !== target.id || prepared.child.id !== target.id)
      throw new McpToolError("child parent relation changed");
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, child.id)).for(TASK_ROW_LOCK);
    await tx.select().from(taskStates).where(eq(taskStates.taskId, child.id)).for("update");
    const state = await readTaskLifecycleState(tx, child.id);
    if (!state || state.phase === "closed") throw new McpToolError(ASK_CHILD_CLOSED_REFUSAL);
    const coordinator = await getCoordinatorAgentForTask(tx, child.id);
    if (!coordinator) throw new McpToolError(ASK_CHILD_NO_COORDINATOR_REFUSAL);
    await tx
      .select({ id: agents.id })
      .from(agents)
      .where(eq(agents.id, coordinator.id))
      .for("update");
    const admission = await loadChildAdmission(tx, child.id);
    const [project] = await tx
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, child.projectId))
      .limit(1);
    if (!project) throw new McpToolError("child task not found");
    const childRef = formatTaskRef(project.slug, child.number);
    const parentRef = formatTaskRef(session.projectSlug, session.taskNumber);

    return boundary.mutateBatchInTransaction(tx, [session.taskId, child.id], async (ownerTx) => {
      const refAdmission = await validateParentAgentTaskRefsInTransaction(
        ownerTx,
        prepared.refs,
        child.id,
      );
      documentGrants = await applyParentAgentTaskRefsInTransaction(ownerTx, refAdmission);
      const sourceId = ulid();
      const mirrorId = ulid();
      const [parentSeq] = await ownerTx
        .select({ m: max(todos.seq) })
        .from(todos)
        .where(eq(todos.taskId, session.taskId));
      const [childSeq] = await ownerTx
        .select({ m: max(todos.seq) })
        .from(todos)
        .where(eq(todos.taskId, child.id));
      const sourceSeq = (parentSeq?.m ?? 0) + 1;
      const mirrorSeq = (childSeq?.m ?? 0) + 1;
      const notificationIdentity = `ask-child:${mirrorId}`;
      const reservation = await reserveBridgeInputInTransaction(
        ownerTx,
        {
          taskId: child.id,
          targetAgentId: coordinator.id,
          payload: formatParentQuestionLine({ parentRef, content: input.content, seq: mirrorSeq }),
          interruptAfterInput: false,
          kind: "question",
          refId: mirrorId,
          notificationId: admission
            ? childAdmissionMarker(admission.id, notificationIdentity).dedupeKey
            : notificationIdentity,
          sender: { wire: PARENT_PEER_LABEL },
          todoSeq: mirrorSeq,
          body: input.content,
        },
        {
          emit: {
            ...(admission ? childAdmissionMarker(admission.id, notificationIdentity) : {}),
            kind: "question",
            sender: { wire: PARENT_PEER_LABEL },
            todoSeq: mirrorSeq,
            body: input.content,
          },
        },
      );
      await takeOverTerminalMemoryRepairCycle(ownerTx, session.taskId);
      await takeOverTerminalMemoryRepairCycle(ownerTx, child.id);
      await ownerTx.insert(todos).values([
        {
          id: sourceId,
          taskId: session.taskId,
          seq: sourceSeq,
          content: formatAskChildSourceContent({ childRef, content: input.content }),
          createdByAgentId: session.agentId,
          kind: "question",
          targetType: "agent",
          targetAgentId: session.agentId,
          linkedTodoId: mirrorId,
          childAdmissionId: admission?.id ?? null,
        },
        {
          id: mirrorId,
          taskId: child.id,
          seq: mirrorSeq,
          content: input.content,
          createdByAgentId: null,
          kind: "question",
          targetType: "agent",
          targetAgentId: coordinator.id,
          linkedTodoId: sourceId,
          childAdmissionId: admission?.id ?? null,
        },
      ]);
      const agentSources = reservation.agentChanged
        ? (["agents", "agents.live", "agents.detail"] as const)
        : [];
      return {
        value: { sourceId, sourceSeq, reservation },
        targets: [
          { taskId: session.taskId, sources: ["todos"] },
          { taskId: child.id, sources: ["todos", ...agentSources] },
        ],
      };
    });
  };
  const settlement = await boundary.settleForPublication(
    // A fenced caller owns the commit; failures abort that owner.
    "$client" in db ? db.transaction(run) : run(db),
    [session.taskId, target.id],
  );
  const { sourceId, sourceSeq, reservation } = settlement.value;
  await publishCommittedTaskMutation(db, {
    taskId: session.taskId,
    signals: [{ tag: "todoChanged" }],
    settlement,
  });
  await publishCommittedTaskMutation(db, {
    taskId: target.id,
    signals: [
      { tag: "todoChanged" },
      ...(reservation.agentChanged ? [{ tag: "agentChanged" as const }] : []),
    ],
    settlement,
  });
  await publishParentAgentDocumentGrants(db, documentGrants);
  runAfterCommit(db, "ask_child delivery", (root) =>
    deliverBridgeInput(root, reservation, { publishInputEvent: true }),
  );
  return { id: sourceSeq, todoId: sourceId };
}
