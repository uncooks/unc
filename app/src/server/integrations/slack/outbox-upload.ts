import { externalFailureFromError } from "@/server/external-failure";
import { and, eq } from "drizzle-orm";
import { parseUncRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { artifacts, projects, tasks } from "@/server/db/schema";
import { resolveArtifactBlob } from "@/server/engine/artifact-file";
import type { DispatchOutcome, OutboxHandlerContext, OutboxRow } from "../routing/registry";
import { SlackApiError, type SlackClient } from "./client";
import {
  slackOutboxReceipt,
  slackUploadCheckpointBlocks,
  type SlackOutboxCoordinates,
} from "./outbox-reconcile";
import { renderSlackOutboxText } from "./outbox-render";

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export interface SlackUploadSource {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
}

/** A canonical project artifact ref is not authority to read another task's bytes. */
export async function resolveSlackUploadSource(
  db: AppDb,
  op: OutboxRow,
  signal: AbortSignal,
): Promise<SlackUploadSource | null> {
  if (!("op" in op.payload) || op.payload.op !== "upload" || !op.taskId || !op.projectId)
    return null;
  const ref = parseUncRef(op.payload.ref);
  if (ref?.kind !== "artifact") return null;
  const [row] = await db
    .select({ artifact: artifacts })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(artifacts.taskId, op.taskId),
        eq(artifacts.seq, ref.artifactSequence),
        eq(projects.id, op.projectId),
        eq(projects.accountId, op.accountId),
        eq(projects.slug, ref.projectSlug),
      ),
    )
    .limit(1);
  if (!row) return null;
  const blob = await resolveArtifactBlob(db, row.artifact);
  if (!blob || blob.size > MAX_UPLOAD_BYTES) return null;
  const stream = await blob.storage.read(blob.key, undefined, { signal });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      size += chunk.byteLength;
      if (size > MAX_UPLOAD_BYTES || size > blob.size) throw new Error("upload_source_unavailable");
      chunks.push(chunk);
    }
  } finally {
    stream.destroy();
  }
  if (size !== blob.size) return null;
  const originalName = row.artifact.refData.originalName;
  const mimeType = row.artifact.refData.mimeType;
  const filename =
    (op.payload.filename ?? (typeof originalName === "string" ? originalName : row.artifact.title))
      .replace(/[\u0000-\u001f\u007f/\\]/g, "_")
      .slice(0, 255) || "attachment";
  return {
    bytes: Buffer.concat(chunks),
    filename,
    contentType: typeof mimeType === "string" ? mimeType : "application/octet-stream",
  };
}

/** Uncertain allocation and every failure after allocation retain duplicate-averse checkpoints for their resend generation. */
export async function uploadSlackOutboxFile(input: {
  client: SlackClient;
  op: OutboxRow;
  coordinates: SlackOutboxCoordinates;
  ctx: OutboxHandlerContext;
  source: SlackUploadSource;
}): Promise<DispatchOutcome> {
  const { client, op, coordinates, ctx, source } = input;
  if (slackUploadCheckpointBlocks(op)) return { ambiguous: true };
  const resend = op.resendCount;
  await ctx.checkpoint({ stage: "allocating", resend });
  let allocated = false;
  try {
    const file = await client.filesGetUploadURLExternal(
      { filename: source.filename, length: source.bytes.byteLength, maxRetries: 0 },
      { signal: ctx.signal },
    );
    allocated = true;
    await ctx.checkpoint({ stage: "allocated", fileId: file.fileId, resend });
    await client.uploadExternalFile(
      { uploadUrl: file.uploadUrl, bytes: source.bytes, contentType: source.contentType },
      { signal: ctx.signal },
    );
    await ctx.checkpoint({ stage: "uploaded", fileId: file.fileId, resend });
    await client.filesCompleteUploadExternal(
      {
        files: [{ id: file.fileId, title: source.filename }],
        channel_id: coordinates.channel,
        ...(coordinates.thread_ts ? { thread_ts: coordinates.thread_ts } : {}),
        ...("op" in op.payload && op.payload.op === "upload" && op.payload.text
          ? { initial_comment: renderSlackOutboxText(op.payload.text) }
          : {}),
        maxRetries: 0,
      },
      { signal: ctx.signal },
    );
    return {
      sent: true,
      providerMessageId: file.fileId,
      receipt: {
        ...slackOutboxReceipt(coordinates, file.fileId),
        providerReceipt: { fileId: file.fileId },
      },
    };
  } catch (error) {
    const external = error instanceof Error ? externalFailureFromError(error) : undefined;
    if (
      !allocated &&
      error instanceof SlackApiError &&
      !["timeout", "network_error", "malformed_response", "internal_error", "fatal_error"].includes(
        error.code,
      )
    ) {
      if (error.status === 429) {
        await ctx.checkpoint(null);
        return { rate_limited: true, retryAfterMs: error.retryAfterMs ?? 1000, external };
      }
      if (error.status !== null && error.status < 500) {
        await ctx.checkpoint(null);
        return { rejected: true, code: error.code, external };
      }
    }
    return { ambiguous: true, external };
  }
}
