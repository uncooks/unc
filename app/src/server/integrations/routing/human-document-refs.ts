import {
  prepareNormalWorkProjectParticipants,
  recheckNormalWorkProjectParticipants,
  NormalWorkPreparationChangedError,
} from "@/server/db/normal-work-authority";
import { AccountDeletionStartedError } from "@/server/db/account-deletion-authority";
import { RoutingRefusal, RoutingRetry } from "./settlement";
import {
  attachDirectHumanDocumentRefsInTransaction,
  prepareDirectHumanDocumentRefsInTransaction,
  revalidateDirectHumanDocumentRefsInTransaction,
  type PreparedDirectHumanDocumentRefs,
} from "@/server/engine/document-ref-ingress";
import { emptyHumanTextAttachments } from "@/server/engine/human-text-attachments";
import type { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";
import type { Tx } from "@/server/task-state/tx";
import { authorizedMemberText, readActorEligibility } from "./eligibility";
import { getIntegrationProvider, type InboxOccurrence } from "./registry";

interface RoutingDocumentRefParticipant {
  inbox: InboxOccurrence;
  taskId: string;
  projectId: string;
  machineUserId: string;
}
const preparedRoutingReferences = new WeakMap<Tx, Map<string, PreparedDirectHumanDocumentRefs>>();
const preparedKey = (inbox: InboxOccurrence, taskId: string, userId: string) =>
  JSON.stringify([inbox.id, taskId, userId, inbox.envelope.text ?? ""]);

/** Authorized read-only discovery for every input in the committing root's complete prefix. */
export async function prepareRoutingHumanDocumentRefParticipants(
  tx: Tx,
  inputs: readonly RoutingDocumentRefParticipant[],
): Promise<void> {
  const discovered = [];
  for (const input of inputs) {
    if (input.inbox.actor.machine || input.inbox.actor.isBot) continue;
    const principal = await readActorEligibility(
      tx,
      input.inbox,
      input.projectId,
      input.machineUserId,
    );
    if ("refused" in principal || !principal.userId) continue;
    const refsInput = {
      kind: "direct_human_message" as const,
      taskId: input.taskId,
      projectId: input.projectId,
      userId: principal.userId,
      normalizedText: input.inbox.envelope.text ?? "",
      urlPolicy: getExternalDocumentUrlPolicy(),
    };
    const refs = await prepareDirectHumanDocumentRefsInTransaction(tx, refsInput);
    discovered.push({
      key: preparedKey(input.inbox, input.taskId, principal.userId),
      refsInput,
      refs,
    });
  }
  if (!discovered.length) return;
  const held =
    preparedRoutingReferences.get(tx) ?? new Map<string, PreparedDirectHumanDocumentRefs>();
  const fresh = discovered.filter((each) => {
    const existing = held.get(each.key);
    if (existing && JSON.stringify(existing) !== JSON.stringify(each.refs))
      throw new RoutingRetry("document_reference_participants_changed");
    return !existing;
  });
  if (!fresh.length) return;
  try {
    await prepareNormalWorkProjectParticipants(
      tx,
      fresh.flatMap(({ refs }) => [
        refs.projectId,
        ...refs.documents.map((document) => document.documentProjectId),
      ]),
    );
    for (const each of fresh) {
      held.set(each.key, each.refs);
      recheckNormalWorkProjectParticipants(tx, () =>
        revalidateDirectHumanDocumentRefsInTransaction(tx, each.refsInput, each.refs),
      );
    }
    preparedRoutingReferences.set(tx, held);
  } catch (error) {
    if (error instanceof AccountDeletionStartedError)
      throw new RoutingRefusal("account_is_being_deleted");
    if (error instanceof NormalWorkPreparationChangedError)
      throw new RoutingRetry("document_reference_participants_changed");
    throw error;
  }
}

/** Caller has admitted the human and holds task, delivery, routing-key and subject fences. */
export async function attachRoutingHumanDocumentRefs(
  tx: Tx,
  input: {
    inbox: InboxOccurrence;
    deliveryId: string;
    mode: "message" | "mutation";
    sourceChannelIds: readonly string[];
    taskId: string;
    userId?: string;
    emitted?: EmittedSystemInputs;
    prepared?: PreparedDirectHumanDocumentRefs;
    deferNotices?: boolean;
  },
) {
  const attachments = emptyHumanTextAttachments();
  if (input.emitted) attachments.emitted = input.emitted;
  if (!input.userId || !authorizedMemberText(input.inbox, input.userId))
    return { attachments, note: "" };
  const prepared = preparedRoutingReferences
    .get(tx)
    ?.get(preparedKey(input.inbox, input.taskId, input.userId));
  if (!prepared) throw new RoutingRetry("document_reference_participants_unprepared");
  if (
    input.prepared &&
    JSON.stringify(input.prepared.documents) !== JSON.stringify(prepared.documents)
  )
    throw new RoutingRetry("document_reference_participants_changed");
  const provider = getIntegrationProvider(input.inbox.provider);
  const contribution = await provider.contributeHumanDocumentIngress?.(tx, {
    inbox: input.inbox,
    deliveryId: input.deliveryId,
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
    normalizedText,
    urlPolicy,
    userId: input.userId,
    taskId: input.taskId,
    emitted: attachments.emitted,
    unresolvable: "ignore",
    prepared: input.prepared ?? prepared,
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
