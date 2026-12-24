import { seedTerminalPollEvidence } from "../helpers/terminal-poll-evidence";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { updateTaskPolicy } from "../helpers/fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- settled race results stay untyped at the test boundary */
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { removalPending } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import {
  agents,
  artifacts,
  projects,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  runtimes,
  taskEffects,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { type ProviderTerminalIngressInput } from "@/server/engine/results/provider-terminal";
import { requestResultChangesAs } from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { reopenCompletedTaskForAgent } from "@/server/engine/review";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import {
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
  runtimeHasCapability: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

/**
 * A system change request (red CI on the reviewed head) and the provider merge
 * of that head race on one published attempt. Whichever commits first decides
 * the attempt: a change request first leaves nothing a merge can accept, so
 * the merge cancels the Result; a merge first closes the task, the change
 * request is refused, and the merge accepts the still-submitted attempt.
 * Either way the closed cycle leaves no open Result, so the follow-up cycle
 * can submit.
 */
describePostgres("provider merge settles the open Result against a change request", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 61_200;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "provider-merge-open-result",
      schema: { kind: "app" },
    });
    [seed, first, second] = await Promise.all([
      env.session("merge open result seeder"),
      env.session("merge open result change request"),
      env.session("merge open result ingress"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockResolvedValue({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: "provider-merge-open-result",
      accepted: true,
    });
  });

  async function publishedResult() {
    taskNumber += 1;
    const n = taskNumber;
    const seeded = await scaffoldVerifiedGitTask(seed.db, {
      withWorker: false,
      taskNumber: n,
      taskSlug: `merge-open-result-${String(n)}`,
      coordinatorState: "working",
    });
    await updateTaskPolicy(seed.db, seeded.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const runtime = await createTestRuntime(seed.db, {
      accountId: seeded.accountId,
    });
    const branch = `merge-open-result-${String(n)}`;
    const headSha = n.toString(16).padStart(40, "1");
    await seed.db
      .update(agents)
      .set({ runtimeId: runtime.runtimeId, branchName: branch })
      .where(eq(agents.id, seeded.coordinator.id));
    await seed.db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(seed.db, seeded.taskId)),
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: headSha, branch, message: "Result head" },
    });
    const attempt = await commitResultSubmission(seed.db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      coordinatorAgentId: seeded.coordinator.id,
      executionGeneration: 0,
      expectedCycle: 1,
      request: { commandId: `submit-${String(n)}`, summary: "Published Result", include: [] },
      repository: {
        kind: "repository_snapshot",
        branch,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    // Publication is not under test: settle its effect and record the PR.
    await seed.db
      .update(taskEffects)
      .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
      .where(
        and(eq(taskEffects.taskId, seeded.taskId), eq(taskEffects.effectKind, "result_publish")),
      );
    const [item] = await seed.db
      .select()
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, attempt.attemptId),
          eq(resultItems.registeredType, "repository_snapshot"),
        ),
      );
    if (!item) throw new Error("primary item missing");
    const prNumber = n;
    const providerPullRequestId = `merge-open-result-pr-${String(n)}`;
    const publicationId = ulid();
    await seed.db.insert(resultAttemptPublications).values({
      id: publicationId,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      resultId: attempt.resultId,
      attemptId: attempt.attemptId,
      primaryItemId: item.id,
      provider: "github",
      providerPullRequestId,
      providerPullRequestNumber: prNumber,
      providerPullRequestUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
      baseBranch: "main",
      headBranch: branch,
      submittedHeadSha: headSha,
      publicationCommandId: `publish-${String(n)}`,
      createdAt: new Date("2026-09-06T05:00:00.000Z"),
    });
    const [project] = await seed.db
      .select()
      .from(projects)
      .where(eq(projects.id, seeded.projectId));
    if (!project) throw new Error("project missing");
    const merge: ProviderTerminalIngressInput = {
      projectId: seeded.projectId,
      provider: "github",
      deliveryId: `merge-open-result-${String(n)}`,
      payloadHash: "a".repeat(64),
      eventKind: "pull_request_merged",
      eventPayload: {
        providerPullRequestId,
        number: prNumber,
        headBranch: branch,
        terminalHeadSha: headSha,
        mergeCommitSha: "c".repeat(40),
        occurredAt: "2026-09-06T06:00:00.000Z",
      },
    };
    const changeRequest = (db: PostgresSession["db"]) =>
      requestResultChangesAs(db, {
        taskId: seeded.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actor: { kind: "system", ingress: "git_webhook" },
        feedback: "CI failed on the reviewed head.",
        commandId: `ci-failure-${String(n)}`,
      });
    const ingress = await seedTerminalPollEvidence(
      seed.db,
      seeded,
      merge.eventPayload,
      publicationId,
    );
    return { seeded, attempt, runtimeId: runtime.runtimeId, merge, changeRequest, ingress };
  }

  type Fixture = Awaited<ReturnType<typeof publishedResult>>;

  async function outcome(fixture: Fixture) {
    const [result] = await seed.db
      .select({ state: taskResults.state, acceptanceCause: taskResults.acceptanceCause })
      .from(taskResults)
      .where(eq(taskResults.id, fixture.attempt.resultId));
    const [attempt] = await seed.db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, fixture.attempt.attemptId));
    const changeReviews = await seed.db
      .select({ id: resultReviews.id })
      .from(resultReviews)
      .where(
        and(
          eq(resultReviews.attemptId, fixture.attempt.attemptId),
          eq(resultReviews.decision, "changes_requested"),
          eq(resultReviews.state, "committed"),
        ),
      );
    return { result, attempt: attempt?.state, changeReviews: changeReviews.length };
  }

  async function expectFollowupSubmits(fixture: Fixture) {
    const removal = await removalPending(seed.db, fixture.runtimeId, fixture.seeded.coordinator.id);
    if (removal) await settleAgentDataRemoval(seed.db, removal, { done: true });
    await seed.db
      .update(taskEffects)
      .set({ state: "succeeded", leaseToken: null, leaseExpiresAt: null })
      .where(
        and(
          eq(taskEffects.taskId, fixture.seeded.taskId),
          eq(taskEffects.effectKind, "runtime_stop"),
        ),
      );
    await seed.db
      .update(agents)
      .set({ state: "unknown", runtimeId: null, pid: null, worktreePath: "" })
      .where(eq(agents.id, fixture.seeded.coordinator.id));
    await seed.db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, fixture.seeded.taskId));
    await seed.db
      .update(runtimes)
      .set({
        status: "connected",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ id: "opus" }, { id: "sonnet" }] as const },
        ],
      })
      .where(eq(runtimes.id, fixture.runtimeId));
    await connectTestRuntime(seed.db, fixture.runtimeId);
    const [closed] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.seeded.coordinator.id));
    if (!closed) throw new Error("coordinator missing");
    await expect(
      reopenCompletedTaskForAgent(seed.db, fixture.seeded.taskId, closed, {
        userId: fixture.seeded.userId,
        source: "user",
      }),
    ).resolves.toMatchObject({ reopened: true });

    const [coordinator] = await seed.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.seeded.coordinator.id));
    if (!coordinator) throw new Error("coordinator missing");
    const headSha = "ab".repeat(20);
    await seed.db.insert(artifacts).values({
      ...(await allocateProjectArtifactSerial(seed.db, fixture.seeded.taskId)),
      id: ulid(),
      taskId: fixture.seeded.taskId,
      agentId: coordinator.id,
      type: "commit",
      title: "Follow-up head",
      refData: { sha: headSha, branch: coordinator.branchName, message: "Follow-up head" },
    });
    const followup = await commitResultSubmission(seed.db, {
      taskId: fixture.seeded.taskId,
      projectId: fixture.seeded.projectId,
      coordinatorAgentId: coordinator.id,
      executionGeneration: coordinator.executionGeneration,
      expectedCycle: 2,
      request: {
        commandId: `submit-followup-${fixture.seeded.taskId}`,
        summary: "Follow-up",
        include: [],
      },
      repository: {
        kind: "repository_snapshot",
        branch: coordinator.branchName,
        headSha,
        provider: "github",
        prNumber: null,
        prUrl: null,
        mergeCommitSha: null,
        providerReceipt: { state: "open" },
      },
    });
    const [owner] = await seed.db
      .select({ cycle: taskResults.cycle, state: taskResults.state })
      .from(taskResults)
      .where(eq(taskResults.id, followup.resultId));
    expect(owner).toEqual({ cycle: 2, state: "open" });
  }

  it("cancels the Result when the change request commits before the merge", async () => {
    const fixture = await publishedResult();
    await fixture.changeRequest(first.db);
    await fixture.ingress.ingest(second.db, fixture.merge);

    expect(await outcome(fixture)).toEqual({
      result: { state: "cancelled", acceptanceCause: null },
      attempt: "changes_requested",
      changeReviews: 1,
    });
    await expectFollowupSubmits(fixture);
  });

  it("accepts the Result and refuses the change request when the merge commits first", async () => {
    const fixture = await publishedResult();
    await fixture.ingress.ingest(second.db, fixture.merge);
    await expect(fixture.changeRequest(first.db)).rejects.toThrow();

    expect(await outcome(fixture)).toEqual({
      result: { state: "accepted", acceptanceCause: "provider_merge" },
      attempt: "accepted",
      changeReviews: 0,
    });
    await expectFollowupSubmits(fixture);
  });

  it("converges on one of those two outcomes when both run at once", async () => {
    const fixture = await publishedResult();
    const [changed, merged] = await Promise.allSettled([
      fixture.changeRequest(first.db),
      fixture.ingress.ingest(second.db, fixture.merge),
    ]);
    if (merged.status === "rejected") throw merged.reason;
    if (changed.status === "rejected") {
      const error =
        changed.reason instanceof Error ? changed.reason : new Error(String(changed.reason));
      expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
    }

    expect(await outcome(fixture)).toEqual(
      changed.status === "fulfilled"
        ? {
            result: { state: "cancelled", acceptanceCause: null },
            attempt: "changes_requested",
            changeReviews: 1,
          }
        : {
            result: { state: "accepted", acceptanceCause: "provider_merge" },
            attempt: "accepted",
            changeReviews: 0,
          },
    );
    await expectFollowupSubmits(fixture);
  });
});
