import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import { artifacts, tasks } from "@/server/db/schema";
import {
  ingestProviderTerminalEvent,
  type ProviderTerminalIngressInput,
} from "@/server/engine/results/provider-terminal";
import { readTaskExecutionRepository } from "@/server/git/task-repository";
import type { ScaffoldResult } from "./fixtures";

/** Exact PR evidence for testing the terminal transaction at the poll hand-off. */
export async function seedTerminalPollEvidence(
  db: AppDb,
  owner: Pick<ScaffoldResult, "taskId" | "projectId" | "coordinator">,
  request: Pick<
    ProviderTerminalIngressInput["eventPayload"],
    "providerPullRequestId" | "number" | "headBranch" | "terminalHeadSha"
  >,
  designationId: string | null = null,
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, owner.taskId));
  if (!task) throw new Error("Missing polled task");
  const repository = await readTaskExecutionRepository(db, task);
  if (repository.kind !== "pinned") throw new Error("Missing poll repository");
  const repo = repository.verifiedOwner;
  const host = new URL(repo.forgeOrigin).host;
  const artifactId = ulid();
  const forgePath = repo.provider === "github" ? "pull" : "-/merge_requests";
  const requestUrl = `${repository.repoUrl.replace(/\/$/, "")}/${forgePath}/${String(request.number)}`;
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, owner.taskId)),
    id: artifactId,
    taskId: owner.taskId,
    agentId: owner.coordinator.id,
    type: "pr",
    title: `PR #${String(request.number)}`,
    prNumber: request.number,
    prUrl: requestUrl,
    refData: {
      headBranch: request.headBranch,
      headSha: request.terminalHeadSha,
      providerId: request.providerPullRequestId,
      repository: { provider: repo.provider, host, forgeRepoId: repo.repositoryId },
    },
  });
  const forInput = (input: ProviderTerminalIngressInput) => {
    const exact: ProviderTerminalIngressInput = {
      ...input,
      exactTaskId: owner.taskId,
      deliveryId: input.deliveryId.startsWith("provider-status:poll:")
        ? input.deliveryId
        : `provider-status:poll:${input.deliveryId}`,
      repository:
        input.repository === undefined
          ? { host, forgeRepoId: repo.repositoryId }
          : input.repository,
    };
    const options: NonNullable<Parameters<typeof ingestProviderTerminalEvent>[2]> = {
      pollTaskPin: {
        repository,
        request: { url: requestUrl, baseBranch: repository.baseBranch, journalId: null },
        poll: { deliveryId: exact.deliveryId, artifactId, designationId },
        assertRequestEvidence: async (tx, currentTask) => {
          const [current] = await tx
            .select()
            .from(artifacts)
            .where(and(eq(artifacts.id, artifactId), eq(artifacts.taskId, currentTask.id)))
            .for("share");
          const evidence = exact.eventPayload;
          if (
            current?.type !== "pr" ||
            current.prNumber !== evidence.number ||
            current.prUrl !== requestUrl ||
            current.refData.providerId !== evidence.providerPullRequestId ||
            current.refData.headBranch !== evidence.headBranch ||
            current.refData.headSha !== evidence.terminalHeadSha ||
            currentTask.baseBranch !== repository.baseBranch
          )
            throw new Error("Exact poll request changed");
        },
      },
    };
    return { input: exact, options };
  };
  return {
    forInput,
    ingest(db: AppDb, input: ProviderTerminalIngressInput) {
      const prepared = forInput(input);
      return ingestProviderTerminalEvent(db, prepared.input, prepared.options);
    },
  };
}
