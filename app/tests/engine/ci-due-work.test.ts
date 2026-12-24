import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postCiArtifactUpload } from "@/app/api/ci-artifact-upload/[attemptId]/route";
import { resetServerEnvCache } from "@/env/server";
import {
  artifacts,
  externalFailureCauses,
  fileBlobs,
  forgeCiHeadStates,
  integrationInbox,
  integrationInboxDeliveries,
  pendingAgentInputs,
  tasks,
  uploads,
} from "@/server/db/schema";
import { gitHubCheckRunSettlement } from "@/server/git/ci-settlement";
import { GitProviderError } from "@/server/git/errors";
import { RuntimeGitProvider } from "@/server/git/provider";
import {
  connectRemoteForgeAutomation,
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
import { readCommitChecksValueSchema } from "@/server/runtime/protocol";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { setFileStorageForTests } from "@/server/storage";
import { MemoryFileStorage } from "@/server/storage/testing";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { forgeAutomationChoices } from "../helpers/forge-routing";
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
