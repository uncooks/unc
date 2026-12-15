import {
  prepareNormalWorkProjectParticipants,
  recheckNormalWorkProjectParticipants,
  NormalWorkPreparationChangedError,
} from "@/server/db/normal-work-authority";
import { eq } from "drizzle-orm";
import { isJsonObject } from "@/lib/json-value";
import { slackAuthoredReferenceText } from "../slack/blocks";
import { projects } from "@/server/db/schema";
import { getTransactionParent } from "@/server/db/transaction-scope";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import {
  applyTaskRefAttachmentsInTransaction,
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
  lockTaskRefAttachmentResourcesInTransaction,
} from "@/server/engine/task-ref-attachments";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { RoutingRefusal, RoutingRetry } from "./settlement";
import {
  attachDirectHumanDocumentRefsInTransaction,
  discoverDirectHumanTaskRefsInTransaction,
  validateDirectHumanTaskRefsInTransaction,
  type PreparedDirectHumanTaskRefs,
  prepareDirectHumanDocumentRefsInTransaction,
  revalidateDirectHumanDocumentRefsInTransaction,
  type PreparedDirectHumanDocumentRefs,
} from "@/server/engine/document-ref-ingress";
import { emptyHumanTextAttachments } from "@/server/engine/human-text-attachments";
import type { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";
import type { Tx } from "@/server/task-state/tx";
import { authorizedMemberText, readActorEligibility } from "./eligibility";
import { getIntegrationProvider, type InboxDelivery, type InboxOccurrence } from "./registry";

interface RoutingDocumentRefParticipant {
  inbox: InboxOccurrence;
  delivery: InboxDelivery;
  taskId: string;
  projectId: string;
  machineUserId: string;
  creating?: boolean;
}
interface PreparedRoutingReferences {
  documents?: PreparedDirectHumanDocumentRefs;
  taskRefs?: PreparedDirectHumanTaskRefs;
}
const preparedRoutingReferences = new WeakMap<Tx, Map<string, PreparedRoutingReferences>>();
const preparedKey = (inbox: InboxOccurrence, deliveryId: string, taskId: string, userId: string) =>
  JSON.stringify([
    deliveryId,
    inbox.id,
    inbox.subjectRevision,
    inbox.actor.providerUserId,
    taskId,
    userId,
    inbox.envelope.text ?? "",
  ]);

function isReplayedSlackInput(inbox: InboxOccurrence, delivery: InboxDelivery): boolean {
  return (
    inbox.provider === "slack" &&
    (delivery.inputRearmedAt !== null ||
      delivery.routingTrace.some(
        (entry) => entry.step === "requeued" && entry.reason === "owner_closed_before_delivery",
      ))
  );
}

/** An effective subject may use a staged revision. Its text must still belong to this actor. */
function slackAuthoredText(inbox: InboxOccurrence): string | null {
  if (
    !inbox.subjectKey ||
    inbox.subjectRevision === null ||
    inbox.isDelete ||
    inbox.envelope.ignoredReason ||
    (inbox.eventClass !== "fresh" && inbox.eventClass !== "input_mutation") ||
    !isJsonObject(inbox.payload)
  )
    return null;
  const message = inbox.payload.message ?? null;
  const author =
    inbox.payload.authenticatedActorProviderUserId ??
    (isJsonObject(message) ? message.user : undefined);
  if (author !== inbox.actor.providerUserId || !isJsonObject(message)) return null;
  return slackAuthoredReferenceText({
    text: typeof message.text === "string" ? message.text : undefined,
    blocks: message.blocks,
  });
}

/** Read-only discovery for every authored input in the committing root's complete prefix. */
export async function prepareRoutingHumanDocumentRefParticipants(
  tx: Tx,
  inputs: readonly RoutingDocumentRefParticipant[],
): Promise<void> {
  const held = preparedRoutingReferences.get(tx) ?? new Map<string, PreparedRoutingReferences>();
  const fresh = new Map<string, PreparedRoutingReferences>();
  const projectIds = new Set<string>();
  const rechecks = [];
  for (const input of inputs) {
    if (
      input.inbox.actor.machine ||
      input.inbox.actor.isBot ||
      isReplayedSlackInput(input.inbox, input.delivery)
    )
      continue;
    const principal = await readActorEligibility(
      tx,
      input.inbox,
      input.projectId,
      input.machineUserId,
    );
    if ("refused" in principal || !principal.userId) continue;
    const key = preparedKey(input.inbox, input.delivery.id, input.taskId, principal.userId);
    if (held.has(key) || fresh.has(key)) continue;
    const normalizedText =
      input.inbox.provider === "slack"
        ? slackAuthoredText(input.inbox)
        : (input.inbox.envelope.text ?? "");
    if (normalizedText === null) continue;
    const refsInput = {
      kind: "direct_human_message" as const,
      taskId: input.taskId,
      projectId: input.projectId,
      userId: principal.userId,
      normalizedText,
      urlPolicy: getExternalDocumentUrlPolicy(),
    };
    projectIds.add(input.projectId);
    if (input.inbox.provider === "slack") {
      const [project] = await tx
        .select({ slug: projects.slug })
        .from(projects)
        .where(eq(projects.id, input.projectId));
      if (!project) throw new RoutingRetry("attachment_destination_changed");
      const taskRefs = await discoverDirectHumanTaskRefsInTransaction(tx, {
        ...refsInput,
        taskId: input.creating ? undefined : input.taskId,
        host: {
          projectId: input.projectId,
          accountId: input.inbox.accountId,
          projectSlug: project.slug,
        },
        bestEffortLocalWireframes: true,
      });
      for (const id of taskRefs.projectIds) projectIds.add(id);
      fresh.set(key, { taskRefs });
    } else {
      const documents = await prepareDirectHumanDocumentRefsInTransaction(tx, refsInput);
      for (const document of documents.documents) projectIds.add(document.documentProjectId);
      fresh.set(key, { documents });
      rechecks.push(() => revalidateDirectHumanDocumentRefsInTransaction(tx, refsInput, documents));
    }
  }
  if (!fresh.size) return;
  try {
    await prepareNormalWorkProjectParticipants(tx, [...projectIds]);
    for (const recheck of rechecks) recheckNormalWorkProjectParticipants(tx, recheck);
    for (const [key, refs] of fresh) held.set(key, refs);
    preparedRoutingReferences.set(tx, held);
  } catch (error) {
    if (error instanceof AccountDeletionStartedError)
      throw new RoutingRefusal("account_is_being_deleted");
    if (error instanceof NormalWorkPreparationChangedError)
      throw new RoutingRetry("document_reference_participants_changed");
    throw error;
  }
}

function preparedTaskRefs(tx: Tx) {
  return [...(preparedRoutingReferences.get(tx)?.values() ?? [])].flatMap(({ taskRefs }) =>
    taskRefs?.refs ? [taskRefs.refs] : [],
  );
}

export function hasRoutingHumanTaskRefOwners(tx: Tx): boolean {
  return preparedTaskRefs(tx).some((prepared) => prepared.taskIds.length > 0);
}

/** Join the provider/member prefix before the final project batch. */
export async function lockRoutingHumanTaskRefAuthorities(tx: Tx): Promise<void> {
  for (const prepared of preparedTaskRefs(tx))
    await lockTaskRefAttachmentAuthorityInTransaction(tx, prepared);
}

/** Batch all decision members together; no source task locks below the recipient owner. */
export async function lockRoutingHumanTaskRefOwners(
  tx: Tx,
  extraTaskIds: readonly string[] = [],
): Promise<void> {
  try {
    await lockTaskRefAttachmentOwnersInTransaction(tx, preparedTaskRefs(tx), extraTaskIds);
  } catch (error) {
    if (error instanceof NormalWorkPreparationChangedError)
      throw new RoutingRetry("task_reference_participants_changed");
    throw error;
  }
}

export async function lockRoutingHumanTaskRefResources(
  tx: Tx,
  documentIds: readonly string[] = [],
): Promise<void> {
  await lockTaskRefAttachmentResourcesInTransaction(tx, preparedTaskRefs(tx), { documentIds });
}
function findPrepared(tx: Tx, key: string): PreparedRoutingReferences | undefined {
  for (let cursor: Tx | undefined = tx; cursor; cursor = getTransactionParent(cursor)) {
    const found = preparedRoutingReferences.get(cursor)?.get(key);
    if (found) return found;
  }
  return undefined;
}

export function preparedRoutingHumanDocuments(
  tx: Tx,
  inbox: InboxOccurrence,
  delivery: InboxDelivery,
  taskId: string,
  userId: string,
): PreparedDirectHumanDocumentRefs | undefined {
  const prepared = findPrepared(tx, preparedKey(inbox, delivery.id, taskId, userId));
  return prepared?.taskRefs?.documents ?? prepared?.documents;
}

/** Caller has admitted the human and holds task, delivery, routing-key and subject fences. */
export async function attachRoutingHumanDocumentRefs(
  tx: Tx,
  input: {
    inbox: InboxOccurrence;
    delivery: InboxDelivery;
    mode: "message" | "mutation";
    sourceChannelIds: readonly string[];
    taskId: string;
    userId?: string;
    emitted?: EmittedSystemInputs;
    deferNotices?: boolean;
  },
) {
  const attachments = emptyHumanTextAttachments();
  if (input.emitted) attachments.emitted = input.emitted;
  if (
    !input.userId ||
    !authorizedMemberText(input.inbox, input.userId) ||
    isReplayedSlackInput(input.inbox, input.delivery)
  )
    return { attachments, note: "" };
  const authored = input.inbox.provider === "slack" ? slackAuthoredText(input.inbox) : undefined;
  if (authored === null) return { attachments, note: "" };
  const prepared = findPrepared(
    tx,
    preparedKey(input.inbox, input.delivery.id, input.taskId, input.userId),
  );
  if (
    !prepared ||
    input.delivery.inboxId !== input.inbox.id ||
    (authored !== undefined && authored !== prepared.taskRefs?.input.normalizedText)
  )
    throw new RoutingRetry("document_reference_participants_unprepared");
  const taskRefs = prepared.taskRefs;
  const documents = taskRefs?.documents ?? prepared.documents;

  if (taskRefs) {
    try {
      const admission = await validateDirectHumanTaskRefsInTransaction(tx, taskRefs, input.taskId);
      if (admission) {
        await associateWireframeReferencesInTransaction(tx, {
          kind: "author_controlled_wireframe_text",
          markdown: taskRefs.input.normalizedText,
          taskId: input.taskId,
          actor: { kind: "human", userId: input.userId },
          participationOrigin: "independent",
          preparedWireframeCitations: admission.preparedWireframeCitations,
          preparedWireframeCitationsOnly: true,
        });
        await applyTaskRefAttachmentsInTransaction(tx, admission);
      }
    } catch (error) {
      if (error instanceof NormalWorkPreparationChangedError)
        throw new RoutingRetry("task_reference_participants_changed");
      throw error;
    }
  }
  const provider = getIntegrationProvider(input.inbox.provider);
  const contribution = await provider.contributeHumanDocumentIngress?.(tx, {
    inbox: input.inbox,
    deliveryId: input.delivery.id,
    taskId: input.taskId,
    userId: input.userId,
    mode: input.mode,
    sourceChannelIds: input.sourceChannelIds,
  });
  if (contribution?.documentMention && contribution.documentMention.provider !== provider.id)
    throw new Error("Document mention provider does not match admitted provider");
  const urlPolicy = getExternalDocumentUrlPolicy();
  const normalizedText = input.inbox.envelope.text ?? "";
  attachments.authoredText = normalizedText;
  const rejected: true[] = [];
  attachments.notices = await attachDirectHumanDocumentRefsInTransaction(tx, {
    kind: "direct_human_message",
    documentMention: contribution?.documentMention,
    providerSynchronization: provider.contributeHumanDocumentIngress ? "deferred" : undefined,
    normalizedText: taskRefs?.input.normalizedText ?? normalizedText,
    urlPolicy,
    userId: input.userId,
    taskId: input.taskId,
    emitted: attachments.emitted,
    unresolvable: "ignore",
    prepared: documents ? { ...documents, taskId: input.taskId } : undefined,
    deferNotices: input.deferNotices,
    onRejectedRef: () => {
      rejected.push(true);
    },
  });
  return {
    attachments,
    note: routingHumanDocumentRefNote(rejected.length),
  };
}

export type RoutingHumanDocumentRefs = Awaited<ReturnType<typeof attachRoutingHumanDocumentRefs>>;

/** A rejected reference adds no grant or authority. */
export function routingHumanDocumentRefNote(rejectedCount: number): string {
  return rejectedCount > 0
    ? "[Document reference not attached: unavailable or not authorized.]"
    : "";
}
