import { wireframeParticipationSql } from "@/server/engine/wireframe-attachments";
import { isPatHost } from "@/lib/manager-task";
import { and, asc, eq } from "drizzle-orm";
import { parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  runtimes,
  tasks,
  taskStates,
  taskAttachments,
  wireframeRevisions,
  wireframes,
} from "@/server/db/schema";
import { agentInputCapability } from "@/server/engine/agent-input-capability";

export type WireframeCommentEligibility =
  | { state: "eligible_live"; reason: string }
  | { state: "eligible_will_wake"; reason: string }
  | { state: "eligible_will_recover"; reason: string }
  | { state: "no_primary"; reason: string }
  | { state: "terminal_refusal"; reason: string };

/** Advisory browser state. Submission repeats every check inside its transaction. */
export async function getWireframeCommentEligibility(
  db: AppDb,
  input: { projectId: string; projectSlug: string; taskId: string; ref: string },
): Promise<WireframeCommentEligibility | null> {
  const parsed = parseUncRef(input.ref);
  if (parsed?.kind !== "wireframeRevision" || parsed.projectSlug !== input.projectSlug) {
    return null;
  }

  const [task] = await db
    .select({
      kind: tasks.kind,
      workflowId: tasks.workflowId,
      phase: taskStates.phase,
      assessMode: taskStates.assessMode,
    })
    .from(tasks)
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)))
    .limit(1);
  if (!task) return null;

  const [target] = await db
    .select({ revisionId: wireframeRevisions.id })
    .from(wireframes)
    .innerJoin(
      wireframeRevisions,
      and(
        eq(wireframeRevisions.wireframeId, wireframes.id),
        eq(wireframeRevisions.version, parsed.revision),
      ),
    )
    .innerJoin(
      taskAttachments,
      and(
        eq(taskAttachments.taskProjectId, wireframes.projectId),
        eq(taskAttachments.taskId, input.taskId),
        eq(taskAttachments.wireframeId, wireframes.id),
        wireframeParticipationSql(),
      ),
    )
    .where(
      and(eq(wireframes.projectId, input.projectId), eq(wireframes.seq, parsed.wireframeSequence)),
    )
    .limit(1);
  if (!target) return null;
  if (task.phase === "closed") {
    return {
      state: "terminal_refusal",
      reason: "Closed tasks cannot receive wireframe notes.",
    };
  }

  const [agent] = await db
    .select()
    .from(agents)
    .where(
      isPatHost(task)
        ? eq(agents.taskId, input.taskId)
        : and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")),
    )
    .orderBy(asc(agents.id))
    .limit(1);
  if (!agent) {
    return {
      state: "no_primary",
      reason: "This task has no primary agent to receive wireframe notes.",
    };
  }
  const [runtime] = agent.runtimeId
    ? await db.select().from(runtimes).where(eq(runtimes.id, agent.runtimeId)).limit(1)
    : [];
  const capability = agentInputCapability(agent, runtime ?? null).capability;
  if (capability === "drop") {
    return {
      state: "terminal_refusal",
      reason: "This task's primary agent cannot receive wireframe notes.",
    };
  }
  if (capability === "queue") {
    return {
      state: "eligible_will_wake",
      reason: "The primary agent will wake when these notes are sent.",
    };
  }
  if (task.phase === "assess" && task.assessMode === "dormant") {
    return {
      state: "eligible_will_wake",
      reason: "The dormant task will wake when these notes are sent.",
    };
  }
  if (capability === "start") {
    return {
      state: "eligible_will_recover",
      reason: "The primary agent will restart when these notes are sent.",
    };
  }
  return { state: "eligible_live", reason: "Send notes to this task's primary agent." };
}
