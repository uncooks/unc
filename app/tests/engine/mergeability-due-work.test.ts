import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it, vi } from "vitest";
import {
  artifacts,
  events,
  externalFailureCauses,
  integrationInboxDeliveries,
  runtimes,
} from "@/server/db/schema";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { RuntimeGitProvider } from "@/server/git/provider";
import type { PullRequestStatus } from "@/server/git/provider-types";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { PINNED_GITLAB_CI } from "@/server/runtime/protocol";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { withSpentContentionBudget } from "../helpers/contention-clock";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedProjectGitToken } from "../helpers/secrets";

const repoUrl = "https://gitlab.com/o/r";
const prUrl = `${repoUrl}/-/merge_requests/42`;
const head = "a".repeat(40);
const status = (patch: Partial<PullRequestStatus> = {}): PullRequestStatus => ({
  id: "50",
  number: 42,
  webUrl: prUrl,
  headBranch: "feature",
  targetBranch: "main",
  headSha: head,
  state: "open",
  mergeable: true,
  mergeabilityState: "settled",
  mergeCommitSha: null,
  mergedAt: null,
  sourceRepositoryId: "7",
  targetRepositoryId: "7",
  ...patch,
});
async function fixture(db: TestDb) {
  const s = await scaffoldTask(db, {
    withWorker: false,
    repository: { repoUrl, forgeRepoId: "7", defaultBranch: "main" },
  });
  await seedProjectGitToken(db, s);
  const { runtimeId } = await createTestRuntime(db, s);
  await db
    .update(runtimes)
    .set({ capabilities: [...PINNED_GITLAB_CI] })
    .where(eq(runtimes.id, runtimeId));
  await connectTestRuntime(db, runtimeId);
  const artifactId = ulid();
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, s.taskId)),
    id: artifactId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    type: "pr",
    title: "Test MR",
    prNumber: 42,
    prUrl,
    refData: {
      repository: { provider: "gitlab", host: "gitlab.com", forgeRepoId: "7" },
      providerId: "50",
      headBranch: "feature",
      headSha: head,
      providerTargetBranch: "main",
      merge_conflict: "checking",
    },
  });
  const machine = createForgeMachine(db, {
    upgrade: () => Promise.reject(new Error("No CI hooks")),
  });
  const { jobs } = createForgeMachineJobs(db, machine);
  const job = jobs.find((x) => x.name === "forge-pinned-delivery");
  const expired = jobs.find((x) => x.name === "forge-pinned-deliveryLease");
  if (!job || !expired) throw new Error("Missing registered request lanes");
  const arm = () =>
    db.transaction((tx) => admitEvidence(tx, { taskId: s.taskId, artifactId, sha: head }));
  const [delivery] = await (async () => {
    expect(await arm()).toBe(true);
    return db
      .select()
      .from(integrationInboxDeliveries)
      .where(eq(integrationInboxDeliveries.machineKind, "request"));
  })();
  if (!delivery) throw new Error("Missing exact request");
  return {
    ...s,
    async run(recover = false) {
      const lane = recover ? expired : job;
      const [claim] = await lane.claim(db, { limit: 1 });
      if (!claim) throw new Error("Missing request due work");
      return executeDueWorkItem(lane, claim);
    },
    work: async () =>
      (
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, delivery.id))
      )[0],
    projection: async () =>
      (await db.select().from(artifacts).where(eq(artifacts.id, artifactId)))[0]?.refData,
    expire: () =>
      db
        .update(integrationInboxDeliveries)
        .set({
          claimUntil: sql`clock_timestamp() - interval '1 second'`,
        })
        .where(eq(integrationInboxDeliveries.id, delivery.id)),
    changes: () =>
      db.select().from(events).where(eq(events.eventType, "WebhookMergeabilityChanged")),
  };
}

describe("Pinned request polling due work", () => {
  it("preserves the prior retry episode and due time on certified unsent contention", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const read = vi
        .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
        .mockRejectedValueOnce(new UnsentDispatchContentionError("request provider fence", "55P03"))
        .mockResolvedValue(status());
      const before = await f.work();
      const projection = await f.projection();
      expect(await withSpentContentionBudget(() => f.run())).toMatchObject({ next: null });
      expect(read).toHaveBeenCalledOnce();
      expect(await f.work()).toMatchObject({
        dueAt: before?.dueAt,
        retryAttempts: before?.retryAttempts,
        retryFirstFailedAt: before?.retryFirstFailedAt,
        claimToken: null,
        claimUntil: null,
      });
      expect(await f.projection()).toEqual(projection);
      expect(await f.changes()).toEqual([]);
      expect(await db.select().from(externalFailureCauses)).toEqual([]);
      expect(await f.run()).toMatchObject({ next: null });
      expect(await f.projection()).toMatchObject({ merge_conflict: "false" });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("does not settle a returned status on an expired lease; the recovery lane reads again", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const read = vi
        .spyOn(RuntimeGitProvider.prototype, "getPullRequestStatus")
        .mockImplementationOnce(async () => {
          await f.expire();
          return status();
        })
        .mockResolvedValue(status());
      const initial = await f.projection();
      await f.run();
      expect(await f.projection()).toEqual(initial);
      expect(await f.changes()).toEqual([]);
      expect(await f.work()).toMatchObject({ status: "pending", retryAttempts: 0 });
      await f.run(true);
      expect(read).toHaveBeenCalledTimes(2);
      expect(await f.projection()).toMatchObject({ merge_conflict: "false" });
      expect(await f.changes()).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});
