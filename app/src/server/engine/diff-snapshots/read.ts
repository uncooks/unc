import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { DiffFile, DiffScope, ScopeDiff, SnapshotManifest } from "@/lib/diff-snapshot";
import type { AppDb } from "@/server/db/client";
import { agents, artifacts, tasks, diffSnapshots } from "@/server/db/schema";
import { parseCommitRefData } from "@/lib/commit-artifact";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { getProjectForUser } from "@/server/trpc/access";
import { getFileStorage } from "@/server/storage";
import { memberBytes } from "./archive";
import { snapshotObject } from "./store";

export interface ReadScopeInput {
  projectId: string;
  taskId: string;
  scope: DiffScope;
  sha?: string;
  agentId?: number;
}
export interface ReadVersionInput {
  projectId: string;
  taskId: string;
  snapshotId: string;
  path: string;
}
const BODY_LIMIT = 4 * 1024 * 1024;
const FILE_READ_CONCURRENCY = 24;
export async function proveTask(
  db: AppDb,
  userId: string,
  input: { projectId: string; taskId: string; agentId?: number },
) {
  await getProjectForUser(db, userId, input.projectId);
  const [task] = await db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.id, input.taskId),
        eq(tasks.projectId, input.projectId),
        taskVisibleToUserSql(userId),
      ),
    )
    .limit(1);
  if (!task) throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
  if (input.agentId !== undefined) {
    const [agent] = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.id, input.agentId), eq(agents.taskId, input.taskId)))
      .limit(1);
    if (!agent) throw new TRPCError({ code: "NOT_FOUND", message: "Agent not found" });
  }
}
export async function readVersion(db: AppDb, userId: string, input: ReadVersionInput) {
  await proveTask(db, userId, input);
  const row = await snapshotObject(db, input.snapshotId);
  if (!row || row.snapshot.taskId !== input.taskId || row.snapshot.projectId !== input.projectId)
    throw new TRPCError({ code: "NOT_FOUND", message: "Snapshot not found" });
  return row;
}
export function sniffImage(bytes: Buffer): string | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  if (
    bytes.subarray(4, 8).toString("ascii") === "ftyp" &&
    /avif|avis/.test(bytes.subarray(8, 32).toString("ascii"))
  )
    return "image/avif";
  if (bytes.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(bytes.toString("utf8"))) return "image/svg+xml";
  return null;
}
function fileMetadata(file: SnapshotManifest["files"][number]): DiffFile {
  return {
    path: file.path,
    oldPath: file.oldPath,
    kind: file.kind,
    binary: file.binary,
    additions: file.additions,
    deletions: file.deletions,
    size: file.size,
    mimeType: null,
    diff: null,
    bodyDeferred: false,
    truncated: false,
    diffOmitted: file.omitted.includes("diff"),
    oldOmitted: file.omitted.includes("old"),
    newOmitted: file.omitted.includes("new"),
  };
}
type SnapshotObject = NonNullable<Awaited<ReturnType<typeof snapshotObject>>>;
function patchMember(row: SnapshotObject, file: SnapshotManifest["files"][number]) {
  return file.diff ? row.snapshot.manifest.members[file.diff] : undefined;
}
function deferPatch(size: number, budget: number): boolean {
  return budget <= 0 || (size > budget && budget < BODY_LIMIT);
}
export async function readFile(
  row: SnapshotObject,
  file: SnapshotManifest["files"][number],
  budget = BODY_LIMIT,
): Promise<DiffFile> {
  const out = fileMetadata(file);
  const archive = row.snapshot.manifest;
  const storage = getFileStorage(row.blob.backend);
  const imageName = file.new ?? file.old;
  const imageMember = imageName ? archive.members[imageName] : undefined;
  if (file.binary && imageMember)
    out.mimeType = sniffImage(await memberBytes(storage, row.blob.objectKey, imageMember, 65536));
  const diff = patchMember(row, file);
  if (!diff) return out;
  if (deferPatch(diff.size, budget)) {
    out.bodyDeferred = true;
    return out;
  }
  const bytes = await memberBytes(storage, row.blob.objectKey, diff, Math.min(budget, BODY_LIMIT));
  out.truncated = diff.size > bytes.length;
  const text = bytes.toString("utf8");
  out.diff = out.truncated ? text.slice(0, Math.max(0, text.lastIndexOf("\n") + 1)) : text;
  return out;
}
/** Every file of a snapshot, with patch admission governed by {@link BODY_LIMIT}. */
export async function readSnapshotFiles(row: SnapshotObject): Promise<DiffFile[]> {
  let budget = BODY_LIMIT;
  let minimumBudget = budget;
  let batch: Promise<DiffFile>[] = [];
  const files: DiffFile[] = [];

  async function flush() {
    for (const out of await Promise.all(batch)) {
      budget -= Buffer.byteLength(out.diff ?? "");
      files.push(out);
    }
    batch = [];
    minimumBudget = budget;
  }

  for (const file of row.snapshot.manifest.manifest.files) {
    const size = patchMember(row, file)?.size;
    // The true remainder is between minimumBudget and budget. Resolve pending
    // debits if admission differs at the bounds; never read a deferred patch.
    if (
      batch.length === FILE_READ_CONCURRENCY ||
      (size !== undefined && deferPatch(size, minimumBudget) !== deferPatch(size, budget))
    )
      await flush();
    batch.push(readFile(row, file, minimumBudget));
    if (size !== undefined && !deferPatch(size, minimumBudget)) {
      // Invalid UTF-8 can expand to a three-byte replacement per input byte.
      // Line trimming can only shrink this upper bound.
      minimumBudget -= 3 * Math.min(size, minimumBudget);
    }
  }
  await flush();
  return files;
}
export async function readScope(
  db: AppDb,
  userId: string,
  input: ReadScopeInput,
): Promise<ScopeDiff> {
  await proveTask(db, userId, input);
  if (input.scope === "commit" && !input.sha)
    throw new TRPCError({ code: "BAD_REQUEST", message: "Commit SHA required" });
  const coordinator = await getCoordinatorAgentForTask(db, input.taskId);
  const readAgent = input.agentId ?? coordinator?.id;
  const current = await db
    .select({
      id: diffSnapshots.id,
      scope: diffSnapshots.scope,
      agentId: diffSnapshots.agentId,
      commitSha: diffSnapshots.commitSha,
    })
    .from(diffSnapshots)
    .where(and(eq(diffSnapshots.taskId, input.taskId), isNull(diffSnapshots.supersededAt)));
  const commitSnapshot = input.sha
    ? await resolveCommitSnapshot(db, input.taskId, input.sha, current)
    : undefined;
  const scopes: DiffScope[] = [];
  if (commitSnapshot) scopes.push("commit");
  if (current.some((r) => r.scope === "uncommitted" && r.agentId === readAgent))
    scopes.push("uncommitted");
  if (current.some((r) => r.scope === "task" && r.agentId === coordinator?.id)) scopes.push("task");
  const selected =
    input.scope === "commit"
      ? commitSnapshot
      : current.find(
          (r) =>
            r.scope === input.scope &&
            r.agentId === (input.scope === "task" ? coordinator?.id : readAgent),
        );
  const capturedSha =
    input.scope === "commit" && selected?.commitSha && selected.commitSha !== input.sha
      ? selected.commitSha
      : null;
  const empty: ScopeDiff = {
    snapshotId: null,
    contentHash: null,
    snapshotAt: null,
    base: null,
    head: null,
    baseLabel: null,
    headLabel: null,
    uncommittedIncluded: false,
    capturedSha: null,
    scopes,
    files: [],
  };
  if (!selected) return empty;
  const row = await snapshotObject(db, selected.id);
  if (!row) return empty;
  const files = await readSnapshotFiles(row);
  return {
    snapshotId: selected.id,
    contentHash: row.snapshot.contentHash,
    snapshotAt: row.snapshot.capturedAt.toISOString(),
    base: row.snapshot.base,
    head: row.snapshot.head,
    baseLabel: input.scope === "task" ? row.snapshot.baseRef : null,
    headLabel: input.scope === "task" ? (coordinator?.branchName ?? null) : null,
    uncommittedIncluded: row.snapshot.uncommittedIncluded,
    capturedSha,
    scopes,
    files,
  };
}
interface CurrentSnapshot {
  id: string;
  scope: string;
  agentId: number | null;
  commitSha: string | null;
}
/**
 * The current commit snapshot for `sha`, or for the newest earlier sha of a
 * commit row that now names `sha`. A rebase replays a commit under a new sha,
 * and the reconcile re-points its row there while keeping the old one in
 * `priorShas`. Both shas share the row's align key, so they carry the same
 * patch, and the snapshot taken before the rebase shows this commit until
 * the replay's own snapshot is published.
 */
async function resolveCommitSnapshot(
  db: AppDb,
  taskId: string,
  sha: string,
  current: readonly CurrentSnapshot[],
): Promise<CurrentSnapshot | undefined> {
  const commitRows = new Map(
    current.flatMap((r) =>
      r.scope === "commit" && r.commitSha ? [[r.commitSha.toLowerCase(), r] as const] : [],
    ),
  );
  const direct = commitRows.get(sha.toLowerCase());
  if (direct || commitRows.size === 0) return direct;
  const rows = await db
    .select({ refData: artifacts.refData })
    .from(artifacts)
    .where(
      and(
        eq(artifacts.taskId, taskId),
        eq(artifacts.type, "commit"),
        sql`lower(${artifacts.refData}->>'sha') = ${sha.toLowerCase()}`,
      ),
    )
    .orderBy(desc(artifacts.createdAt), desc(artifacts.id));
  for (const row of rows) {
    const prior = parseCommitRefData(row.refData)?.priorShas ?? [];
    for (const candidate of [...prior].reverse()) {
      const found = commitRows.get(candidate.toLowerCase());
      if (found) return found;
    }
  }
  return undefined;
}
