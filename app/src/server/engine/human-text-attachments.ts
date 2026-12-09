import {
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  prepareNormalWorkProjectParticipants,
  recheckNormalWorkProjectParticipants,
} from "@/server/db/normal-work-authority";
import type { AppDb } from "@/server/db/client";
import {
  dispatchDocumentAttachmentNotices,
  reserveUncitedDocumentAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeCitations,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import type { CoveredAttachmentNotice } from "@/server/db/schema";
import {
  attachDirectHumanDocumentRefsInTransaction,
  prepareDirectHumanDocumentRefsInTransaction,
  revalidateDirectHumanDocumentRefsInTransaction,
  type PreparedDirectHumanDocumentRefs,
} from "@/server/engine/document-ref-ingress";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { associateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
import { getExternalDocumentUrlPolicy } from "@/server/routing/document-url-policy";
import { runAfterCommit } from "@/server/task-state/effects/deferred-dispatch";
import type { Tx } from "@/server/task-state/tx";

/** What one transaction attempt granted. Published once that attempt commits. */
export interface HumanTextAttachments {
  emitted: EmittedSystemInputs;
  notices: DocumentAttachmentNoticeTrigger[];
  /** The text the grants came from; read when deferred notices are reserved. */
  authoredText: string;
}

export function emptyHumanTextAttachments(): HumanTextAttachments {
  return { emitted: new EmittedSystemInputs(), notices: [], authoredText: "" };
}

/**
 * Reserve notices of a `deferNotices` attachment once the coordinator-bound
 * input is built, before it is inserted. Returns the notices that input stands
 * in for; store them on its row as `coveredAttachmentNotices`.
 */
export async function reserveHumanTextAttachmentNoticesInTransaction(
  tx: Tx,
  attachments: HumanTextAttachments,
  delivered?: DocumentAttachmentNoticeCitations["delivered"],
): Promise<CoveredAttachmentNotice[]> {
  return reserveUncitedDocumentAttachmentNoticesInTransaction(
    tx,
    attachments.notices,
    attachments.emitted,
    { authoredText: attachments.authoredText, delivered },
  );
}

interface HumanTextReferenceInput {
  userId: string;
  taskId: string;
  markdown: string;
}
const preparedReferences = new WeakMap<Tx, Map<string, PreparedDirectHumanDocumentRefs>>();
const referenceKey = (input: HumanTextReferenceInput) =>
  JSON.stringify([input.userId, input.taskId, input.markdown]);

/** Root-only batch discovery keeps all account/project authority ahead of native owners. */
async function discoverHumanTextReferences(
  tx: Tx,
  input: HumanTextReferenceInput | readonly HumanTextReferenceInput[],
) {
  const inputs: readonly HumanTextReferenceInput[] = "taskId" in input ? [input] : input;
  const discovered = [];
  for (const each of inputs) {
    const refsInput = {
      kind: "direct_human_message" as const,
      taskId: each.taskId,
      userId: each.userId,
      normalizedText: each.markdown,
      urlPolicy: getExternalDocumentUrlPolicy(),
      unresolvable: "throw" as const,
    };
    discovered.push({
      input: each,
      refsInput,
      refs: await prepareDirectHumanDocumentRefsInTransaction(tx, refsInput),
    });
  }
  return discovered;
}

function retainHumanTextReferences(
  tx: Tx,
  discovered: Awaited<ReturnType<typeof discoverHumanTextReferences>>,
) {
  const held = preparedReferences.get(tx) ?? new Map<string, PreparedDirectHumanDocumentRefs>();
  for (const each of discovered) held.set(referenceKey(each.input), each.refs);
  preparedReferences.set(tx, held);
}

export async function prepareHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput | readonly HumanTextReferenceInput[],
): Promise<void> {
  const discovered = await discoverHumanTextReferences(tx, input);
  const projectIds = discovered.flatMap(({ refs }) => [
    refs.projectId,
    ...refs.documents.map((document) => document.documentProjectId),
  ]);
  await lockNormalWorkAccounts(tx, { projectIds });
  await lockNormalWorkProjects(tx, projectIds);
  for (const each of discovered)
    await revalidateDirectHumanDocumentRefsInTransaction(tx, each.refsInput, each.refs);
  retainHumanTextReferences(tx, discovered);
}

/** Root-only variant for roots that subsequently acquire a complete provider prefix. */
export async function prepareHumanTextReferenceParticipantsInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput | readonly HumanTextReferenceInput[],
): Promise<void> {
  const discovered = await discoverHumanTextReferences(tx, input);
  await prepareNormalWorkProjectParticipants(
    tx,
    discovered.flatMap(({ refs }) => [
      refs.projectId,
      ...refs.documents.map((document) => document.documentProjectId),
    ]),
  );
  for (const each of discovered)
    recheckNormalWorkProjectParticipants(tx, () =>
      revalidateDirectHumanDocumentRefsInTransaction(tx, each.refsInput, each.refs),
    );
  retainHumanTextReferences(tx, discovered);
}

/**
 * Text a browser user sent to a task: associates the wireframes it cites and
 * grants the task the documents it cites, as chat does. An unresolvable
 * document ref throws. Each call returns a fresh value, so a caller assigns
 * it per transaction attempt and a retried attempt publishes nothing twice.
 */
export async function attachHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput,
  options: {
    upgradeReadToEditDocumentIds?: ReadonlySet<string>;
    /** Leave notices to `reserveHumanTextAttachmentNoticesInTransaction`. */
    deferNotices?: boolean;
  } = {},
): Promise<HumanTextAttachments> {
  await associateWireframeReferencesInTransaction(tx, {
    kind: "author_controlled_wireframe_text",
    markdown: input.markdown,
    taskId: input.taskId,
    actor: { kind: "human", userId: input.userId },
  });
  const emitted = new EmittedSystemInputs();
  const notices = await attachDirectHumanDocumentRefsInTransaction(tx, {
    prepared: preparedReferences.get(tx)?.get(referenceKey(input)),
    emitted,
    kind: "direct_human_message",
    normalizedText: input.markdown,
    urlPolicy: getExternalDocumentUrlPolicy(),
    userId: input.userId,
    taskId: input.taskId,
    upgradeReadToEditDocumentIds: options.upgradeReadToEditDocumentIds,
    deferNotices: options.deferNotices,
  });
  return { emitted, notices, authoredText: input.markdown };
}

/** After commit: publishes the attachment events, then notifies the coordinators. */
export async function publishHumanTextAttachments(
  db: AppDb,
  value: HumanTextAttachments | readonly HumanTextAttachments[],
): Promise<void> {
  const values: readonly HumanTextAttachments[] = "emitted" in value ? [value] : value;
  for (const each of values) await each.emitted.publish(db);
  const notices = values.flatMap((each) => each.notices);
  if (notices.length === 0) return;
  runAfterCommit(db, "human text document attachment notices", async (root) => {
    await dispatchDocumentAttachmentNotices(root, notices);
  });
}
