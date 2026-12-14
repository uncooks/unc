import type { BeforeRuntimeDispatch, RuntimeDispatchFence } from "@/server/runtime/dispatch-policy";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { extractUploadIds, uploadRefRanges } from "@/lib/upload-refs";
import { jwtVerify, SignJWT } from "jose";
import { and, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agents, projects, tasks, uploads } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { attachUploadsCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import { dispatchAttempt } from "@/server/runtime/dispatch-evidence";
import { CommandNotDispatchedError, isRuntimeConnected } from "@/server/runtime/connection";
import { attachUploadsResultSchema } from "@/server/runtime/protocol";
import type { DeliverOpts, DeliveryResult } from "@/server/engine/delivery";
import { serverEnv } from "@/env/server";
import type { SessionAuthority } from "@/server/runtime/session-authority";
// ——— Upload ID extraction & rewriting ———
export { extractUploadIds, uploadRefRanges } from "@/lib/upload-refs";

/** Replace each upload ref URL with `replace(id)`; `undefined` keeps it. */
function replaceUploadRefs(text: string, replace: (id: string) => string | undefined): string {
  let out = "";
  let last = 0;
  for (const range of uploadRefRanges(text)) {
    const next = replace(range.id);
    if (next === undefined) continue;
    out += text.slice(last, range.start) + next;
    last = range.end;
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * Rewrite upload refs to repository-file links. Only ids present in
 * `pathByUploadId` change; unknown ids stay as they are. Keys must be
 * lowercase. The map holds absolute paths acknowledged by the target runtime.
 */
export function rewriteUploadsToFileUrls(
  text: string,
  pathByUploadId: Map<string, string>,
): string {
  return replaceUploadRefs(text, (id) => {
    const filePath = pathByUploadId.get(id);
    return filePath === undefined ? undefined : `file://${filePath}`;
  });
}

/**
 * Rewrite upload refs from `<oldId>` to `<newId>`. Duplicating a task uses it
 * so the copy references its own upload rows. Keys in `idByOldId` must be
 * lowercase; unknown ids stay as they are.
 */
export function rewriteUploadMentions(text: string, idByOldId: Map<string, string>): string {
  return replaceUploadRefs(text, (id) => {
    const newId = idByOldId.get(id);
    return newId === undefined ? undefined : `upload://${newId}`;
  });
}

// ——— JWT token helpers ———

function getUploadJwtSecret(): Uint8Array {
  // Reuse the MCP JWT secret for upload tokens.
  const s = process.env.MCP_SESSION_JWT_SECRET;
  if (s && s.length >= 16) return new TextEncoder().encode(s);
  if (process.env.VITEST === "true" || process.env.NODE_ENV === "test") {
    return new TextEncoder().encode("test-mcp-jwt-secret-min-16-chars!!");
  }
  throw new Error("MCP_SESSION_JWT_SECRET must be set and at least 16 characters");
}

/**
 * Sign a short-lived JWT granting access to a specific upload.
 * Token payload: `{ sub: uploadId }`.
 */
export async function signUploadToken(uploadId: string, ttlSec = 300): Promise<string> {
  const secret = getUploadJwtSecret();
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(uploadId)
    .setIssuedAt()
    .setExpirationTime(String(ttlSec) + "s")
    .sign(secret);
}

/**
 * Verify an upload token. Returns `{ uploadId }` on success, `null` on failure.
 */
export async function verifyUploadToken(token: string): Promise<{ uploadId: string } | null> {
  try {
    const secret = getUploadJwtSecret();
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    const uploadId = payload.sub;
    if (typeof uploadId !== "string" || uploadId.length === 0) return null;
    return { uploadId };
  } catch {
    return null;
  }
}

/**
 * Build the short-lived URL a runtime uses to fetch an upload directly from
 * the control plane. RUNTIME_UPLOAD_ORIGIN is intentionally distinct from the
 * browser-facing origin so co-located runtimes can bypass public hairpin DNS.
 */
/**
 * ACK wait for one `AttachUploads` command: the runtime's download budget for
 * the command's total bytes (`task_ref_download_timeout`: 120 s plus one
 * second per 5 MiB, at most 480 s more) and 30 s to answer.
 */
export function attachUploadsAckTimeoutMs(totalBytes: number): number {
  return (120 + Math.min(Math.ceil(totalBytes / (5 * 1024 * 1024)), 480) + 30) * 1000;
}

export async function runtimeUploadUrl(uploadId: string): Promise<string> {
  const origin = (serverEnv().RUNTIME_UPLOAD_ORIGIN ?? resolvePublicOrigin()).replace(/\/$/, "");
  // Allow enough time for a command containing several large files to be
  // processed sequentially while keeping the capability narrowly scoped and
  // temporary.
  const token = await signUploadToken(uploadId, 3600);
  return `${origin}/api/upload/${encodeURIComponent(uploadId)}?token=${encodeURIComponent(token)}`;
}

/**
 * Look up upload rows for the given IDs, send `AttachUploads` to the agent's
 * runtime, and return a `lowercaseId → absolute path`
 * map suitable for `rewriteUploadsToFileUrls`.
 *
 * Each invocation reattaches the resolved uploads. Used by both
 * `prepareAndDeliverPayloadWithUploads` (text payloads) and the UI WS
 * `provideAnswers` forwarder (TUI freeText answers).
 *
 * ## Tenancy
 *
 * This is the one funnel that turns an upload ref *typed by somebody* into
 * bytes on an agent's runtime, and every caller feeds it ids parsed out of
 * free text — a web composer message, a question answer, an inbound Slack
 * reply. So the id is untrusted input, and the lookup is scoped to the
 * **delivering task's project**: an id belonging to another project (and
 * therefore to another account) resolves to nothing.
 *
 * The scope is derived *inside* this function from `opts.taskId` rather than
 * passed in by the caller, deliberately. Every call site already passes the
 * delivering task's row id and `tasks.projectId` is `NOT NULL`, so there is
 * nothing a caller could supply that isn't derivable here — and a derived
 * scope cannot be forgotten by the next caller that gets wired up.
 *
 * Out-of-scope ids stay indistinguishable from missing ids. Either condition
 * aborts attachment without exposing which one occurred.
 */
export async function extractAndAttachUploads(
  db: AppDb,
  opts: AttachUploadsOptions,
): Promise<Map<string, string>> {
  return (await attachUploadRefs(db, opts, "reject")).pathByUploadId;
}

/**
 * `extractAndAttachUploads` for delivered text, where an unresolvable ref is a
 * final outcome. Ids that are missing, deleted or outside the delivering
 * task's project come back in `unresolvedIds` and are never attached; the
 * rest attach as usual. Runtime and transport failures still throw
 * `CommandNotDispatchedError`, so the caller retries those.
 */
export async function attachResolvableUploads(
  db: AppDb,
  opts: AttachUploadsOptions,
): Promise<{ pathByUploadId: Map<string, string>; unresolvedIds: string[] }> {
  return attachUploadRefs(db, opts, "skip");
}

interface AttachUploadsOptions {
  taskId: string;
  targetAgentId: number;
  uploadIds: string[];
  authority?: SessionAuthority;
  beforeDispatch?: BeforeRuntimeDispatch;
  dispatchFence?: RuntimeDispatchFence;
  expectedExecutionGeneration?: number;
  expectedSpawnIncarnationId?: string;
}

async function attachUploadRefs(
  db: AppDb,
  opts: AttachUploadsOptions,
  onUnresolved: "reject" | "skip",
): Promise<{ pathByUploadId: Map<string, string>; unresolvedIds: string[] }> {
  const requestedIds = [...new Set(opts.uploadIds.map((id) => id.toLowerCase()))];
  if (requestedIds.length === 0) return { pathByUploadId: new Map(), unresolvedIds: [] };

  const uploadRows = await resolveUploadRows(db, opts.taskId, requestedIds);

  const found = new Set(uploadRows.map((r) => r.id.toLowerCase()));
  const unresolvedIds = requestedIds.filter((id) => !found.has(id));
  if (unresolvedIds.length > 0) {
    console.warn(
      `[uploads] ${String(unresolvedIds.length)} mentioned upload(s) unresolved for task ${opts.taskId}`,
    );
    if (onUnresolved === "reject") {
      throw new CommandNotDispatchedError(
        `Cannot attach ${String(unresolvedIds.length)} referenced upload(s)`,
      );
    }
  }
  if (uploadRows.length === 0) return { pathByUploadId: new Map(), unresolvedIds };

  // Find target agent's runtimeId
  const agentRows = await db
    .select({
      id: agents.id,
      runtimeId: agents.runtimeId,
      pid: agents.pid,
      runtimeSpawnAcceptedIncarnationId: agents.runtimeSpawnAcceptedIncarnationId,
      executionGeneration: agents.executionGeneration,
      turnIncarnationId: agents.turnIncarnationId,
    })
    .from(agents)
    .where(eq(agents.id, opts.targetAgentId))
    .limit(1);
  const agentRow = agentRows[0];
  const runtimeId = agentRow?.runtimeId ?? null;
  const expectedExecutionGeneration =
    opts.expectedExecutionGeneration ?? agentRow?.executionGeneration;
  const expectedSpawnIncarnationId = opts.expectedSpawnIncarnationId ?? agentRow?.turnIncarnationId;

  if (
    !runtimeId ||
    (agentRow?.pid === null &&
      agentRow.runtimeSpawnAcceptedIncarnationId != null &&
      agentRow.runtimeSpawnAcceptedIncarnationId === agentRow.turnIncarnationId) ||
    expectedExecutionGeneration === undefined ||
    !expectedSpawnIncarnationId ||
    !isRuntimeConnected(runtimeId)
  ) {
    throw new CommandNotDispatchedError("Cannot attach uploads: agent runtime is not connected");
  }

  const pathByUploadId = new Map<string, string>();
  const groups = new Map<string, typeof uploadRows>();
  for (const row of uploadRows) {
    const groupKey = `${row.projectSlug}\u0000${String(row.taskNumber)}`;
    const group = groups.get(groupKey) ?? [];
    group.push(row);
    groups.set(groupKey, group);
  }

  for (const rows of groups.values()) {
    const first = rows[0];
    if (!first) continue;
    const files = await Promise.all(
      rows.map(async (row) => ({
        uploadId: row.id,
        filename: row.filename,
        url: await runtimeUploadUrl(row.id),
        sizeBytes: row.sizeBytes,
      })),
    );
    const attempt = dispatchAttempt("AttachUploads send", opts.beforeDispatch);
    const ack = await sendRuntimeCommand(
      runtimeId,
      attachUploadsCommand({
        agentId: String(opts.targetAgentId),
        projectSlug: first.projectSlug,
        taskNumber: first.taskNumber,
        files,
        expectedExecutionGeneration,
        expectedSpawnIncarnationId,
      }),
      attachUploadsAckTimeoutMs(files.reduce((sum, file) => sum + file.sizeBytes, 0)),
      opts.authority,
      undefined,
      attempt.beforeDispatch,
      opts.dispatchFence,
    );
    attempt.assertObserved();
    const parsed = attachUploadsResultSchema.safeParse(ack.result);
    if (!parsed.success) {
      throw new CommandNotDispatchedError(
        "Cannot attach uploads: runtime returned a malformed result",
      );
    }
    const expectedIds = new Set(rows.map((row) => row.id.toLowerCase()));
    const received = new Map<string, string>();
    for (const file of parsed.data.files) {
      const id = file.uploadId.toLowerCase();
      if (!expectedIds.has(id) || received.has(id)) {
        throw new CommandNotDispatchedError(
          "Cannot attach uploads: runtime returned unexpected upload ids",
        );
      }
      received.set(id, file.path);
    }
    if (received.size !== expectedIds.size) {
      throw new CommandNotDispatchedError(
        "Cannot attach uploads: runtime result omitted an upload id",
      );
    }
    for (const [id, path] of received) {
      pathByUploadId.set(id, path);
    }
  }
  if (pathByUploadId.size !== uploadRows.length) {
    throw new CommandNotDispatchedError("Cannot attach uploads: path map is incomplete");
  }
  return { pathByUploadId, unresolvedIds };
}

/**
 * Persist the original payload. The pending-input dispatch seam attaches and
 * rewrites uploads only after a live runtime incarnation has been selected.
 */
export async function prepareAndDeliverPayloadWithUploads(
  db: AppDb,
  opts: DeliverOpts,
): Promise<DeliveryResult> {
  return deliverOrQueueToAgent(db, opts);
}

/**
 * Resolve and attach upload references without consuming a durable input row.
 * Pending-input drains use this before claiming a row, so a process crash can
 * leave the original upload-ref payload safely retryable in the database.
 *
 * Unresolvable refs keep their original text and come back in
 * `unresolvedIds`; the drain delivers the payload anyway with
 * `appendUnavailableUploadsNote`. Transient failures throw.
 */
export async function preparePayloadWithUploads(
  db: AppDb,
  opts: Pick<DeliverOpts, "taskId" | "targetAgentId" | "payload"> & {
    authority?: SessionAuthority;
    beforeDispatch?: BeforeRuntimeDispatch;
    dispatchFence?: RuntimeDispatchFence;
    expectedExecutionGeneration?: number;
    expectedSpawnIncarnationId?: string;
  },
): Promise<{ payload: string; unresolvedIds: string[] }> {
  const uploadIds = extractUploadIds(opts.payload);

  if (uploadIds.length === 0) return { payload: opts.payload, unresolvedIds: [] };

  const { pathByUploadId, unresolvedIds } = await attachResolvableUploads(db, {
    taskId: opts.taskId,
    targetAgentId: opts.targetAgentId,
    uploadIds,
    authority: opts.authority,
    beforeDispatch: opts.beforeDispatch,
    dispatchFence: opts.dispatchFence,
    expectedExecutionGeneration: opts.expectedExecutionGeneration,
    expectedSpawnIncarnationId: opts.expectedSpawnIncarnationId,
  });

  return { payload: rewriteUploadsToFileUrls(opts.payload, pathByUploadId), unresolvedIds };
}

/**
 * Tell the agent which upload refs it cannot open. Ids are listed bare so the
 * note adds no new upload ref. Missing and out-of-project ids get the
 * same note, so it reveals nothing about another project's uploads.
 */
export function appendUnavailableUploadsNote(payload: string, unresolvedIds: string[]): string {
  if (unresolvedIds.length === 0) return payload;
  return `${payload}\n\n${unavailableUploadsNote(unresolvedIds)}`;
}

/** The one-line note naming upload ids the agent cannot open. */
export function unavailableUploadsNote(unresolvedIds: string[]): string {
  return `[attachment unavailable: ${unresolvedIds.join(", ")}]`;
}

/** Resolve canonical upload rows using both independent project predicates. */
async function resolveUploadRows(db: AppDb, taskId: string, requestedIds: string[]) {
  // Look up upload rows joined with their own task (for filename + wire-safe
  // task number) AND with the delivering task, whose project is the only scope
  // in which a mention may resolve.
  //
  // The delivering task is joined rather than read in a preceding statement so
  // that "does the scope exist" and "which uploads are in it" are one atomic
  // read. Split across two statements, a task hard-deleted in between would
  // leave the second query with a scope value it can no longer justify; here an
  // absent delivering task simply yields no rows, so the fail-closed behaviour
  // is structural rather than a check that can go stale.
  //
  // Both project predicates are load-bearing: `uploads.project_id` is a
  // denormalized column with no constraint tying it to the referenced task's
  // project, so each one independently refuses a row the other would let
  // through if the two ever desynced.
  const deliveringTask = alias(tasks, "delivering_task");
  return db
    .select({
      id: uploads.id,
      filename: uploads.filename,
      taskId: uploads.taskId,
      taskNumber: tasks.number,
      projectSlug: projects.slug,
      sizeBytes: uploads.sizeBytes,
    })
    .from(uploads)
    .innerJoin(tasks, eq(uploads.taskId, tasks.id))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(deliveringTask, eq(deliveringTask.id, taskId))
    .where(
      and(
        inArray(uploads.id, requestedIds),
        eq(uploads.projectId, deliveringTask.projectId),
        eq(tasks.projectId, deliveringTask.projectId),
      ),
    );
}

/** Capability resolution only. Excess ids remain canonical unresolved references. */
export async function resolveUploadRefs(
  db: AppDb,
  opts: { taskId: string; uploadIds: readonly string[]; limit?: number },
): Promise<{
  uploads: import("@/server/mcp/runtime-materialization").MaterializationUpload[];
  unresolvedIds: string[];
}> {
  const requested = [...new Set(opts.uploadIds.map((id) => id.toLowerCase()))];
  const selected = requested.slice(0, Math.min(100, Math.max(0, opts.limit ?? 100)));
  const rows = selected.length === 0 ? [] : await resolveUploadRows(db, opts.taskId, selected);
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), row]));
  const resolved = await Promise.all(
    selected.flatMap((id) => {
      const row = byId.get(id);
      return row
        ? [
            (async () => ({
              uploadId: id,
              filename: row.filename,
              url: await runtimeUploadUrl(id),
              sizeBytes: row.sizeBytes,
              projectSlug: row.projectSlug,
              taskNumber: row.taskNumber,
            }))(),
          ]
        : [];
    }),
  );
  const found = new Set(resolved.map((row) => row.uploadId));
  return { uploads: resolved, unresolvedIds: requested.filter((id) => !found.has(id)) };
}
