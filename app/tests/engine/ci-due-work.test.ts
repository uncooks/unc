import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { POST as postCiArtifactUpload } from "@/app/api/ci-artifact-upload/[attemptId]/route";
import { resetServerEnvCache } from "@/env/server";
import { extractUploadIds } from "@/lib/upload-refs";
import {
  accountIntegrations,
  agents,
  artifacts,
  externalFailureCauses,
  fileBlobs,
  forgeCiHeadStates,
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  projectGitRemotes,
  projectLoops,
  projectSubscriptions,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  uploads,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import * as routedStart from "@/server/engine/routed-task-start";
import { gitHubCheckRunSettlement } from "@/server/git/ci-settlement";
import { GitProviderError } from "@/server/git/errors";
import { RuntimeGitProvider } from "@/server/git/provider";
import { remoteWorkBlockers } from "@/server/git/remote-settings";
import {
  connectRemoteForgeAutomation,
  disconnectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import {
  abandonCiArtifactBlob,
  ciArtifactUploadUrl,
  findCiArtifactBlob,
} from "@/server/integrations/forge/ci-artifact-upload";
import { admitEvidence } from "@/server/integrations/forge/ci-demand";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { CI_KEY } from "@/server/integrations/forge/machine-inbox";
import * as runtimeCommands from "@/server/runtime/commands";
import { readCommitChecksValueSchema, RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { setFileStorageForTests } from "@/server/storage";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { NORMAL_RUNTIME_EFFECT_KINDS } from "@/server/task-state/effects/lanes";
import { externalFailureRouter } from "@/server/trpc/routers/external-failure";
import { taskRouter } from "@/server/trpc/routers/task";
import { ciInventory, ciLoopFixture } from "../helpers/ci-loop";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { readUploadText } from "../helpers/upload-storage";

const head = "a".repeat(40);
const repo = { provider: "github" as const, host: "github.com", forgeRepoId: "123" };
const prUrl = "https://github.com/o/r/pull/42";
const zip = Buffer.from("PK\x05\x06" + "\0".repeat(18), "binary");

function required<T>(rows: T[]): T {
  if (rows[0] === undefined) throw new Error("Missing required test row");
  return rows[0];
}

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});

afterEach(async () => {
  await destroyTestDatabase(pglite);
});

async function fixture() {
  const task = await scaffoldTask(db, { withWorker: false });
  const { remoteId } = required(
    await db.select({ remoteId: tasks.remoteId }).from(tasks).where(eq(tasks.id, task.taskId)),
  );
  if (!remoteId) throw new Error("Missing exact remote");
  const artifactId = ulid();
  await db.insert(artifacts).values({
    ...(await allocateProjectArtifactSerial(db, task.taskId)),
    id: artifactId,
    taskId: task.taskId,
    agentId: task.coordinator.id,
    type: "pr",
    title: "PR 42",
    prNumber: 42,
    prUrl,
    refData: {
      repository: repo,
      providerId: "501",
      providerTargetBranch: "main",
      headBranch: "b1",
      headSha: head,
    },
  });
  const choices = await forgeAutomationChoices(db, task);
  const ref = { accountId: task.accountId, projectId: task.projectId, remoteId };
  const { status } = await getRemoteForgeAutomationStatus(db, ref, task.userId);
  if (!status.authorityVersion) throw new Error("Exact automation not placeable");
  await connectRemoteForgeAutomation(
    db,
    {
      ...ref,
      ...choices,
      expectedAuthorityVersion: status.authorityVersion,
      expectedEpoch: status.epoch,
    },
    task.userId,
  );

  const machine = createForgeMachine(db, {
    upgrade: () => Promise.reject(new Error("No CI hooks")),
  });
  const { jobs } = createForgeMachineJobs(db, machine);
  const job = jobs.find((x) => x.name === "forge-pinned-ci");
  const expired = jobs.find((x) => x.name === "forge-pinned-ciLease");
  const delivery = jobs.find((x) => x.name === "forge-pinned-delivery");
  if (!job || !expired || !delivery) throw new Error("Missing registered Forge worker");
  return {
    ...task,
    artifactId,
    async runCi(recover = false) {
      await db
        .update(forgeCiHeadStates)
        .set(
          recover
            ? { claimUntil: sql`clock_timestamp() - interval '1 second'` }
            : { dueAt: sql`clock_timestamp() - interval '1 second'`, retryNotBefore: null },
        )
        .where(eq(forgeCiHeadStates.accountId, task.accountId));
      const lane = recover ? expired : job;
      const claim = required(await lane.claim(db, { limit: 1 }));
      return executeDueWorkItem(lane, claim);
    },
    async deliver() {
      const expected = required(
        await db
          .select({ id: integrationInboxDeliveries.id })
          .from(integrationInboxDeliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
          .where(eq(integrationInbox.connectionKey, CI_KEY)),
      );
      for (const claim of await delivery.claim(db, { limit: 10 })) {
        await executeDueWorkItem(delivery, claim);
      }
      return required(
        await db
          .select()
          .from(integrationInboxDeliveries)
          .where(eq(integrationInboxDeliveries.id, expected.id)),
      );
    },
    receipts: () =>
      db.select().from(integrationInbox).where(eq(integrationInbox.connectionKey, CI_KEY)),
    wakes: () =>
      db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, task.taskId),
            sql`${pendingAgentInputs.integrationDeliveryId} IS NOT NULL`,
          ),
        ),
  };
}

function mockFailureDetails(fullLog: string, names = ["tests"]) {
  const items = names.map(
    (name, i) =>
      ({
        id: 501 + i,
        name,
        status: "completed",
        conclusion: "failure",
      }) as const,
  );
  vi.spyOn(RuntimeGitProvider.prototype, "readCommitChecks").mockResolvedValue(
    readCommitChecksValueSchema.parse({
      status: "ok",
      items: items.map((item) => ({ ...item, id: String(item.id), kind: "run", attempt: 1 })),
      settlements: items.map(gitHubCheckRunSettlement),
      failedJobs: items.map(({ name, id }) => ({ checkName: name, jobId: String(id), name })),
    }),
  );
  const details = vi.spyOn(RuntimeGitProvider.prototype, "getCheckRunDetails").mockResolvedValue({
    annotations: [],
    logText: fullLog,
    failedStep: { command: "pnpm test", logText: fullLog },
  });
  const list = vi.spyOn(RuntimeGitProvider.prototype, "listCiJobArtifacts").mockResolvedValue({
    scope: "check:501",
    artifacts: [],
    totalCount: 0,
    truncated: false,
  });
  return { details, list };
}

describe("Pinned CI due-work diagnostics", () => {
  const fullLog =
    "setup completed\n" +
    "FAIL diagnostic outside the inline notice\n".repeat(450) +
    "full diagnostic tail";
  let storage: MemoryFileStorage;
  beforeEach(() => {
    storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    vi.stubEnv("RUNTIME_UPLOAD_ORIGIN", "http://runtime-upload.test");
    resetServerEnvCache();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setFileStorageForTests("local", null);
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });

  it("writes one complete log, one receipt and one exact loop wake for a recovered head", async () => {
    const f = await fixture();
    const { details } = mockFailureDetails(fullLog);
    expect(
      await db.transaction((tx) =>
        admitEvidence(tx, { taskId: f.taskId, artifactId: f.artifactId, sha: head }),
      ),
    ).toBe(true);
    expect(await f.runCi()).toMatchObject({ next: null });
    const receipt = required(await f.receipts());
    expect(receipt.payload).toMatchObject({ outcome: "failed", headSha: head });
    const output = JSON.stringify(receipt.payload);
    expect(output).not.toContain("FAIL diagnostic outside the inline notice");
    expect(output).not.toContain("pnpm test");
    const upload = required(await db.select().from(uploads));
    expect(await readUploadText(db, upload)).toBe(fullLog);
    expect(required(await db.select().from(fileBlobs))).toMatchObject({ state: "live" });
    expect(output).toContain(`upload://${upload.id}`);

    await f.deliver();
    const wake = required(await f.wakes());
    expect(wake.payload.split(`upload://${upload.id}`)).toHaveLength(2);
    expect(wake.payload.split(`CI failed on ${head}`)).toHaveLength(2);
    expect(details).toHaveBeenCalledOnce();
    expect(await f.runCi()).toMatchObject({ next: null });
    await f.deliver();
    expect(await f.receipts()).toMatchObject([{ id: receipt.id, payload: receipt.payload }]);
    expect(await f.wakes()).toHaveLength(1);
    expect(await db.select().from(uploads)).toHaveLength(1);
    expect(details).toHaveBeenCalledOnce();
  });

  it("does not commit a receipt or wake referencing a failed diagnostic upload", async () => {
    const f = await fixture();
    mockFailureDetails(fullLog);
    expect(
      await db.transaction((tx) =>
        admitEvidence(tx, { taskId: f.taskId, artifactId: f.artifactId, sha: head }),
      ),
    ).toBe(true);
    vi.spyOn(storage, "put").mockRejectedValueOnce(new Error("storage down"));
    expect(await f.runCi()).toHaveProperty("retryable");
    expect(await f.receipts()).toEqual([]);
    expect(await f.wakes()).toEqual([]);
    expect(await db.select().from(uploads)).toEqual([]);
    expect(required(await db.select().from(fileBlobs))).toMatchObject({ state: "deleting" });
    expect(await f.runCi(true)).toMatchObject({ next: null });
    await f.deliver();
    expect(await f.receipts()).toHaveLength(1);
    expect(await f.wakes()).toHaveLength(1);
    expect(await db.select().from(uploads)).toHaveLength(1);
  });

  it("admits only evidence for the frozen head and rolls the demand back with publication", async () => {
    const f = await fixture();
    expect(
      await db.transaction((tx) =>
        admitEvidence(tx, { taskId: f.taskId, artifactId: f.artifactId, sha: "b".repeat(40) }),
      ),
    ).toBe(false);
    await expect(
      db.transaction(async (tx) => {
        expect(
          await admitEvidence(tx, { taskId: f.taskId, artifactId: f.artifactId, sha: head }),
        ).toBe(true);
        expect(await tx.select().from(forgeCiHeadStates)).toHaveLength(1);
        throw new Error("rollback publication");
      }),
    ).rejects.toThrow("rollback publication");
    expect(await db.select().from(forgeCiHeadStates)).toEqual([]);
    expect(await f.receipts()).toEqual([]);
  });

  it("uses one admitted ZIP per workflow run, reusing it for the failed jobs", async () => {
    const f = await fixture();
    const { list } = mockFailureDetails("", ["unit", "lint"]);
    list.mockResolvedValue({
      scope: "run:13",
      totalCount: 104,
      truncated: true,
      artifacts: [
        { id: "41", name: "traces", sizeBytes: 100, expired: false },
        { id: "42", name: "coverage", sizeBytes: 10, expired: true },
        { id: "43", name: "videos", sizeBytes: 150 * 1024 * 1024, expired: false },
        { id: "44", name: "reports", sizeBytes: 20, expired: false },
      ],
    });
    const upload = vi
      .spyOn(RuntimeGitProvider.prototype, "uploadCiArtifacts")
      .mockImplementation(async (input) => {
        const attemptId = new URL(input.uploadUrl).pathname.split("/").at(-1) ?? "";
        const response = await postCiArtifactUpload(
          new Request(input.uploadUrl, {
            method: "POST",
            body: zip,
            headers: { "content-length": String(zip.length), "x-unc-filename": input.filename },
          }),
          { params: Promise.resolve({ attemptId }) },
        );
        expect(response.status).toBe(200);
        return {
          sizeBytes: zip.length,
          included: input.artifactIds,
          omitted: [{ id: "44", name: "reports", reason: "partial" }],
        };
      });
    expect(
      await db.transaction((tx) =>
        admitEvidence(tx, { taskId: f.taskId, artifactId: f.artifactId, sha: head }),
      ),
    ).toBe(true);
    await f.runCi();
    await f.deliver();
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0]?.[0]).toMatchObject({
      scope: "run:13",
      artifactIds: ["41", "44"],
      filename: "ci-artifacts-run-13.zip",
      maxBytes: 100 * 1024 * 1024,
    });
    const stored = required(await db.select().from(uploads));
    expect(stored).toMatchObject({ mimeType: "application/zip", taskId: f.taskId });
    const wake = required(await f.wakes()).payload;
    expect(wake.split(`upload://${stored.id}`)).toHaveLength(3);
    expect(wake).toContain("coverage (lint, unit): expired");
    expect(wake).toContain("videos (lint, unit): too large (150 MiB)");
    expect(wake).toContain("reports (lint, unit): partially omitted");
    expect(wake).toContain("100 more artifacts of run 13 not listed");
  });

  it("keeps an optional listing failure on its own episode and still routes the full log", async () => {
    const f = await fixture();
    const { list } = mockFailureDetails(fullLog);
    list.mockRejectedValue(new GitProviderError("listing failed", 502));
    expect(
      await db.transaction((tx) =>
        admitEvidence(tx, { taskId: f.taskId, artifactId: f.artifactId, sha: head }),
      ),
    ).toBe(true);
    await f.runCi();
    await f.deliver();
    const cause = required(
      await db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.workKind, "forge_ci_read:listCiJobArtifacts")),
    );
    expect(cause.firstFailedAt).toBeInstanceOf(Date);
    const stored = required(await db.select().from(uploads));
    expect(await readUploadText(db, stored)).toBe(fullLog);
    const wake = required(await f.wakes()).payload;
    expect(wake).toContain("artifacts (tests): download failed");
    expect(wake).not.toContain("· artifacts:");
  });
});

describe.each(["github", "gitlab"] as const)("CI of a %s commit no live task owns", (provider) => {
  const log = "FAIL one test\nfull diagnostic tail";
  const failure = (id = 301) => ciInventory(provider, [{ id, conclusion: "failure" }]);
  let checks: MockInstance<RuntimeGitProvider["readCommitChecks"]>;
  let details: MockInstance<RuntimeGitProvider["getCheckRunDetails"]>;
  beforeEach(() => {
    setFileStorageForTests("local", new MemoryFileStorage());
    vi.stubEnv("RUNTIME_UPLOAD_ORIGIN", "http://runtime-upload.test");
    resetServerEnvCache();
    checks = vi
      .spyOn(RuntimeGitProvider.prototype, "readCommitChecks")
      .mockResolvedValue(failure());
    details = vi
      .spyOn(RuntimeGitProvider.prototype, "getCheckRunDetails")
      .mockResolvedValue({ annotations: [], logText: log });
    vi.spyOn(RuntimeGitProvider.prototype, "listCiJobArtifacts").mockResolvedValue({
      scope: "check:301",
      artifacts: [],
      totalCount: 0,
      truncated: false,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setFileStorageForTests("local", null);
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });

  function viewer(f: Awaited<ReturnType<typeof ciLoopFixture>>) {
    const now = new Date();
    return {
      db,
      session: {
        session: {
          id: "session",
          userId: f.userId,
          token: "token",
          createdAt: now,
          updatedAt: now,
          expiresAt: new Date(now.getTime() + 86400000),
          activeOrganizationId: f.accountId,
        },
        user: {
          id: f.userId,
          name: "viewer",
          email: "viewer@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    };
  }
  const failuresFor = (f: Awaited<ReturnType<typeof ciLoopFixture>>) =>
    externalFailureRouter.createCaller(viewer(f));

  it("makes one task with its log attached, and repeats add nothing", async () => {
    const f = await ciLoopFixture(db, provider);
    await f.hook();
    expect(await f.head()).toMatchObject({ observedBranches: ["main"], headSha: head });
    await f.read();
    expect(await f.head()).toMatchObject({ generation: 1, inventoryStatus: "failed" });
    expect(await f.events()).toMatchObject([
      { payload: { outcome: "failed", branch: "main", headSha: head } },
    ]);
    await f.route();
    const task = required(await f.created());
    const attached = await db.select().from(uploads).where(eq(uploads.taskId, task.id));
    expect(await readUploadText(db, required(attached))).toBe(log);
    expect(extractUploadIds(task.content)).toEqual(attached.map(({ id }) => id));

    await f.hook();
    await f.read();
    await f.route();
    expect(await f.events()).toHaveLength(1);
    expect(await f.created()).toHaveLength(1);
    expect(details).toHaveBeenCalledOnce();
  });

  /** Coordinators of the loop's only task, with the state an unstarted task keeps in setup. */
  async function startOf(f: Awaited<ReturnType<typeof ciLoopFixture>>) {
    const task = required(await f.created());
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
    const owned = await db.select().from(agents).where(eq(agents.taskId, task.id));
    return {
      task,
      phase: state?.phase,
      requested: task.autoStartRequestedAt !== null,
      coordinators: owned.filter((agent) => agent.wireName === "coordinator"),
    };
  }

  /** The loop's task before its first start attempt, as when the kick after routing is lost. */
  async function queuedStart(f: Awaited<ReturnType<typeof ciLoopFixture>>) {
    await f.hook();
    await f.read();
    vi.spyOn(routedStart, "startRoutedTask").mockResolvedValueOnce("waiting");
    await f.route();
    const start = await startOf(f);
    expect(start).toMatchObject({ phase: "setup", requested: true, coordinators: [] });
    return start.task;
  }

  /** Accept every command and record the ones that pass their send checks. */
  function acceptCommands() {
    const sent: string[] = [];
    checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(async (...args) => {
      await runSendBoundary(args, () => void sent.push(args[1].type));
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: String(args[4]),
        accepted: true,
      };
    });
    return sent;
  }

  it("starts the task on its own", async () => {
    const sent = acceptCommands();
    const f = await ciLoopFixture(db, provider);
    await f.hook();
    await f.read();
    await f.route();
    const start = await startOf(f);
    expect(start).toMatchObject({ phase: "plan", requested: false });
    expect(start.coordinators).toHaveLength(1);
    expect(start.task.createdBy).toBe(f.userId);
    await flushBackgroundWork();
    expect(sent.filter((type) => type === "SpawnAgent")).toHaveLength(1);
  });

  it("starts a queued task on the next attempt", async () => {
    acceptCommands();
    const f = await ciLoopFixture(db, provider);
    const task = await queuedStart(f);
    expect(await routedStart.startRoutedTask(db, task.id)).toBe("started");
    const start = await startOf(f);
    expect(start).toMatchObject({ phase: "plan", requested: false });
    expect(start.coordinators).toHaveLength(1);
  });

  it.each(["loop switched off", "repository access revoked"])(
    "cancels a queued start with its %s",
    async (change) => {
      const sent = acceptCommands();
      const f = await ciLoopFixture(db, provider);
      const task = await queuedStart(f);
      if (change === "loop switched off")
        await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, f.loop.id));
      else await f.revoke();
      expect(await routedStart.startRoutedTask(db, task.id)).toBe("skipped");
      expect(await startOf(f)).toMatchObject({
        phase: "setup",
        requested: false,
        coordinators: [],
      });

      const browser = taskRouter.createCaller(viewer(f));
      const ref = { projectId: f.projectId, taskId: task.id };
      const { cardChangeSeq } = await browser.repositorySetup(ref);
      await expect(
        browser.startTask({
          ...ref,
          runtimeId: f.runtimeId,
          expectedCardChangeSeq: cardChangeSeq,
          adapterType: "claude",
          model: "sonnet",
          action: { kind: "start_task", ownerKind: "task", ownerId: null },
          commandId: randomUUID(),
        }),
      ).rejects.toThrow("Forge start authority is no longer available");
      expect(await startOf(f)).toMatchObject({ phase: "setup", coordinators: [] });
      expect(sent).toEqual([]);
    },
  );

  it("holds repository removal until a queued start is cancelled", async () => {
    acceptCommands();
    const f = await ciLoopFixture(db, provider);
    const task = await queuedStart(f);
    expect(task.remoteId).toBeNull();
    const pending = "Finish or cancel the pending Forge assignment before removal.";
    const blockers = () =>
      db.transaction(async (tx) => {
        const remote = required(
          await tx.select().from(projectGitRemotes).where(eq(projectGitRemotes.id, f.remoteId)),
        );
        return remoteWorkBlockers(tx, remote);
      });
    expect(await blockers()).toContain(pending);
    const ref = { accountId: f.accountId, projectId: f.projectId, remoteId: f.remoteId };
    const { status } = await getRemoteForgeAutomationStatus(db, ref, f.userId);
    await disconnectRemoteForgeAutomation(db, { ...ref, expectedEpoch: status.epoch }, f.userId);
    expect(await blockers()).toContain(pending);
    expect(await routedStart.startRoutedTask(db, task.id)).toBe("skipped");
    expect(await blockers()).not.toContain(pending);
  });

  it.each([
    ["other", "loop switched off"],
    ["code", "loop switched off"],
    ["code", "only repository grant removed"],
  ] as const)(
    "never launches a %s task with its %s while its runtime sleeps",
    async (product, change) => {
      const sent = acceptCommands();
      const f = await ciLoopFixture(db, provider, { product });
      const task = await queuedStart(f);
      expect(task.remoteId).toBe(product === "code" ? f.remoteId : null);
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, f.runtimeId));
      expect(await routedStart.startRoutedTask(db, task.id)).toBe("started");
      expect(sent).toEqual([]);
      const started = await startOf(f);
      expect(started.coordinators).toHaveLength(1);
      expect(started.phase).toBe("plan");

      if (change === "loop switched off")
        await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, f.loop.id));
      else await f.revoke();
      await connectTestRuntime(db, f.runtimeId);
      // The refused launch, then every pass that could revive a coordinator with input.
      for (let pass = 0; pass < 3; pass++) {
        await db
          .update(taskEffects)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.state, "pending")));
        await runEffectSweep(db, { kinds: NORMAL_RUNTIME_EFFECT_KINDS });
        await sweepOwnerlessPendingInputs(db, { runtimeId: f.runtimeId });
        await flushBackgroundWork();
      }
      expect(sent).not.toContain("SpawnAgent");
      const refused = await startOf(f);
      expect(refused.task.integrationProvenance?.forgeAssignment?.refused).toBe(true);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, task.id)),
      ).toEqual([]);
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, task.id));
      expect(state).toMatchObject({ phase: "closed", outcome: "error" });
      const launches = await db
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, task.id), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(launches).toEqual([{ state: "dead" }]);
    },
  );

  it.each(["switched off", "subscribed through another connection"])(
    "reads nothing for a loop %s",
    async (state) => {
      const f = await ciLoopFixture(db, provider);
      if (state === "switched off")
        await db.update(projectLoops).set({ enabled: false }).where(eq(projectLoops.id, f.loop.id));
      else
        await db
          .update(projectSubscriptions)
          .set({ connectionKey: `git_pat:${randomUUID()}` })
          .where(eq(projectSubscriptions.loopId, f.loop.id));
      await f.hook();
      await f.read();
      expect(await f.heads()).toEqual([]);
      expect(checks).not.toHaveBeenCalled();
    },
  );

  it("gives the failure to the live task that owns the commit", async () => {
    const f = await ciLoopFixture(db, provider);
    await f.own();
    await f.hook();
    await f.read();
    expect(await f.followUps()).toHaveLength(1);
    expect((await f.head()).dueAt).not.toBeNull();
    await f.route();
    expect(await f.events()).toEqual([]);
    expect(await f.created()).toEqual([]);
  });

  it("restarts for a task that claims the commit during the read", async () => {
    const f = await ciLoopFixture(db, provider);
    checks.mockImplementationOnce(async () => {
      await f.own();
      return failure();
    });
    await f.hook();
    await f.read();
    expect(await f.events()).toEqual([]);
    expect(await f.head()).toMatchObject({ generation: 0 });
    await f.read();
    await f.route();
    expect(await f.followUps()).toHaveLength(1);
    expect(await f.events()).toEqual([]);
    expect(await f.created()).toEqual([]);
  });

  it("stops reading a settled commit", async () => {
    const f = await ciLoopFixture(db, provider);
    await f.hook();
    await f.read();
    let followUps = 0;
    for (;;) {
      const { dueAt, updatedAt } = await f.head();
      if (!dueAt) break;
      expect(dueAt.getTime() - updatedAt.getTime()).toBeLessThanOrEqual(10 * 60_000);
      const { rows } = await db.execute<{ wait: string }>(
        sql`SELECT (due_at-clock_timestamp())::text wait FROM forge_ci_head_states`,
      );
      await f.age(required(rows).wait);
      await f.drain("ci");
      followUps += 1;
    }
    expect(followUps).toBe(provider === "github" ? 5 : 0);
    expect(checks).toHaveBeenCalledTimes(1 + followUps);
    expect(await f.events()).toHaveLength(1);
  });

  it.each(["success", "cancelled"] as const)(
    "announces a %s result once when its branch arrives late",
    async (conclusion) => {
      const f = await ciLoopFixture(db, provider, {
        outcome: conclusion === "success" ? "passed" : conclusion,
      });
      checks.mockResolvedValue(ciInventory(provider, [{ id: 301, conclusion }]));
      await f.hook({ branch: null, job: true, conclusion });
      await f.read();
      await f.hook({ conclusion });
      expect(await f.head()).toMatchObject({ observedBranches: ["main"] });
      await f.read();
      await f.route();
      expect(await f.events()).toMatchObject([{ payload: { branch: null } }]);
      expect(await f.created()).toHaveLength(1);
      expect(checks).toHaveBeenCalledTimes(2);
    },
  );

  it("does not announce a result again after its head expired", async () => {
    const f = await ciLoopFixture(db, provider);
    await f.hook();
    await f.read();
    await f.route();
    expect(await f.receipts()).toHaveLength(1);
    await f.age("25 hours");
    await db
      .update(integrationInbox)
      .set({ createdAt: sql`${integrationInbox.createdAt} - interval '25 hours'` });
    await f.expire();
    expect(await f.heads()).toEqual([]);
    expect(await f.receipts()).toEqual([]);

    await f.hook({ job: true });
    await f.read();
    await f.route();
    expect(await f.head()).toMatchObject({ generation: 1 });
    expect(await f.events()).toHaveLength(1);
    expect(await f.created()).toHaveLength(1);
    expect(details).toHaveBeenCalledOnce();
  });

  it("names no branch while a second branch's webhook is stored but not handed over", async () => {
    const f = await ciLoopFixture(db, provider);
    checks.mockResolvedValue(
      ciInventory(provider, [
        { id: 301, conclusion: "success" },
        { id: 302, conclusion: "failure" },
      ]),
    );
    await f.hook({ conclusion: "success" });
    await f.hook({ id: 302, branch: "release", queued: true });
    await f.read();
    const announced = async () => (await f.events()).map(({ payload }) => payload);
    const verdict = expect.objectContaining({ branch: null, outcome: "failed" }) as object;
    expect(await announced()).toEqual([verdict]);

    await f.drain("facts");
    expect(await f.head()).toMatchObject({ observedBranches: ["main", "release"] });
    await f.read();
    expect(await announced()).toEqual([verdict]);
  });

  it("shows a blocked read in the loop's project and finishes it on Retry", async () => {
    const f = await ciLoopFixture(db, provider);
    checks.mockRejectedValueOnce(new GitProviderError("denied", 403));
    await f.hook();
    await f.read();
    expect(await f.head()).toMatchObject({ retryLastError: "external_cause_blocked", dueAt: null });
    const failures = failuresFor(f);
    const listed = (await failures.listForProject({ projectId: f.projectId })).failures;
    expect(listed).toHaveLength(1);
    // Waiting out a long outage does not lose the failure while its webhook is recent.
    await f.age("25 hours", { demand: false });
    await f.expire();
    await failures.retry({ causeId: required(listed).id });
    await f.drain("ci");
    await f.route();
    expect(await f.created()).toHaveLength(1);
  });

  it("resumes only unfinished reads when access returns", async () => {
    const [settled, owned, waiting] = [head, "b".repeat(40), "c".repeat(40)];
    const f = await ciLoopFixture(db, provider);
    await f.own(owned);
    for (const sha of [settled, owned]) {
      await f.hook({ sha });
      await f.read();
    }
    await f.revoke();
    await f.hook({ sha: waiting });
    await db.update(forgeCiHeadStates).set({ dueAt: null });
    expect(await f.head(waiting)).toMatchObject({ generation: 0, dueAt: null });
    checks.mockClear();

    await f.restore();
    expect((await f.head(settled)).dueAt).toBeNull();
    expect((await f.head(owned)).dueAt).not.toBeNull();
    expect((await f.head(waiting)).dueAt).not.toBeNull();
    await f.drain("ci");
    await f.route();
    expect(await f.head(waiting)).toMatchObject({ generation: 1 });
    expect(checks).toHaveBeenCalledTimes(2);
  });

  it("keeps unfinished work without access until a day after its last webhook", async () => {
    const f = await ciLoopFixture(db, provider);
    await f.hook();
    await f.revoke();
    // The commit can be older than its last webhook.
    await f.age("25 hours", { demand: false });
    await f.expire();
    await f.restore();
    await f.drain("ci");
    await f.route();
    expect(await f.created()).toHaveLength(1);

    await f.hook({ sha: "b".repeat(40) });
    await f.revoke();
    await f.age("24 hours");
    await f.expire();
    expect(await f.heads()).toEqual([]);
  });

  if (provider === "github") {
    it("finds a run GitHub lists after its hook", async () => {
      const f = await ciLoopFixture(db, provider);
      checks.mockResolvedValueOnce(ciInventory(provider, [{ id: 300, conclusion: "success" }]));
      await f.hook();
      await f.read();
      await f.route();
      expect(await f.created()).toEqual([]);
      await f.read();
      await f.route();
      expect(await f.created()).toHaveLength(1);
    });

    it("does not announce a result again through a GitHub App", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook();
      await f.read();
      await f.route();
      expect(await f.created()).toHaveLength(1);

      const app = randomUUID();
      await db.insert(accountIntegrations).values({
        id: app,
        accountId: f.accountId,
        provider: "github_app",
        externalId: "99",
        displayName: "o",
        accessMode: "all_projects",
        config: {
          targetLogin: "o",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: f.userId,
          coverageSyncedAt: new Date().toISOString(),
          capabilities: {
            checkedAt: new Date().toISOString(),
            events: null,
            appPermissions: null,
            permissions: {
              metadata: "read",
              contents: "write",
              workflows: "write",
              pull_requests: "write",
              statuses: "read",
              checks: "read",
              actions: "read",
            },
          },
        },
        coverage: [{ repoId: "123", key: "o/r", fullName: "o/r" }],
        createdBy: f.userId,
      });
      await f.revoke();
      await f.moveTo({ via: "installation", integrationId: app });
      await db.delete(forgeCiHeadStates);
      await f.hook({ job: true }, app);
      await f.read();
      await f.route();
      expect(await f.head()).toMatchObject({
        generation: 1,
        authority: { config: { via: "installation" } },
      });
      expect(await f.events()).toHaveLength(1);
      expect(await f.created()).toHaveLength(1);
      expect(details).toHaveBeenCalledOnce();
    });

    it("drops a follow-up read that waited too long", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook();
      await f.read();
      expect((await f.head()).dueAt).not.toBeNull();
      const unread = "b".repeat(40);
      await f.hook({ sha: unread });
      await f.age("11 minutes");
      checks.mockClear();
      await f.drain("ci");
      expect(checks.mock.calls.map(([input]) => input.sha)).toEqual([unread]);
      expect(await f.head()).toMatchObject({ dueAt: null, inventoryStatus: "failed" });

      await f.hook({ id: 302 });
      await f.read();
      expect(checks).toHaveBeenCalledTimes(2);
    });

    it.each(["its own read", "the read of another commit"])(
      "finishes a late follow-up on Retry after an outage stopped %s",
      async (stopped) => {
        const f = await ciLoopFixture(db, provider);
        checks.mockResolvedValueOnce(ciInventory(provider, [{ id: 300, conclusion: "success" }]));
        await f.hook();
        await f.read();
        const passed = await f.head();
        expect(passed.inventoryStatus).toBe("passed");
        expect(passed.dueAt).not.toBeNull();
        checks.mockRejectedValueOnce(new GitProviderError("denied", 403));
        const other = "b".repeat(40);
        if (stopped !== "its own read") {
          await db
            .update(forgeCiHeadStates)
            .set({ dueAt: sql`clock_timestamp()+interval '1 hour'` });
          await f.hook({ sha: other });
          await f.drain("ci");
          expect(await f.head(other)).toMatchObject({ retryLastError: "external_cause_blocked" });
        }
        await f.read();
        expect(checks).toHaveBeenCalledTimes(2);
        expect(await f.head()).toMatchObject({ retryLastError: "external_cause_blocked" });

        await f.age("11 minutes");
        const failures = failuresFor(f);
        const { failures: listed } = await failures.listForProject({ projectId: f.projectId });
        await failures.retry({ causeId: required(listed).id });
        await f.drain("ci");
        await f.route();
        expect(await f.head()).toMatchObject({ inventoryStatus: "failed", retryLastError: null });
        expect(checks.mock.calls.filter(([input]) => input.sha === head)).toHaveLength(
          stopped === "its own read" ? 3 : 2,
        );
        const announced = (await f.events()).map(({ payload }) => payload);
        expect(announced).toContainEqual(
          expect.objectContaining({ headSha: head, outcome: "failed" }),
        );
      },
    );
  } else {
    it("waits for the pipeline its hook names", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook({ id: 302, conclusion: "success" });
      await f.read();
      expect(await f.head()).toMatchObject({ generation: 0, inventoryStatus: "unknown" });
      expect(await f.events()).toEqual([]);
      expect(details).not.toHaveBeenCalled();
      checks.mockResolvedValue(ciInventory(provider, [{ id: 302, conclusion: "success" }]));
      await f.read();
      await f.route();
      expect(await f.head()).toMatchObject({ generation: 1, inventoryStatus: "passed" });
      expect(await f.created()).toEqual([]);
    });

    it("never announces another pipeline in place of the named one", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook({ id: 302, conclusion: "success" });
      await f.age("11 minutes");
      for (let reads = 0; reads < 3; reads++) {
        await f.read();
        await f.age("1 hour");
      }
      expect(checks).toHaveBeenCalledTimes(3);
      expect(await f.events()).toEqual([]);
      expect(await f.head()).toMatchObject({ generation: 0, observedBranches: ["main"] });
    });

    it("waits for a named pipeline whose webhook is stored but not handed over", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook({ id: 302, job: true });
      await f.hook({ id: 302, conclusion: "success", queued: true });
      await f.read();
      expect(checks).toHaveBeenCalledOnce();
      expect(await f.events()).toEqual([]);
      const waiting = await f.head();
      expect(waiting.generation).toBe(0);
      expect(waiting.dueAt).not.toBeNull();

      checks.mockResolvedValue(ciInventory(provider, [{ id: 302, conclusion: "success" }]));
      await f.drain("facts");
      await f.read();
      await f.route();
      expect(await f.head()).toMatchObject({ generation: 1, inventoryStatus: "passed" });
      expect(await f.created()).toEqual([]);
    });

    it("does not wait for a pipeline it already announced once GitLab stops listing it", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook();
      await f.read();
      checks.mockResolvedValue(ciInventory(provider, [{ id: 302, conclusion: "failure" }]));
      await f.hook({ id: 302 });
      await f.read();
      expect(await f.events()).toHaveLength(2);
      expect((await f.head()).dueAt).toBeNull();
    });

    it.each([
      { name: "tag", hook: { branch: "v1", tag: true } },
      { name: "merge request", hook: { branch: "feature", mr: true } },
    ])("neither waits for a stored $name webhook nor takes its branch", async ({ hook }) => {
      const f = await ciLoopFixture(db, provider);
      await f.hook();
      await f.hook({ ...hook, id: 302, queued: true });
      await f.read();
      expect((await f.events()).map(({ payload }) => payload)).toEqual([
        expect.objectContaining({ branch: "main", outcome: "failed" }),
      ]);
    });

    it("does not wait for a child pipeline, which GitLab never lists", async () => {
      const f = await ciLoopFixture(db, provider);
      await f.hook();
      await f.hook({ id: 302, child: true });
      await f.read();
      await f.route();
      expect(await f.created()).toHaveLength(1);
      expect(await f.head()).toMatchObject({ inventoryStatus: "failed", dueAt: null });
    });

    it.each(["with", "without"])(
      "ignores a tag on the commit, reserved %s its pipeline kind",
      async (kind) => {
        const unflagged = new Proxy(db, {
          get(source, property, receiver): TestDb[keyof TestDb] {
            if (property !== "transaction")
              return Reflect.get(source, property, receiver) as TestDb[keyof TestDb];
            return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
              await source.execute(sql`UPDATE integration_inbox
                SET access_target=access_target #- '{frozen,machine,pipelineKind}'
                WHERE access_target#>>'{frozen,machine,state}'='reserved'`);
              return source.transaction((tx) => body(tx as never));
            };
          },
        });
        const f = await ciLoopFixture(kind === "with" ? db : unflagged, provider);
        await f.hook({ branch: "v1", tag: true });
        expect(await f.heads()).toEqual([]);
        await f.hook({ id: 302 });
        await f.hook({ id: 303, branch: "v2", tag: true });
        checks.mockResolvedValue(failure(302));
        await f.read();
        expect(await f.events()).toMatchObject([{ payload: { branch: "main" } }]);
      },
    );
  }
});

describe("CI artifact upload endpoint", () => {
  let storage: MemoryFileStorage;
  beforeEach(() => {
    storage = new MemoryFileStorage();
    setFileStorageForTests("local", storage);
    vi.stubEnv("RUNTIME_UPLOAD_ORIGIN", "http://runtime-upload.test");
    resetServerEnvCache();
  });
  afterEach(() => {
    setFileStorageForTests("local", null);
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  async function post(
    attemptId: string,
    options: { url?: string; body?: Buffer; length?: string | null; maxBytes?: number } = {},
  ) {
    const url =
      options.url ??
      (await ciArtifactUploadUrl(attemptId, { maxBytes: options.maxBytes ?? 1024, budgetMs: 1 }));
    const body = options.body ?? zip;
    const headers: Record<string, string> = { "x-unc-filename": "ci-artifacts-run-13.zip" };
    if (options.length !== null) headers["content-length"] = options.length ?? String(body.length);
    const response = await postCiArtifactUpload(
      new Request(url, { method: "POST", body, headers, duplex: "half" } as RequestInit),
      { params: Promise.resolve({ attemptId }) },
    );
    return { status: response.status, body: (await response.json()) as object };
  }
  const blobs = () => db.select().from(fileBlobs);

  it("records one admitted write and refuses every other request before storage I/O", async () => {
    const attemptId = randomUUID();
    const url = await ciArtifactUploadUrl(attemptId, { maxBytes: 1024, budgetMs: 1 });
    expect(new URL(url).origin).toBe("http://runtime-upload.test");
    const put = vi.spyOn(storage, "put");

    expect((await post(attemptId, { url: url.replace(/token=[^&]+/, "token=bad") })).status).toBe(
      401,
    );
    expect((await post(randomUUID(), { url })).status).toBe(401);
    expect((await post(attemptId, { maxBytes: zip.length - 1 })).status).toBe(413);
    expect((await post(attemptId, { length: null })).status).toBe(400);
    expect(put).not.toHaveBeenCalled();
    expect(await blobs()).toEqual([]);

    expect(await post(attemptId, { url })).toEqual({
      status: 200,
      body: { sizeBytes: zip.length },
    });
    const blob = await findCiArtifactBlob(db, attemptId);
    expect(blob).toMatchObject({ kind: "upload", state: "pending", sizeBytes: zip.length });
    expect(storage.objects.get(blob?.objectKey ?? "")?.bytes).toEqual(zip);
    expect(storage.objects.get(blob?.objectKey ?? "")?.headers?.contentDisposition).toContain(
      "attachment",
    );

    expect((await post(attemptId, { url })).status).toBe(409);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await blobs()).toHaveLength(1);

    await abandonCiArtifactBlob(db, attemptId);
    expect(await findCiArtifactBlob(db, attemptId)).toBeNull();
    expect(required(await blobs())).toMatchObject({ id: blob?.id, state: "deleting" });
  });

  it("deletes its own object and abandons its blob when storage fails", async () => {
    const attemptId = randomUUID();
    vi.spyOn(storage, "put").mockImplementation((key, body) => {
      storage.objects.set(key, { bytes: zip });
      if (!Buffer.isBuffer(body)) body.destroy();
      return Promise.reject(new Error("storage down"));
    });
    expect((await post(attemptId)).status).toBe(500);
    const blob = required(await blobs());
    expect(blob).toMatchObject({ state: "deleting", dedupeKey: null });
    expect(storage.deletes).toEqual([blob.objectKey]);
    expect(storage.objects.size).toBe(0);
    expect(await findCiArtifactBlob(db, attemptId)).toBeNull();
  });
});
