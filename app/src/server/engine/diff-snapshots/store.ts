import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { serverEnv } from "@/env/server";
import type { SnapshotArchive } from "@/lib/diff-snapshot";
import type { AppDb } from "@/server/db/client";
import { agents, tasks, runtimes, diffSnapshots, fileBlobs } from "@/server/db/schema";
import { verifyApiKey } from "@/server/runtime/api-key-hash";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { getFileStorage } from "@/server/storage";
import { reserveBlob, abandonBlob, lockPendingBlob, publishBlob } from "@/server/storage/blobs";
import { indexArchive } from "./archive";

export class SnapshotUploadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
interface UploadIdentity {
  runtimeId: string;
  agentId: number;
  generation: number;
  incarnation: string;
  seq: number;
  apiKey: string;
}
function numberHeader(request: Request, key: string): number {
  const raw = request.headers.get(key);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)))
    throw new SnapshotUploadError(400, "Invalid numeric header");
  return Number(raw);
}
function identity(request: Request): UploadIdentity {
  const runtimeId = request.headers.get("x-unc-runtime-id");
  const incarnation = request.headers.get("x-unc-spawn-incarnation-id");
  const bearer = request.headers.get("authorization");
  if (!runtimeId || !incarnation || runtimeId.length > 128 || incarnation.length > 128)
    throw new SnapshotUploadError(400, "Invalid upload identity");
  if (!bearer?.startsWith("Bearer ") || bearer.length > 4096)
    throw new SnapshotUploadError(401, "Unauthorized");
  const agentId = numberHeader(request, "x-unc-agent-id");
  const generation = numberHeader(request, "x-unc-execution-generation");
  if (
    agentId < 1 ||
    agentId > 2147483647 ||
    generation > 2147483647 ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(incarnation)
  )
    throw new SnapshotUploadError(400, "Invalid execution fence");
  return {
    runtimeId,
    incarnation,
    apiKey: bearer.slice(7),
    agentId,
    generation,
    seq: numberHeader(request, "x-unc-snapshot-seq"),
  };
}
function ownerWhere(owner: UploadIdentity) {
  return and(
    eq(agents.id, owner.agentId),
    eq(agents.runtimeId, owner.runtimeId),
    eq(agents.executionGeneration, owner.generation),
    or(
      eq(agents.turnIncarnationId, owner.incarnation),
      and(
        isNull(agents.turnIncarnationId),
        eq(agents.runtimeSpawnTerminalIncarnationId, owner.incarnation),
      ),
    ),
  );
}
export async function uploadSnapshot(db: AppDb, request: Request): Promise<number> {
  const owner = identity(request);
  const [runtime] = await db
    .select({ apiKeyHash: runtimes.apiKeyHash })
    .from(runtimes)
    .where(eq(runtimes.id, owner.runtimeId))
    .limit(1);
  if (!runtime || !(await verifyApiKey(runtime.apiKeyHash, owner.apiKey)))
    throw new SnapshotUploadError(401, "Unauthorized");
  const [agent] = await db
    .select({ taskId: agents.taskId })
    .from(agents)
    .where(ownerWhere(owner))
    .limit(1);
  if (!agent) throw new SnapshotUploadError(409, "Stale execution");
  if (request.headers.get("content-type")?.split(";")[0] !== "application/zip")
    throw new SnapshotUploadError(400, "Expected ZIP");
  const size = numberHeader(request, "content-length");
  const cap = serverEnv().UNC_MAX_AGENT_FILE_BYTES;
  if (size > cap) throw new SnapshotUploadError(413, "Snapshot exceeds cap");
  if (!request.body || size < 22) throw new SnapshotUploadError(400, "Empty snapshot");
  const storage = getFileStorage();
  const blob = await reserveBlob(db, {
    backend: storage.backend,
    kind: "diff-snapshot",
    key: `diff-snapshots/${randomUUID()}`,
  });
  try {
    const stored = await storage.put(
      blob.objectKey,
      Readable.fromWeb(request.body as Parameters<typeof Readable.fromWeb>[0]),
      {
        contentLength: size,
        signal: request.signal,
        headers: {
          contentType: "application/zip",
          contentDisposition: 'attachment; filename="snapshot.zip"',
          cacheControl: "private, no-store",
        },
      },
    );
    const archive = await indexArchive(storage, blob.objectKey, stored.size, cap);
    return await withDbRetry(
      () =>
        db.transaction(async (tx) => {
          if ((await lockRuntimeAuthorityGates(tx, [owner.runtimeId])).length !== 1)
            throw new SnapshotUploadError(409, "Runtime unavailable");
          const [freshRuntime] = await tx
            .select({ apiKeyHash: runtimes.apiKeyHash })
            .from(runtimes)
            .where(eq(runtimes.id, owner.runtimeId))
            .limit(1);
          if (!freshRuntime || freshRuntime.apiKeyHash !== runtime.apiKeyHash)
            throw new SnapshotUploadError(401, "Runtime credential changed");
          const [task] = await tx
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, agent.taskId))
            .for("no key update")
            .limit(1);
          const [freshAgent] = await tx
            .select({ taskId: agents.taskId })
            .from(agents)
            .where(ownerWhere(owner))
            .for("update")
            .limit(1);
          if (!task || freshAgent?.taskId !== agent.taskId)
            throw new SnapshotUploadError(409, "Stale execution");
          const manifest = archive.manifest;
          const key = and(
            eq(diffSnapshots.taskId, agent.taskId),
            eq(diffSnapshots.scope, manifest.scope),
            isNull(diffSnapshots.supersededAt),
            manifest.scope === "commit"
              ? eq(diffSnapshots.commitSha, manifest.commitSha ?? "")
              : eq(diffSnapshots.agentId, owner.agentId),
          );
          const [current] = await tx.select().from(diffSnapshots).where(key).limit(1);
          if (current) {
            if (
              manifest.scope === "commit" ||
              (current.spawnIncarnationId === owner.incarnation && current.seq >= owner.seq)
            )
              return 200;
            if (current.contentHash === manifest.contentHash) {
              await tx
                .update(diffSnapshots)
                .set({ spawnIncarnationId: owner.incarnation, seq: owner.seq })
                .where(eq(diffSnapshots.id, current.id));
              return 200;
            }
            await tx
              .update(diffSnapshots)
              .set({ supersededAt: sql`clock_timestamp()` })
              .where(eq(diffSnapshots.id, current.id));
          }
          await lockPendingBlob(tx, blob.id);
          await tx.insert(diffSnapshots).values({
            id: ulid(),
            projectId: task.projectId,
            taskId: agent.taskId,
            agentId: owner.agentId,
            scope: manifest.scope,
            commitSha: manifest.commitSha,
            base: manifest.base,
            head: manifest.head,
            baseRef: manifest.baseRef,
            uncommittedIncluded: manifest.uncommittedIncluded,
            spawnIncarnationId: owner.incarnation,
            seq: owner.seq,
            blobId: blob.id,
            contentHash: manifest.contentHash,
            manifest: archive,
            capturedAt: new Date(manifest.capturedAt),
          });
          await publishBlob(tx, blob.id, stored);
          return 201;
        }),
      { extraRetryableCodes: new Set(["55P03"]), ...LOCK_TIMEOUT_CONTENTION_RETRY },
    );
  } finally {
    await abandonBlob(db, blob.id);
  }
}

/** Superseded immutable versions remain readable for ten minutes. */
export function admittedSnapshot() {
  return or(
    isNull(diffSnapshots.supersededAt),
    sql`${diffSnapshots.supersededAt} >= clock_timestamp() - interval '10 minutes'`,
  );
}
export async function snapshotObject(db: AppDb, id: string) {
  const [row] = await db
    .select({ snapshot: diffSnapshots, blob: fileBlobs })
    .from(diffSnapshots)
    .innerJoin(fileBlobs, and(eq(fileBlobs.id, diffSnapshots.blobId), eq(fileBlobs.state, "live")))
    .where(and(eq(diffSnapshots.id, id), admittedSnapshot()))
    .limit(1);
  return row;
}
export function findMember(archive: SnapshotArchive, path: string, side: "old" | "new" | "diff") {
  const file = archive.manifest.files.find((f) => f.path === path);
  const name = file?.[side];
  return name ? archive.members[name] : undefined;
}
