import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { McpToolError } from "@/server/engine/delivery";
import { resolveEffectiveDocumentAttachments } from "@/server/engine/document-effective-attachments";
import {
  loadGoalDocumentTip,
  resolveDocumentGoalContext,
  lockDocumentGoalContext,
  revalidateDocumentGoalContext,
} from "@/server/engine/goal-document-staging";
import {
  assertDocumentAuthority,
  loadExactDocumentSnapshotById,
} from "@/server/engine/document-snapshots";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  agents,
  documentRevisions,
  documents,
  projects,
  taskAttachments,
  tasks,
  type FrozenDocumentManifestEntry,
} from "@/server/db/schema";
import { formatDocumentRevisionRef, parseDocumentTaskRefSource } from "@/lib/unc-ref";
import { SessionSupersededError } from "@/server/runtime/session-authority";

export type TaskInputRepairDispositionReason =
  | "receipt_intent_mismatch"
  | "unauthorized_source"
  | "malformed_candidate"
  | "cancelled"
  | "stale_source"
  | "owner_replaced";

type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

const frozenDocumentManifestEntrySchema = z.object({
  projectId: z.string().min(1),
  documentId: z.string().min(1),
  revisionId: z.string().min(1).nullable(),
  proposalId: z.string().min(1).optional(),
  ref: z.string().min(1),
  relativePath: z.string().min(1),
});

export class FrozenDocumentManifestRefusalError extends Error {
  readonly reason: TaskInputRepairDispositionReason;

  constructor(reason: TaskInputRepairDispositionReason, message: string) {
    super(message);
    this.name = "FrozenDocumentManifestRefusalError";
    this.reason = reason;
  }
}

function frozenRevisionRelativePath(ref: string): string {
  const parsed = parseDocumentTaskRefSource(ref);
  if (parsed?.kind === "documentProposal")
    return `${parsed.projectSlug}/doc/${String(parsed.documentSequence)}-p${String(parsed.proposal)}.md`;
  if (parsed?.kind !== "documentRevision") {
    throw new Error("Cannot freeze document manifest: revision ref is invalid");
  }
  return `${parsed.projectSlug}/doc/${String(parsed.documentSequence)}-${String(parsed.revision)}.md`;
}

/**
 * Whether a stored manifest and a replayed one name the same revisions in the
 * same order. Field by field: jsonb stores object keys sorted by length, so a
 * read-back entry never serializes like the in-memory one it was written from.
 * `null` (no frozen snapshot) and `[]` (an empty one) differ.
 */
export function sameDocumentManifest(
  a: readonly FrozenDocumentManifestEntry[] | null,
  b: readonly FrozenDocumentManifestEntry[] | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.projectId === other.projectId &&
        entry.documentId === other.documentId &&
        entry.revisionId === other.revisionId &&
        entry.proposalId === other.proposalId &&
        entry.ref === other.ref &&
        entry.relativePath === other.relativePath
      );
    })
  );
}

/**
 * Freeze the task's currently consumed attachment revisions for one named
 * agent. Callers persist the returned array in the same transaction as the
 * assignment or notice. An empty array is an intentional frozen snapshot.
 */
export async function freezeDocumentManifestForAgent(
  tx: Tx,
  input: { taskId: string; agentId: number; agentWireName: string },
): Promise<readonly FrozenDocumentManifestEntry[]> {
  const [host] = await tx
    .select({
      kind: tasks.kind,
      goalTaskId: tasks.goalTaskId,
      relatedTaskId: tasks.relatedTaskId,
      attached: sql<boolean>`exists (${tx
        .select({ id: taskAttachments.id })
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, tasks.id),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        )})`,
    })
    .from(tasks)
    .innerJoin(
      agents,
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, tasks.id),
        eq(agents.wireName, input.agentWireName),
      ),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!host) throw new Error("Cannot freeze document manifest: task owner is missing");

  if (
    host.kind !== "goal" &&
    host.goalTaskId === null &&
    host.relatedTaskId === null &&
    !host.attached
  )
    return [];

  const grants = await resolveEffectiveDocumentAttachments(tx, { taskId: input.taskId });
  const goal = await resolveDocumentGoalContext(tx, input.taskId);
  const result: FrozenDocumentManifestEntry[] = [];
  for (const grant of grants) {
    const tip = goal ? await loadGoalDocumentTip(tx, goal, grant.documentId) : null;
    const source = tip
      ? { kind: "document_proposal" as const, id: tip.proposal.id }
      : {
          kind: "document_revision" as const,
          id: (grant.own ?? grant.goal)?.consumedRevisionId ?? "",
        };
    const snapshot = await loadExactDocumentSnapshotById(tx, source);
    if (!snapshot)
      throw new Error("Cannot freeze document manifest: attached source is unavailable");
    result.push({
      projectId: snapshot.documentProjectId,
      documentId: snapshot.documentId,
      revisionId: tip ? null : snapshot.sourceId,
      ...(tip ? { proposalId: snapshot.sourceId } : {}),
      ref: snapshot.ref,
      relativePath: frozenRevisionRelativePath(snapshot.ref),
    });
  }
  return result;
}

/** Freeze one exact attached revision for a document-aware notice. */
export async function freezeDocumentRevisionManifestForAgent(
  tx: Tx,
  input: {
    taskId: string;
    agentId: number;
    agentWireName: string;
    documentProjectId: string;
    documentId: string;
    revisionId: string;
    ref: string;
  },
): Promise<readonly [FrozenDocumentManifestEntry]> {
  const [host] = await tx
    .select({ projectSlug: projects.slug, taskNumber: tasks.number })
    .from(tasks)
    .innerJoin(
      agents,
      and(
        eq(agents.id, input.agentId),
        eq(agents.taskId, tasks.id),
        eq(agents.wireName, input.agentWireName),
      ),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, input.taskId))
    .limit(1);
  if (!host) throw new Error("Cannot freeze document notice: task owner is missing");

  const [source] = await tx
    .select({
      projectId: documents.projectId,
      documentId: documents.id,
      revisionId: documentRevisions.id,
      sourceProjectSlug: projects.slug,
      documentSequence: documents.seq,
      revisionVersion: documentRevisions.version,
    })
    .from(taskAttachments)
    .innerJoin(
      documents,
      and(
        eq(documents.projectId, taskAttachments.sourceProjectId),
        eq(documents.id, taskAttachments.documentId),
        eq(documents.state, "live"),
      ),
    )
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(
      documentRevisions,
      and(
        eq(documentRevisions.projectId, documents.projectId),
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.id, input.revisionId),
      ),
    )
    .where(
      and(
        eq(taskAttachments.taskId, input.taskId),
        eq(taskAttachments.sourceProjectId, input.documentProjectId),
        eq(taskAttachments.documentId, input.documentId),
        activeDocumentTaskAttachmentSql(taskAttachments),
      ),
    )
    .limit(1);
  if (!source) throw new Error("Cannot freeze document notice: attached revision is missing");

  const ref = formatDocumentRevisionRef(
    source.sourceProjectSlug,
    source.documentSequence,
    source.revisionVersion,
  );
  if (ref !== input.ref) throw new Error("Cannot freeze document notice: revision ref mismatch");
  return [
    {
      projectId: source.projectId,
      documentId: source.documentId,
      revisionId: source.revisionId,
      ref,
      relativePath: frozenRevisionRelativePath(ref),
    },
  ];
}

export function renderFrozenDocumentManifest(
  payload: string,
  manifest: readonly FrozenDocumentManifestEntry[],
): string {
  if (manifest.length === 0) return payload;
  const items = manifest.map((entry) => `- Read ${entry.ref} for the attached document.`);
  return `${payload}\n\n## Attached documents\n\n${items.join("\n")}`;
}

export async function freezeDocumentAwareInput(
  tx: Tx,
  input: { taskId: string; agentId: number; agentWireName: string; payload: string },
): Promise<{ payload: string; documentManifest: readonly FrozenDocumentManifestEntry[] }> {
  const documentManifest = await freezeDocumentManifestForAgent(tx, input);
  return {
    payload: renderFrozenDocumentManifest(input.payload, documentManifest),
    documentManifest,
  };
}

async function prepareFrozenRevision(
  db: AppDb,
  input: {
    entry: FrozenDocumentManifestEntry;
    taskId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
  },
) {
  return db.transaction(async (tx) => {
    const observedGoal = await lockDocumentGoalContext(tx, input.taskId);
    const [owner] = await tx
      .select({
        taskProjectId: tasks.projectId,
        hostAccountId: projects.accountId,
        hostProjectSlug: projects.slug,
        taskNumber: tasks.number,
        agentWireName: agents.wireName,
        runtimeId: agents.runtimeId,
        executionGeneration: agents.executionGeneration,
        spawnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .innerJoin(tasks, and(eq(tasks.id, agents.taskId), eq(tasks.id, input.taskId)))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(agents.id, input.agentId))
      .limit(1);
    if (!owner) {
      throw new FrozenDocumentManifestRefusalError(
        "unauthorized_source",
        "Frozen document target no longer owns this runtime session",
      );
    }
    if (
      owner.runtimeId !== input.runtimeId ||
      owner.executionGeneration !== input.executionGeneration ||
      owner.spawnIncarnationId !== input.spawnIncarnationId
    ) {
      throw new SessionSupersededError(input.runtimeId);
    }

    const source =
      input.entry.proposalId !== undefined
        ? { kind: "document_proposal" as const, id: input.entry.proposalId }
        : input.entry.revisionId !== null
          ? { kind: "document_revision" as const, id: input.entry.revisionId }
          : null;
    const snapshot = source ? await loadExactDocumentSnapshotById(tx, source) : null;
    if (!snapshot)
      throw new FrozenDocumentManifestRefusalError(
        "stale_source",
        `Frozen document source ${input.entry.ref} is unavailable`,
      );
    if (
      snapshot.documentProjectId !== input.entry.projectId ||
      snapshot.documentId !== input.entry.documentId ||
      snapshot.ref !== input.entry.ref ||
      frozenRevisionRelativePath(snapshot.ref) !== input.entry.relativePath
    ) {
      throw new FrozenDocumentManifestRefusalError(
        "malformed_candidate",
        "Frozen document source has invalid identity or path",
      );
    }
    try {
      await assertDocumentAuthority(
        tx,
        {
          taskId: input.taskId,
          taskProjectId: owner.taskProjectId,
          accountId: owner.hostAccountId,
          requireAttachment: true,
        },
        snapshot,
      );
      await revalidateDocumentGoalContext(tx, input.taskId, observedGoal);
    } catch (error) {
      if (!(error instanceof McpToolError)) throw error;
      throw new FrozenDocumentManifestRefusalError(
        "unauthorized_source",
        `Frozen document source ${input.entry.ref} is no longer authorized`,
      );
    }
  });
}

/** Validate frozen sources before delivering their exact read refs. No files or uploads are sent. */
export async function prepareFrozenDocumentManifestRefs(
  db: AppDb,
  input: {
    manifest: readonly FrozenDocumentManifestEntry[];
    taskId: string;
    agentId: number;
    runtimeId: string;
    executionGeneration: number;
    spawnIncarnationId: string;
    beforeEach?: () => Promise<void>;
  },
): Promise<string[]> {
  const parsed = z.array(frozenDocumentManifestEntrySchema).safeParse(input.manifest);
  if (!parsed.success)
    throw new FrozenDocumentManifestRefusalError(
      "malformed_candidate",
      "Frozen document manifest is malformed",
    );
  const seen = new Set<string>();
  for (const entry of parsed.data) {
    await input.beforeEach?.();
    if (seen.has(entry.ref))
      throw new FrozenDocumentManifestRefusalError(
        "malformed_candidate",
        `Frozen document manifest repeats ${entry.ref}`,
      );
    seen.add(entry.ref);
    await prepareFrozenRevision(db, { ...input, entry });
  }
  return parsed.data.map((entry) => entry.ref);
}
