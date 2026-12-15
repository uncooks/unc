import {
  lockNormalWorkAccounts,
  lockNormalWorkProjects,
  prepareNormalWorkProjectParticipants,
  withNormalWorkProviderPrefix,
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
  applyDirectHumanTaskRefsInTransaction,
  discoverDirectHumanTaskRefsInTransaction,
  validateDirectHumanTaskRefsInTransaction,
  type PreparedDirectHumanTaskRefs,
} from "@/server/engine/document-ref-ingress";
import {
  lockTaskRefAttachmentAuthorityInTransaction,
  lockTaskRefAttachmentOwnersInTransaction,
  lockTaskRefAttachmentResourcesInTransaction,
} from "@/server/engine/task-ref-attachments";
import { getTransactionParent } from "@/server/db/transaction-scope";
import { projects, tasks } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { validateWireframeReferencesInTransaction } from "@/server/engine/wireframe-ref-ingress";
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

export interface HumanTextReferenceInput {
  userId: string;
  taskId: string;
  markdown: string;
  externalBestEffort?: true;
}
interface PreparedHumanTextReference {
  input: HumanTextReferenceInput;
  prepared: PreparedDirectHumanTaskRefs;
}
export type PreparedHumanTextReferences = readonly PreparedHumanTextReference[];

const preparedReferences = new WeakMap<Tx, Map<string, PreparedDirectHumanTaskRefs>>();
const referenceKey = (input: HumanTextReferenceInput) =>
  JSON.stringify([input.userId, input.taskId, input.markdown, input.externalBestEffort]);

/** Discover only verified human text at the writer root, before any task owner. */
export async function discoverHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput | readonly HumanTextReferenceInput[],
): Promise<PreparedHumanTextReferences> {
  const inputs = "taskId" in input ? [input] : input;
  const discovered: PreparedHumanTextReference[] = [];
  for (const each of inputs) {
    if (!each.markdown.trim()) continue;
    const [host] = await tx
      .select({ projectId: projects.id, accountId: projects.accountId, projectSlug: projects.slug })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(tasks.id, each.taskId))
      .limit(1);
    if (!host) throw new McpToolError("attachment task not found");
    discovered.push({
      input: each,
      prepared: await discoverDirectHumanTaskRefsInTransaction(tx, {
        kind: "direct_human_message",
        host,
        taskId: each.taskId,
        userId: each.userId,
        normalizedText: each.markdown,
        urlPolicy: getExternalDocumentUrlPolicy(),
        unresolvable: each.externalBestEffort ? "ignore" : "throw",
        bestEffortLocalWireframes: each.externalBestEffort,
      }),
    });
  }
  return discovered;
}

function humanTextReferenceProjectIds(discovered: PreparedHumanTextReferences): string[] {
  return discovered.flatMap(({ prepared }) => [...prepared.projectIds]);
}

export async function lockHumanTextReferenceAuthorityInTransaction(
  tx: Tx,
  discovered: PreparedHumanTextReferences,
): Promise<void> {
  for (const { prepared } of discovered)
    if (prepared.refs) await lockTaskRefAttachmentAuthorityInTransaction(tx, prepared.refs);
}

export async function lockHumanTextReferenceOwnersInTransaction(
  tx: Tx,
  discovered: PreparedHumanTextReferences,
  extraTaskIds: readonly string[] = [],
): Promise<void> {
  await lockTaskRefAttachmentOwnersInTransaction(
    tx,
    discovered.flatMap(({ prepared }) => (prepared.refs ? [prepared.refs] : [])),
    [...extraTaskIds, ...discovered.flatMap(({ prepared }) => [...prepared.taskIds])],
  );
  const held = preparedReferences.get(tx) ?? new Map<string, PreparedDirectHumanTaskRefs>();
  for (const { input, prepared } of discovered) held.set(referenceKey(input), prepared);
  preparedReferences.set(tx, held);
}

/** For writers with a provider prefix, add all ref projects before it starts. */
export async function registerHumanTextReferenceParticipantsInTransaction(
  tx: Tx,
  discovered: PreparedHumanTextReferences,
  extraProjectIds: readonly string[] = [],
): Promise<void> {
  const projectIds = [...extraProjectIds, ...humanTextReferenceProjectIds(discovered)];
  if (projectIds.length) await prepareNormalWorkProjectParticipants(tx, projectIds);
}

async function prelockHumanTextReferenceProjectsInTransaction(
  tx: Tx,
  discovered: PreparedHumanTextReferences,
  extraProjectIds: readonly string[] = [],
): Promise<void> {
  const projectIds = [...extraProjectIds, ...humanTextReferenceProjectIds(discovered)];
  await lockNormalWorkAccounts(tx, { projectIds });
  await lockHumanTextReferenceAuthorityInTransaction(tx, discovered);
  await lockNormalWorkProjects(tx, projectIds);
}

export async function prepareHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput | readonly HumanTextReferenceInput[],
  options: {
    extraTaskIds?: readonly string[];
    extraProjectIds?: readonly string[];
    acquireProviderAuthority?: () => Promise<void>;
    /** Enter the domain parent prefix after authority and before the retention owner batch. */
    beforeTaskOwners?: (taskIds: readonly string[]) => Promise<void>;
  } = {},
): Promise<void> {
  const discovered = await discoverHumanTextReferencesInTransaction(tx, input);
  if (options.acquireProviderAuthority) {
    await registerHumanTextReferenceParticipantsInTransaction(
      tx,
      discovered,
      options.extraProjectIds,
    );
    await withNormalWorkProviderPrefix(tx, async () => {
      await options.acquireProviderAuthority?.();
      await lockHumanTextReferenceAuthorityInTransaction(tx, discovered);
    });
  } else {
    await prelockHumanTextReferenceProjectsInTransaction(tx, discovered, options.extraProjectIds);
  }
  if (options.beforeTaskOwners)
    await options.beforeTaskOwners([
      ...(options.extraTaskIds ?? []),
      ...discovered.flatMap(({ prepared }) => [...prepared.taskIds]),
    ]);
  await lockHumanTextReferenceOwnersInTransaction(tx, discovered, options.extraTaskIds);
}

function requireHumanTextReferencePreparation(tx: Tx, input: HumanTextReferenceInput) {
  const key = referenceKey(input);
  for (let ancestor: Tx | undefined = tx; ancestor; ancestor = getTransactionParent(ancestor)) {
    const prepared = preparedReferences.get(ancestor)?.get(key);
    if (prepared) return prepared;
  }
  throw new Error("Authored text requires attachment preparation before task owners");
}

/** Lock shared source identities once before applying text to several recipients. */
export async function lockPreparedHumanTextReferenceResourcesInTransaction(
  tx: Tx,
  inputs: readonly HumanTextReferenceInput[],
  relatedResources?: Parameters<typeof lockTaskRefAttachmentResourcesInTransaction>[2],
): Promise<void> {
  const proofs = inputs.flatMap((input) => {
    if (!input.markdown.trim()) return [];
    const { refs } = requireHumanTextReferencePreparation(tx, input);
    return refs ? [refs] : [];
  });
  if (proofs.length)
    await lockTaskRefAttachmentResourcesInTransaction(tx, proofs, relatedResources);
}

export async function prevalidateHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput,
): Promise<void> {
  if (!input.markdown.trim()) return;
  await prepareHumanTextReferencesInTransaction(tx, input);
  await validatePreparedHumanTextReferencesInTransaction(tx, input);
}

async function validatePreparedHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput,
): Promise<void> {
  if (!input.markdown.trim()) return;
  const prepared = requireHumanTextReferencePreparation(tx, input);
  const admission = await validateDirectHumanTaskRefsInTransaction(tx, prepared, input.taskId);
  await validateWireframeReferencesInTransaction(tx, {
    kind: "author_controlled_wireframe_text",
    markdown: input.markdown,
    taskId: input.taskId,
    actor: { kind: "human", userId: input.userId },
    preparedWireframeCitations: admission?.preparedWireframeCitations,
    preparedWireframeCitationsOnly: input.externalBestEffort,
  });
}

/** Apply only the text prepared at this transaction's root. Publish after commit. */
export async function attachHumanTextReferencesInTransaction(
  tx: Tx,
  input: HumanTextReferenceInput,
  options: {
    upgradeReadToEditDocumentIds?: ReadonlySet<string>;
    /** Leave notices to `reserveHumanTextAttachmentNoticesInTransaction`. */
    deferNotices?: boolean;
  } = {},
): Promise<HumanTextAttachments> {
  if (!input.markdown.trim()) return emptyHumanTextAttachments();
  const prepared = requireHumanTextReferencePreparation(tx, input);
  const emitted = new EmittedSystemInputs();
  const notices = await applyDirectHumanTaskRefsInTransaction(tx, {
    taskId: input.taskId,
    prepared,
    emitted,
    ...options,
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
