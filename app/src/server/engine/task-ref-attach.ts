import { serverEnv } from "@/env/server";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, artifacts, projects, tasks } from "@/server/db/schema";
import {
  authorizeArtifactAttachmentRead,
  resolveArtifactBlob,
  runtimeArtifactFileUrl,
} from "@/server/engine/artifact-file";
import type { RefReadAuthority } from "@/server/engine/ref-read-scope";
import { attachTaskRefCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  attachTaskRefResultSchema,
  artifactTaskRefSourceSchema,
  type ArtifactTaskRefSource,
} from "@/server/runtime/protocol";
import { formatArtifactRef, formatTaskRef, parseUncRef } from "@/lib/unc-ref";

/** Runtime's scaled download budget plus one minute for rejection and acknowledgement. */
export function attachTaskRefAckTimeoutMs(sizeBytes: number): number {
  return 60_000 + 1000 * Math.min(600, 120 + Math.ceil(sizeBytes / (5 * 1024 * 1024)));
}

export class TaskRefUnavailableError extends Error {
  constructor(ref: string, reason: "missing_artifact" | "missing_file") {
    super(
      reason === "missing_artifact"
        ? `Cannot attach ${ref}: artifact is unavailable`
        : `Cannot attach ${ref}: artifact has no admitted stored file`,
    );
    this.name = "TaskRefUnavailableError";
  }
}

interface CallingRuntimeOwner {
  agentId: number;
  taskId: string;
  runtimeId: string;
  expectedExecutionGeneration: number;
}

export interface TaskRefSourceRuntimeAuthority extends CallingRuntimeOwner {
  spawnIncarnationId: string;
  accountId: string;
  hostProjectId: string;
}

interface MaterializeArtifactRefOptions extends CallingRuntimeOwner {
  /**
   * Resolve current source authority and only then mint its URL. Keeping this
   * callback behind the caller fence prevents a stale runtime owner from
   * receiving a fresh capability.
   */
  prepareSource: () => Promise<{
    source: ArtifactTaskRefSource;
    sizeBytes: number;
    mintUrl: (authority: TaskRefSourceRuntimeAuthority) => Promise<string>;
  }>;
}

export interface AttachArtifactRefToRuntimeOptions {
  callingAgentId: number;
  callingTaskId: string;
  callingRuntimeId: string;
  expectedExecutionGeneration: number;
  sourceProjectId: string;
  sourceProjectSlug: string;
  seq: number;
  /** Pass the DB-only read proof for the originally requested artifact. */
  readProof?: RefReadAuthority;
}

/** The exact POSIX suffix Rust derives for an AttachTaskRef source. */
export function taskRefSourcePathSuffix(source: ArtifactTaskRefSource): string {
  const parsed = parseUncRef(source.ref);
  if (parsed?.kind !== "artifact") throw new Error("invalid artifact task-ref source");
  return `${parsed.projectSlug}/artifact/${String(parsed.artifactSequence)}/${source.filename}`;
}

/**
 * Materialize one authorized immutable source through the shared runtime
 * transport. The control plane accepts only Rust's absolute deterministic path.
 */
async function materializeArtifactRefToRuntime(
  db: AppDb,
  opts: MaterializeArtifactRefOptions,
): Promise<string> {
  const [caller] = await db
    .select({
      spawnIncarnationId: agents.turnIncarnationId,
      wireName: agents.wireName,
      taskNumber: tasks.number,
      taskProjectSlug: projects.slug,
      hostProjectId: projects.id,
      accountId: projects.accountId,
    })
    .from(agents)
    .innerJoin(tasks, and(eq(tasks.id, agents.taskId), eq(tasks.id, opts.taskId)))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(agents.id, opts.agentId),
        eq(agents.runtimeId, opts.runtimeId),
        eq(agents.executionGeneration, opts.expectedExecutionGeneration),
      ),
    )
    .limit(1);
  if (!caller?.spawnIncarnationId) {
    throw new Error("Cannot attach task ref: calling agent has no active runtime incarnation");
  }

  const prepared = await opts.prepareSource();
  const source = artifactTaskRefSourceSchema.safeParse(prepared.source);
  if (!source.success) throw new Error("Cannot attach task ref: source is not canonical");
  if (!Number.isSafeInteger(prepared.sizeBytes) || prepared.sizeBytes < 0) {
    throw new Error("Cannot attach task ref: source size is outside the wire range");
  }
  if (prepared.sizeBytes > serverEnv().UNC_MAX_AGENT_FILE_BYTES) {
    throw new Error("Cannot attach task ref: artifact exceeds the configured file size cap");
  }
  const url = await prepared.mintUrl({
    agentId: opts.agentId,
    taskId: opts.taskId,
    runtimeId: opts.runtimeId,
    expectedExecutionGeneration: opts.expectedExecutionGeneration,
    spawnIncarnationId: caller.spawnIncarnationId,
    hostProjectId: caller.hostProjectId,
    accountId: caller.accountId,
  });

  const ack = await sendRuntimeCommand(
    opts.runtimeId,
    attachTaskRefCommand({
      agentId: String(opts.agentId),
      agentWireName: caller.wireName,
      taskId: formatTaskRef(caller.taskProjectSlug, caller.taskNumber),
      source: source.data,
      url,
      sizeBytes: prepared.sizeBytes,
      expectedExecutionGeneration: opts.expectedExecutionGeneration,
      expectedSpawnIncarnationId: caller.spawnIncarnationId,
    }),
    attachTaskRefAckTimeoutMs(prepared.sizeBytes),
  );
  const result = attachTaskRefResultSchema.safeParse(ack.result);
  const label = source.data.ref;
  if (!result.success) {
    throw new Error(`Cannot attach ${label}: runtime returned a malformed AttachTaskRef result`);
  }
  const suffix = taskRefSourcePathSuffix(source.data);
  if (!result.data.path.startsWith("/") || !result.data.path.endsWith(`/${suffix}`)) {
    throw new Error(`Cannot attach ${label}: runtime returned an unexpected AttachTaskRef path`);
  }
  return result.data.path;
}

/** Resolve one artifact and materialize it without changing its public behavior. */
export async function attachArtifactRefToRuntime(
  db: AppDb,
  opts: AttachArtifactRefToRuntimeOptions,
): Promise<string> {
  const ref = formatArtifactRef(opts.sourceProjectSlug, opts.seq);
  const proof = opts.readProof;
  return materializeArtifactRefToRuntime(db, {
    agentId: opts.callingAgentId,
    taskId: opts.callingTaskId,
    runtimeId: opts.callingRuntimeId,
    expectedExecutionGeneration: opts.expectedExecutionGeneration,
    prepareSource: async () => {
      const [selected] = await db
        .select({ artifact: artifacts })
        .from(artifacts)
        .innerJoin(
          projects,
          and(
            eq(projects.id, artifacts.projectId),
            eq(projects.id, opts.sourceProjectId),
            eq(projects.slug, opts.sourceProjectSlug),
          ),
        )
        .where(and(eq(artifacts.projectId, opts.sourceProjectId), eq(artifacts.seq, opts.seq)))
        .limit(1);
      if (
        !selected ||
        (proof &&
          (proof.target.key?.kind !== "artifact" ||
            proof.target.key.artifactId !== selected.artifact.id ||
            proof.target.project.id !== opts.sourceProjectId ||
            proof.target.ownerTaskId !== selected.artifact.taskId))
      )
        throw new TaskRefUnavailableError(ref, "missing_artifact");

      const stored = await resolveArtifactBlob(db, selected.artifact);
      if (!stored) throw new TaskRefUnavailableError(ref, "missing_file");
      const rawFilename = selected.artifact.refData.filename;
      const filename = typeof rawFilename === "string" ? rawFilename : selected.artifact.id;
      const source = { kind: "artifact", ref, filename } as const;
      // Parse the complete source before minting a capability.
      taskRefSourcePathSuffix(source);
      return {
        source,
        sizeBytes: stored.size,
        mintUrl: async (caller) => {
          if (proof?.branch !== "attachment") return runtimeArtifactFileUrl(selected.artifact.id);
          const scope = {
            accountId: caller.accountId,
            hostProjectId: caller.hostProjectId,
            taskId: caller.taskId,
            agentId: caller.agentId,
            runtimeId: caller.runtimeId,
            executionGeneration: caller.expectedExecutionGeneration,
            spawnIncarnationId: caller.spawnIncarnationId,
            sourceProjectId: opts.sourceProjectId,
            sourceTaskId: selected.artifact.taskId,
            sourceRef: ref,
            attachmentId: proof.attachmentId,
          };
          const current = await authorizeArtifactAttachmentRead(db, selected.artifact.id, scope);
          if (
            !current ||
            current.blobId !== selected.artifact.blobId ||
            current.type !== selected.artifact.type
          )
            throw new TaskRefUnavailableError(ref, "missing_artifact");
          return runtimeArtifactFileUrl(current.id, scope);
        },
      };
    },
  });
}
