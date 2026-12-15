import { routingSubjectNamespace } from "../forge/remote-routing";
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationSubjects,
  tasks,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { NormalizedOccurrence } from "./registry";

/** A mutation's prose cannot re-designate an already selected subject. */
export async function readMutationOrigin(
  tx: Tx,
  inbox: Pick<NormalizedOccurrence, "accountId" | "provider" | "connectionKey" | "eventClass"> & {
    subjectKey?: string | null;
    accessTarget?: import("./registry").InboxOccurrence["accessTarget"];
  },
): Promise<string | null> {
  if (inbox.eventClass !== "input_mutation" || !inbox.subjectKey) return null;
  const [subject] = await tx
    .select()
    .from(integrationSubjects)
    .where(
      and(
        eq(integrationSubjects.accountId, inbox.accountId),
        eq(integrationSubjects.provider, inbox.provider),
        eq(integrationSubjects.connectionKey, routingSubjectNamespace(inbox)),
        eq(integrationSubjects.subjectKey, inbox.subjectKey),
      ),
    );
  if (subject?.taskId) {
    const [owner] = await tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, subject.taskId));
    return owner?.projectId ?? null;
  }
  if (subject?.canonicalDeliveryId) {
    const [original] = await tx
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.id, subject.canonicalDeliveryId));
    const selected = original?.destinationProjectId ?? original?.createProjectId;
    if (selected) return selected;
  }
  if (routingSubjectNamespace(inbox) !== inbox.connectionKey) return null;
  // Admission selects a destination before a worker reserves the canonical subject.
  const [admittedOriginal] = await tx
    .select({
      destination: integrationInboxDeliveries.destinationProjectId,
      selected: integrationInboxDeliveries.createProjectId,
    })
    .from(integrationInboxDeliveries)
    .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
    .where(
      and(
        eq(integrationInbox.accountId, inbox.accountId),
        eq(integrationInbox.provider, inbox.provider),
        eq(integrationInbox.connectionKey, inbox.connectionKey),
        eq(integrationInbox.subjectKey, inbox.subjectKey),
        inArray(integrationInbox.eventClass, ["fresh", "state_fact"]),
        or(
          isNotNull(integrationInboxDeliveries.destinationProjectId),
          isNotNull(integrationInboxDeliveries.createProjectId),
        ),
      ),
    )
    .orderBy(asc(integrationInboxDeliveries.admittedAt), asc(integrationInboxDeliveries.id))
    .limit(1);
  const selected = admittedOriginal?.destination ?? admittedOriginal?.selected;
  if (selected) return selected;
  const marker = subject?.winningContent?.stagingAuthority;
  return marker &&
    typeof marker === "object" &&
    !Array.isArray(marker) &&
    typeof marker.projectId === "string"
    ? marker.projectId
    : null;
}
