import { flushFrozenResultInvalidationPostcommit } from "@/server/engine/results/invalidation";

import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  reserveBlob,
  copyBlob,
  lockPendingBlob,
  publishBlob,
  abandonBlob,
} from "@/server/storage/blobs";
import type { StoredObject } from "@/server/storage/file-storage";
import { getFileStorage } from "@/server/storage";
import { resolveUploadSource } from "@/server/storage/uploads";
import { storedObjectHeaders } from "@/server/storage/serve";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";

import {
  buildTaskCloneSpec,
  taskCloneInsertFields,
  type TaskCloneMarkdownToRewrite,
  type TaskCloneSpec,
} from "@/lib/task-state/clone-policy";
import type { CommandIngress } from "@/lib/task-state/commands";
import type { AppDb } from "@/server/db/client";
import { allocateProjectOwnedSerial, lockProjectInsertFence } from "@/server/engine/serials";
import { isUniqueViolation } from "@/server/db/errors";
import { projects, tasks, uploads } from "@/server/db/schema";
import { extractUploadIds, rewriteUploadMentions } from "@/server/engine/uploads";
import { codeDeliverableNotReady, projectRepoSelection } from "@/server/engine/repo";
import {
  createTaskWithLifecycle,
  DuplicateCreateClaim,
  recoverTaskCreateClaim,
  type CreateTaskWithLifecycleInput,
} from "@/server/task-state/create";
import {
  copyActiveTaskDocumentAttachmentsInTransaction,
  prepareTaskDocumentAttachmentCloneInTransaction,
  DocumentAttachmentScopeChangedError,
} from "@/server/engine/document-attachment-producers";

const MAX_NUMBER_ALLOCATION_ATTEMPTS = 3;

export class TaskCloneRejectedError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TaskCloneRejectedError";
  }
}

export interface InteractiveTaskCloneInput {
  sourceTaskId: string;
  actorUserId: string;
  auditAgentId: number | null;
  commandId: string;
  ingress: Extract<CommandIngress, "browser" | "mcp_agent">;
  /** Failure-injection seam; production callers leave this unset. */
  afterCommitBeforeFinalize?: () => void | Promise<void>;
}

interface PreparedUpload {
  sourceId: string;
  id: string;
  filename: string;
  blobId: string;
  result: StoredObject;
  sizeBytes: number;
  mimeType: string;
}

function deterministicUuid(...parts: readonly string[]): string {
  const hex = createHash("sha256").update(parts.join("\0")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function cloneKey(spec: TaskCloneSpec, commandId: string): string {
  return `${spec.identity.relatedTaskId}:${commandId}`;
}

async function prepareUploads(
  db: AppDb,
  source: typeof tasks.$inferSelect,
  spec: TaskCloneSpec,
  key: string,
): Promise<{ uploads: PreparedUpload[]; rewritten: TaskCloneMarkdownToRewrite }> {
  const referencedIds = [
    ...new Set(
      Object.values(spec.markdownNeedingUploadRewrite).flatMap((markdown) =>
        extractUploadIds(markdown),
      ),
    ),
  ];
  const rows =
    referencedIds.length === 0
      ? []
      : await db
          .select()
          .from(uploads)
          .where(
            and(
              eq(uploads.projectId, source.projectId),
              eq(uploads.taskId, source.id),
              inArray(uploads.id, referencedIds),
            ),
          );
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  const missing = referencedIds.filter((id) => !byId.has(id.toLowerCase()));
  if (missing.length > 0) {
    throw new TaskCloneRejectedError(
      "missing_source_upload",
      `Cannot clone task because referenced upload rows are missing: ${missing.join(", ")}`,
    );
  }

  const prepared: PreparedUpload[] = [];
  const storage = getFileStorage();
  try {
    for (const row of rows) {
      const source = await resolveUploadSource(db, row);
      const blob = await reserveBlob(db, {
        backend: storage.backend,
        kind: "upload",
        key: `uploads/${randomUUID()}`,
      });
      try {
        const result = await copyBlob(
          {
            ...source,
            headers: storedObjectHeaders("upload", row),
          },
          storage.backend,
          blob.objectKey,
        );
        prepared.push({
          sourceId: row.id,
          id: deterministicUuid("task-clone-upload", key, row.id.toLowerCase()),
          filename: row.filename,
          blobId: blob.id,
          result,
          sizeBytes: result.size,
          mimeType: row.mimeType,
        });
      } catch (error) {
        await abandonBlob(db, blob.id).catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    await abandonPreparedUploads(db, prepared);
    throw error;
  }
  const idMap = new Map(prepared.map((row) => [row.sourceId.toLowerCase(), row.id]));
  const rewritten: Partial<Record<keyof TaskCloneMarkdownToRewrite, string>> = {};
  for (const [field, markdown] of Object.entries(spec.markdownNeedingUploadRewrite)) {
    rewritten[field as keyof TaskCloneMarkdownToRewrite] = rewriteUploadMentions(markdown, idMap);
  }
  return { uploads: prepared, rewritten };
}

async function findCloneWinner(
  db: AppDb,
  sourceTaskId: string,
  commandId: string,
): Promise<string | null> {
  const [winner] = await db
    .select({ taskId: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.creationCommandScope, "task"),
        eq(tasks.creationCommandScopeId, sourceTaskId),
        eq(tasks.creationCommandId, commandId),
      ),
    )
    .limit(1);
  return winner?.taskId ?? null;
}

async function abandonPreparedUploads(
  db: AppDb,
  prepared: readonly PreparedUpload[],
): Promise<void> {
  await Promise.all(
    prepared.map((upload) => abandonBlob(db, upload.blobId).catch(() => undefined)),
  );
}

async function executeClone(
  db: AppDb,
  source: typeof tasks.$inferSelect,
  spec: TaskCloneSpec,
  requestedCommandId: string,
  ingress: Extract<CommandIngress, "browser" | "mcp_agent" | "effect_callback">,
  _auditAgentId?: number | null,
  afterCommitBeforeFinalize?: () => void | Promise<void>,
): Promise<typeof tasks.$inferSelect> {
  const commandId = requestedCommandId;
  const key = cloneKey(spec, commandId);
  const committedWinner = await findCloneWinner(db, source.id, commandId);
  if (committedWinner !== null) {
    const [row] = await db.select().from(tasks).where(eq(tasks.id, committedWinner)).limit(1);
    if (row === undefined) throw new Error("task clone receipt points at a missing task");
    return row;
  }
  // A Code clone needs a repository something can clone, like every other
  // creation surface. A committed winner above replays regardless.
  if (source.deliveryCode === "required") {
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, source.projectId))
      .limit(1);
    const notReady = project ? await codeDeliverableNotReady(db, project, "code") : null;
    if (notReady) throw notReady;
  }
  const prepared = await prepareUploads(db, source, spec, key);
  try {
    const taskId = randomUUID();
    const fields = taskCloneInsertFields(spec, prepared.rewritten);

    let winnerTaskId: string | null = null;
    let createRequest: CreateTaskWithLifecycleInput | undefined;
    const resultInvalidationPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
      [];
    for (
      let attempt = 0;
      winnerTaskId === null && attempt < MAX_NUMBER_ALLOCATION_ATTEMPTS;
      attempt += 1
    ) {
      try {
        const attemptPostcommit: import("@/server/engine/results/invalidation").FrozenResultInvalidationPostcommitCollector =
          [];
        await db.transaction(async (tx) => {
          await prepareTaskDocumentAttachmentCloneInTransaction(tx, {
            sourceTaskId: source.id,
            requestingUserId: spec.identity.createdBy,
          });
          await lockProjectInsertFence(tx, source.projectId);
          const number = await allocateProjectOwnedSerial(tx, source.projectId, "task");
          createRequest = {
            task: withTaskExecutionPolicy({
              ...fields,
              id: taskId,
              projectId: source.projectId,
              number,
              slug: source.slug,
              title: fields.title ?? "",
              content: fields.content ?? "",
              relatedTaskId: spec.identity.relatedTaskId,
              createdBy: spec.identity.createdBy,
            }),
            commandId,
            ingress,
            receipt: { scope: "task" as const, scopeId: source.id },
            resultInvalidationPostcommit: attemptPostcommit,
          };
          await createTaskWithLifecycle(tx, createRequest);
          await copyActiveTaskDocumentAttachmentsInTransaction(tx, {
            sourceTaskId: source.id,
            targetTaskId: taskId,
            requestingUserId: spec.identity.createdBy,
            source: spec.purpose,
          });
          if (prepared.uploads.length > 0) {
            for (const upload of prepared.uploads) await lockPendingBlob(tx, upload.blobId);
            await tx.insert(uploads).values(
              prepared.uploads.map((upload) => ({
                id: upload.id,
                projectId: source.projectId,
                taskId,
                draftId: null,
                uploadedBy: spec.uploadOwnership.uploadedBy,
                filename: upload.filename,
                blobId: upload.blobId,
                sizeBytes: upload.sizeBytes,
                mimeType: upload.mimeType,
              })),
            );
            for (const upload of prepared.uploads)
              await publishBlob(tx, upload.blobId, upload.result);
          }
        });
        resultInvalidationPostcommit.push(...attemptPostcommit);
        winnerTaskId = taskId;
      } catch (error) {
        if (
          error instanceof DocumentAttachmentScopeChangedError &&
          attempt + 1 < MAX_NUMBER_ALLOCATION_ATTEMPTS
        )
          continue;
        const duplicateClaim =
          error instanceof DuplicateCreateClaim ||
          (error instanceof Error && error.name === "DuplicateCreateClaim");
        if (!duplicateClaim && !(error instanceof Error && isUniqueViolation(error))) {
          throw error;
        }
        if (duplicateClaim) {
          if (!createRequest) throw error;
          winnerTaskId = await recoverTaskCreateClaim(db, createRequest);
        } else {
          winnerTaskId = await findCloneWinner(db, source.id, commandId);
        }
        if (winnerTaskId === null && attempt + 1 >= MAX_NUMBER_ALLOCATION_ATTEMPTS) {
          throw error;
        }
      }
    }
    if (winnerTaskId === null) throw new Error("task clone did not produce or recover a winner");

    await flushFrozenResultInvalidationPostcommit(db, resultInvalidationPostcommit);
    await afterCommitBeforeFinalize?.();
    const [row] = await db.select().from(tasks).where(eq(tasks.id, winnerTaskId)).limit(1);
    if (row === undefined) throw new Error("task clone winner disappeared after commit");
    return row;
  } finally {
    await abandonPreparedUploads(db, prepared.uploads);
  }
}

async function loadTaskCloneSource(
  db: AppDb,
  sourceTaskId: string,
): Promise<typeof tasks.$inferSelect | undefined> {
  const [loaded] = await db.select().from(tasks).where(eq(tasks.id, sourceTaskId)).limit(1);
  return loaded;
}

export async function executeInteractiveTaskClone(
  db: AppDb,
  input: InteractiveTaskCloneInput,
): Promise<typeof tasks.$inferSelect> {
  const source = await loadTaskCloneSource(db, input.sourceTaskId);
  if (source === undefined) throw new TaskCloneRejectedError("source_not_found", "Task not found");
  const spec = buildTaskCloneSpec({
    purpose: "interactive_duplicate",
    source,
    actor: { userId: input.actorUserId },
  });
  if (!spec.ok) throw new TaskCloneRejectedError(spec.code, spec.reason);
  return executeClone(
    db,
    source,
    spec,
    input.commandId,
    input.ingress,
    input.auditAgentId,
    input.afterCommitBeforeFinalize,
  );
}
