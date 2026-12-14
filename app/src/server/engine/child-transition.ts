import type { ChildTaskTransitionPayload } from "@/lib/child-task-transition";
import type { Tx } from "@/server/task-state/tx";
import { insertTaskEventRowIfAbsent } from "./events";
import { childAdmissionMarker } from "./handoff-event";
import { sourceChildAdmission } from "./linked-child-input-authority";

type TransitionFact = Omit<ChildTaskTransitionPayload, "type" | "childTaskId">;

export interface CompanionChildTransition {
  eventType: "ChildTaskTransition";
  payload: ChildTaskTransitionPayload;
  dedupeKey: string;
}

export function childTransitionCompanion(
  childTaskId: string,
  identity: string,
  fact: TransitionFact,
): CompanionChildTransition {
  return {
    eventType: "ChildTaskTransition",
    payload: { type: "ChildTaskTransition", childTaskId, ...fact },
    dedupeKey: `child_transition:notice:${identity}`,
  };
}

/** Notice paths already own pending-input admission. Bind a cross-project primary to its admission. */
export async function insertChildTransitionCompanion(
  tx: Tx,
  parentId: string,
  companion: CompanionChildTransition,
) {
  const { childTaskId } = companion.payload;
  if (!childTaskId) return undefined;
  const { crossProject, admission } = await sourceChildAdmission(tx, {
    taskId: parentId,
    sourceChildTaskId: childTaskId,
  });
  if (
    crossProject &&
    (admission?.tombstoneState !== null || admission.parentTaskIdentity !== parentId)
  )
    return undefined;
  return (
    (
      await insertTaskEventRowIfAbsent(tx, {
        ...companion,
        taskId: parentId,
        agentId: null,
        source: "system",
        publication: "caller",
        dedupeKey: admission
          ? childAdmissionMarker(admission.id, companion.dedupeKey).dedupeKey
          : companion.dedupeKey,
      })
    ).row ?? undefined
  );
}
