import { storageFailureKey, resetChangedStorageFailures } from "@/server/storage/failure-policy";
import { externalFailureCauses, externalFailureBlockedWork } from "@/server/db/schema";
import { retryExternalFailureCauses } from "../../scripts/external-failure-retry";
import { uploadArtifact, signArtifactUploadToken } from "@/server/engine/artifact-upload";
import {
  ciArtifactUploadUrl,
  findCiArtifactBlob,
  uploadCiArtifacts,
} from "@/server/integrations/forge/ci-artifact-upload";
import JSZip from "jszip";
import { uploadSnapshot } from "@/server/engine/diff-snapshots/store";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { seedWorkingAgentsWithLifecycle } from "../helpers/postgres-task-state";
import {
  registerLegacyPath,
  deleteUploadsWithLegacyRegistration,
} from "@/server/storage/legacy-registration";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  artifacts,
  agents,
  events,
  presentedArtifactFailures,
  diffSnapshots,
  fileBlobs,
  sessionExports,
  storageMaintenance,
  uploads,
} from "@/server/db/schema";
import { setFileStorageForTests } from "@/server/storage";
import {
  abandonBlob,
  lockPendingBlob,
  PENDING_BLOB_TTL_MS,
  publishBlob,
  refreshStagingBlob,
  reserveBlob,
  type FileBlob,
} from "@/server/storage/blobs";
import { WRITE_TIMEOUT_MS } from "@/server/storage/file-storage";
import { LocalFileStorage } from "@/server/storage/local";
import {
  claimBlobDeletes,
  deleteClaimedBlob,
  runStorageMaintenance,
  seedStorageMaintenance,
  STORAGE_BACKLOG_MS,
  STORAGE_DELETE_LIMIT,
  STORAGE_IDLE_MS,
  STORAGE_MAINTENANCE_ID,
  STORAGE_REFERENCE_RECHECK_MS,
  STORAGE_TRANSITION_LIMIT,
  transitionStorageBlobs,
} from "@/server/storage/maintenance";
import { ulid } from "ulid";
import { drizzle } from "drizzle-orm/node-postgres";
import { appRelations } from "@/server/db/schema";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { setTestDb } from "@/server/db/client";
import { getAuth } from "@/server/auth/auth";
import { POST as postSessionExport } from "@/app/api/session-export/[exportId]/route";
import { GET as downloadSessionExport } from "@/app/api/session-export/[exportId]/download/route";
import { signSessionExportToken } from "@/server/engine/session-export";
import { buildEventsOnlyExport } from "@/server/engine/session-export-fallback";
import { maintainSessionExports } from "@/server/engine/session-export-maintenance";
import {
  completeExport,
  EXPORT_CRASH_RELEASE_MS,
  EXPORT_DOWNLOAD_DEADLINE_MS,
  failExport,
  getDownloadableExport,
  getExport,
  registerExport,
  reserveExportBlob,
} from "@/server/engine/session-export-store";
import {
  createSessionExportWaiter,
  setSessionExportWaiterForTests,
} from "@/server/runtime/session-export-waiter";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { resetServerEnvCache } from "@/env/server";
import { transferLocalFiles } from "../../scripts/storage-migrate";
import { seedProjectFixture, insertTaskWithBaselineState } from "../helpers/postgres-task-state";
import { MemoryFileStorage } from "@/server/storage/testing";
import {
  createStorageMaintenanceJob,
  storageMaintenanceColumns,
} from "@/server/scheduler/due-work-jobs";
import { claimDueRows } from "@/server/scheduler/due-work";
import { runTasklessExpiry } from "@/server/scheduler/taskless-expiry";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  instrumentPostgresPool,
  type PostgresSession,
  type PostgresTestDb,
  type PostgresTestEnv,
} from "../helpers/postgres";

const metadata = { size: 4, sha256: createHash("sha256").update("test").digest("hex") };

describePostgres("storage maintenance on independent PostgreSQL sessions", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let worker: PostgresSession;
  let rival: PostgresSession;
  let holder: PostgresSession;
  let storage: MemoryFileStorage;
  let claim: { token: string };
  const workerQueries: string[] = [];
  let measured: PostgresTestDb;
  let trace: ReturnType<typeof instrumentPostgresPool>;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "blob-maintenance", schema: { kind: "app" } });
    [seed, worker, rival, holder] = await Promise.all([
      env.session("seed"),
      env.session("worker", { onQuery: (query) => workerQueries.push(query) }),
      env.session("rival"),
      env.session("holder"),
    ]);
    await Promise.all(
      [seed, worker, rival, holder].map((session) => session.query("SET lock_timeout = '15s'")),
    );
    const measuredPool = env.pool(2);
    trace = instrumentPostgresPool(measuredPool);
    measured = withDispatchCollection(drizzle({ client: measuredPool, relations: appRelations }));
  }, 180_000);

  beforeEach(async () => {
    await seed.db.delete(presentedArtifactFailures);
    await seed.db.delete(diffSnapshots);
    await seed.db.delete(sessionExports);
    await seed.db.delete(uploads);
    await seed.db.delete(artifacts);
    await seed.db.delete(fileBlobs);
    await seed.db.delete(externalFailureCauses);
    await seed.db.delete(storageMaintenance);
    await seedStorageMaintenance(seed.db);
    claim = { token: randomUUID() };
    await seed.db
      .update(storageMaintenance)
      .set({ claimToken: claim.token, claimUntil: sql`clock_timestamp() + interval '10 minutes'` })
      .where(eq(storageMaintenance.id, STORAGE_MAINTENANCE_ID));
    storage = new MemoryFileStorage();
    setSessionExportWaiterForTests(createSessionExportWaiter());
    setFileStorageForTests("local", storage);
    workerQueries.length = 0;
  });

  afterEach(() => {
    setFileStorageForTests("local", null);
    setFileStorageForTests("s3", null);
    vi.restoreAllMocks();
    vi.useRealTimers();
    setTestDb(null);
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  afterAll(async () => {
    await env.destroy();
  });

  it("serializes snapshot uploads and keeps the highest sequence with a referenced live blob", async () => {
    const fixture = await seedProjectFixture(seed);
    const taskId = await insertTaskWithBaselineState(seed, fixture, { number: 1 });
    const runtime = await createTestRuntime(seed.db, {
      accountId: fixture.accountId,
    });
    const [agent] = await seedWorkingAgentsWithLifecycle(seed, {
      taskId,
      runtimeId: runtime.runtimeId,
      roleId: fixture.roleId,
      count: 1,
      pidBase: 100,
      namePrefix: "snapshot-upload",
    });
    if (!agent) throw new Error("Missing agent");
    const identity = agent;
    async function request(seq: number) {
      const zip = new JSZip();
      zip.file(
        "manifest.json",
        JSON.stringify({
          version: 1,
          scope: "uncommitted",
          commitSha: null,
          base: null,
          head: null,
          baseRef: null,
          uncommittedIncluded: true,
          capturedAt: new Date().toISOString(),
          contentHash: createHash("sha256").update(String(seq)).digest("hex"),
          filesOmitted: 0,
          files: [],
        }),
      );
      const body = await zip.generateAsync({ type: "nodebuffer" });
      return new Request("http://localhost/api/runtime/diff-snapshots", {
        method: "POST",
        headers: {
          authorization: `Bearer ${runtime.apiKey}`,
          "x-unc-runtime-id": runtime.runtimeId,
          "x-unc-agent-id": String(identity.id),
          "x-unc-execution-generation": String(identity.executionGeneration),
          "x-unc-spawn-incarnation-id": identity.spawnIncarnationId,
          "x-unc-snapshot-seq": String(seq),
          "content-type": "application/zip",
          "content-length": String(body.length),
        },
        body: new Uint8Array(body),
      });
    }
    await Promise.all([
      uploadSnapshot(worker.db, await request(8)),
      uploadSnapshot(rival.db, await request(9)),
    ]);
    const current = await seed.db
      .select()
      .from(diffSnapshots)
      .where(sql`${diffSnapshots.taskId} = ${taskId} AND ${diffSnapshots.supersededAt} IS NULL`);
    expect(current).toHaveLength(1);
    expect(current[0]?.seq).toBe(9);
    await holder.query("BEGIN");
    await holder.query(
      "UPDATE agents SET execution_generation = execution_generation + 1 WHERE id = $1",
      [identity.id],
    );
    const replacing = uploadSnapshot(worker.db, await request(10));
    const settled = Promise.allSettled([replacing]);
    try {
      await env.waitUntilBlocked(worker, { operation: replacing });
    } finally {
      await holder.query("COMMIT");
    }
    expect((await settled)[0]).toMatchObject({ status: "rejected", reason: { status: 409 } });
    const preserved = await seed.db
      .select()
      .from(diffSnapshots)
      .where(sql`${diffSnapshots.taskId} = ${taskId} AND ${diffSnapshots.supersededAt} IS NULL`);
    expect(preserved[0]?.seq).toBe(9);

    await seed.db.update(fileBlobs).set({ createdAt: sql`clock_timestamp() - interval '1 hour'` });
    await transitionStorageBlobs(seed.db, claim);
    const [live] = await seed.db
      .select()
      .from(fileBlobs)
      .where(eq(fileBlobs.id, current[0]?.blobId ?? ""));
    expect(live?.state).toBe("live");
    await seed.db
      .update(diffSnapshots)
      .set({ supersededAt: sql`clock_timestamp() - interval '11 minutes'` })
      .where(eq(diffSnapshots.taskId, taskId));
    await transitionStorageBlobs(seed.db, claim);
    expect(
      await seed.db.select().from(diffSnapshots).where(eq(diffSnapshots.taskId, taskId)),
    ).toHaveLength(0);
  });

  it("publishes concurrent artifact uploads once, fences a post-I/O replacement, and prunes failures", async () => {
    const fixture = await seedProjectFixture(seed);
    const taskId = await insertTaskWithBaselineState(seed, fixture, { number: 1 });
    const runtime = await createTestRuntime(seed.db, {
      accountId: fixture.accountId,
    });
    const [agent] = await seedWorkingAgentsWithLifecycle(seed, {
      taskId,
      runtimeId: runtime.runtimeId,
      roleId: fixture.roleId,
      count: 1,
      pidBase: 200,
      namePrefix: "artifact-upload",
    });
    if (!agent) throw new Error("Missing agent");
    const identity = agent;
    const presentId = ulid();
    async function request(id: string) {
      const token = await signArtifactUploadToken(id, {
        agentId: identity.id,
        taskId,
        title: "Report",
        executionGeneration: identity.executionGeneration,
        spawnIncarnationId: identity.spawnIncarnationId,
        maxBytes: 1073741824,
      });
      return new Request(
        `http://localhost/api/artifact-upload/${id}?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          body: "test",
          headers: {
            "content-length": "4",
            "x-unc-filename": "report.txt",
            "x-unc-mime-type": "text/plain",
          },
        },
      );
    }
    const realPut = storage.put.bind(storage);
    const staged = barrier(),
      release = barrier();
    let written = 0;
    const put = vi.spyOn(storage, "put").mockImplementation(async (...args) => {
      const stored = await realPut(...args);
      if (++written === 2) staged.release();
      await release.wait;
      return stored;
    });
    const uploads = Promise.all([
      uploadArtifact(worker.db, await request(presentId), presentId),
      uploadArtifact(rival.db, await request(presentId), presentId),
    ]);
    const settled = Promise.allSettled([uploads]);
    try {
      await Promise.race([
        staged.wait,
        uploads.then(() => {
          throw new Error("Upload settled before publication gate");
        }),
      ]);
    } finally {
      release.release();
    }
    expect((await settled)[0].status).toBe("fulfilled");
    const results = await uploads;
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(results[0].id).toBe(results[1].id);
    expect(
      await seed.db.select().from(artifacts).where(eq(artifacts.presentId, presentId)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(events)
        .where(sql`${events.taskId} = ${taskId} AND ${events.eventType} = 'ArtifactCreated'`),
    ).toHaveLength(1);
    put.mockImplementation(async (...args) => {
      const stored = await realPut(...args);
      await seed.db
        .update(agents)
        .set({ executionGeneration: identity.executionGeneration + 1 })
        .where(eq(agents.id, identity.id));
      return stored;
    });
    const replacedId = ulid();
    await expect(
      uploadArtifact(worker.db, await request(replacedId), replacedId),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      await seed.db.select().from(artifacts).where(eq(artifacts.presentId, replacedId)),
    ).toHaveLength(0);
    const old = ulid(),
      fresh = ulid();
    await seed.db.insert(presentedArtifactFailures).values([
      {
        presentId: old,
        taskId,
        agentId: identity.id,
        error: "Old failure",
        createdAt: sql`clock_timestamp() - interval '2 days'`,
      },
      { presentId: fresh, taskId, agentId: identity.id, error: "Fresh failure" },
    ]);
    await transitionStorageBlobs(seed.db, claim);
    expect(
      (await seed.db.select().from(presentedArtifactFailures)).map((row) => row.presentId),
    ).toEqual([fresh]);
  });

  async function pending(
    kind: "upload" | "slack-staging" = "upload",
    backend: "local" | "s3" = "local",
  ) {
    const id = randomUUID();
    const blob = await reserveBlob(seed.db, {
      backend,
      kind,
      key: `${kind}/${id}`,
      dedupeKey: kind === "slack-staging" ? id : undefined,
    });
    await storage.put(blob.objectKey, Buffer.from("test"), { contentLength: 4 });
    return blob;
  }

  async function deleting(backend: "local" | "s3" = "local") {
    const blob = await pending("upload", backend);
    await abandonBlob(seed.db, blob.id);
    return blob;
  }

  async function state(id: string) {
    const [row] = await env.readCommitted<{
      state: string;
      lease_token: string | null;
      attempts: number;
      last_error: string | null;
    }>(`SELECT state, lease_token, attempts, last_error FROM file_blobs WHERE id = $1`, [id]);
    return row;
  }

  async function retryDeadline(id: string, failedAfter: string) {
    const [retry] = await seed.query<{ before: string; at: string; scheduled: boolean }>(
      `SELECT (next_attempt_at - interval '1 millisecond')::text AS before,
         next_attempt_at::text AS at,
         next_attempt_at >= $2::timestamptz + interval '1 second'
           AND next_attempt_at <= clock_timestamp() + interval '1 second' AS scheduled
       FROM file_blobs WHERE id = $1`,
      [id, failedAfter],
    );
    if (!retry) throw new Error("Missing retry deadline");
    expect(retry.scheduled).toBe(true);
    return retry;
  }

  async function deletionEvidence(id: string) {
    return env.readCommitted(
      `SELECT state, next_attempt_at::text, lease_token, lease_expires_at::text,
        clock_timestamp()::text AS observed_at,
        next_attempt_at <= clock_timestamp() AS due,
        (SELECT count(*) FROM uploads WHERE blob_id = file_blobs.id) AS uploads,
        (SELECT count(*) FROM artifacts WHERE blob_id = file_blobs.id) AS artifacts,
        (SELECT count(*) FROM session_exports WHERE blob_id = file_blobs.id) AS exports
       FROM file_blobs WHERE id = $1`,
      [id],
    );
  }

  function one(rows: FileBlob[]): FileBlob {
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("Expected one claimed blob");
    return row;
  }

  /** The set-based reference statement: conditional deletion plus check stamp, one per batch. */
  function blobUpdates() {
    return workerQueries.filter((query) =>
      query.startsWith('WITH removed AS (update "file_blobs"'),
    );
  }

  async function timedClaim() {
    const now = new Date();
    await seed.db.update(storageMaintenance).set({
      claimUntil: new Date(now.getTime() + 4 * STORAGE_REFERENCE_RECHECK_MS),
    });
    return { ...claim, now };
  }

  it("drains reference backlog, writes nothing while recent, and rechecks at the interval", async () => {
    const clock = await timedClaim();
    const task = await scaffoldTask(seed.db, { withWorker: false });
    const ids = Array.from({ length: STORAGE_TRANSITION_LIMIT + 1 }, () => randomUUID());
    await seed.db.insert(fileBlobs).values(
      ids.map((id) => ({
        id,
        backend: "local" as const,
        kind: "upload" as const,
        objectKey: `uploads/${id}`,
        state: "live" as const,
        createdAt: new Date(clock.now.getTime() - 60 * 60 * 1000),
      })),
    );
    await seed.db.insert(uploads).values(
      ids.map((id) => ({
        id: randomUUID(),
        blobId: id,
        projectId: task.projectId,
        taskId: task.taskId,
        uploadedBy: task.userId,
        filename: "retained.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
      })),
    );

    expect(await runStorageMaintenance(worker.db, clock)).toEqual(
      new Date(clock.now.getTime() + STORAGE_BACKLOG_MS),
    );
    expect(blobUpdates()).toHaveLength(1);
    workerQueries.length = 0;
    expect(await runStorageMaintenance(worker.db, clock)).toEqual(
      new Date(clock.now.getTime() + STORAGE_IDLE_MS),
    );
    expect(blobUpdates()).toHaveLength(1);
    const checked = await seed.db.select().from(fileBlobs);
    expect(checked.every((blob) => blob.state === "live")).toBe(true);
    expect(
      checked.every((blob) => blob.referenceCheckedAt?.getTime() === clock.now.getTime()),
    ).toBe(true);

    for (const elapsed of [0, STORAGE_BACKLOG_MS, STORAGE_REFERENCE_RECHECK_MS - 1]) {
      workerQueries.length = 0;
      const now = new Date(clock.now.getTime() + elapsed);
      expect(await transitionStorageBlobs(worker.db, { ...clock, now })).toMatchObject({
        references: 0,
        pending: 0,
        staging: 0,
      });
      expect(blobUpdates()).toEqual([]);
      expect(await runStorageMaintenance(worker.db, { ...clock, now })).toEqual(
        new Date(now.getTime() + STORAGE_IDLE_MS),
      );
      expect(blobUpdates()).toEqual([]);
      expect(await seed.db.select().from(fileBlobs)).toEqual(checked);
    }

    workerQueries.length = 0;
    const due = new Date(clock.now.getTime() + STORAGE_REFERENCE_RECHECK_MS);
    expect(await transitionStorageBlobs(worker.db, { ...clock, now: due })).toMatchObject({
      references: STORAGE_TRANSITION_LIMIT,
    });
    expect(blobUpdates()).toHaveLength(1);
    expect(blobUpdates()[0]).toContain('set "dedupe_key"');
    expect(blobUpdates()[0]).toContain('set "reference_checked_at"');
    const rechecked = await seed.db.select().from(fileBlobs);
    expect(
      rechecked.filter((blob) => blob.referenceCheckedAt?.getTime() === due.getTime()),
    ).toHaveLength(STORAGE_TRANSITION_LIMIT);
    expect(rechecked.every((blob) => blob.state === "live")).toBe(true);
  });

  it("preserves creation grace and reclaims an orphan when its reference check becomes due", async () => {
    const clock = await timedClaim();
    const blob = await pending();
    await seed.db.transaction((tx) => publishBlob(tx, blob.id, metadata));
    await seed.db.update(fileBlobs).set({ createdAt: new Date(clock.now.getTime() - 60_000) });
    expect((await transitionStorageBlobs(worker.db, clock)).references).toBe(1);
    expect((await state(blob.id))?.state).toBe("live");
    workerQueries.length = 0;
    expect(
      (
        await transitionStorageBlobs(worker.db, {
          ...clock,
          now: new Date(clock.now.getTime() + STORAGE_REFERENCE_RECHECK_MS - 1),
        })
      ).references,
    ).toBe(0);
    expect(blobUpdates()).toEqual([]);
    expect(
      (
        await transitionStorageBlobs(worker.db, {
          ...clock,
          now: new Date(clock.now.getTime() + STORAGE_REFERENCE_RECHECK_MS),
        })
      ).references,
    ).toBe(1);
    expect((await state(blob.id))?.state).toBe("deleting");
    expect(blobUpdates()).toHaveLength(1);
    expect(blobUpdates()[0]).toContain('set "dedupe_key"');
  });

  it("admits one CI artifact writer per attempt and keeps published bytes against late rivals", async () => {
    const attemptId = randomUUID();
    const url = await ciArtifactUploadUrl(attemptId, { maxBytes: 1024, budgetMs: 60_000 });
    const request = (body: string) =>
      new Request(url, {
        method: "POST",
        body,
        headers: {
          "content-length": String(Buffer.byteLength(body)),
          "x-unc-filename": "ci-artifacts-run-13.zip",
        },
      });
    const realPut = storage.put.bind(storage);
    const writing = barrier(),
      release = barrier();
    const put = vi.spyOn(storage, "put").mockImplementation(async (...args) => {
      writing.release();
      await release.wait;
      return realPut(...args);
    });
    const winner = uploadCiArtifacts(worker.db, request("winner"), attemptId);
    const settled = Promise.allSettled([winner]);
    await Promise.race([
      writing.wait,
      settled.then(() => {
        throw new Error("Winner settled before its storage write");
      }),
    ]);
    await expect(uploadCiArtifacts(rival.db, request("rival!"), attemptId)).rejects.toMatchObject({
      status: 409,
    });
    expect(put).toHaveBeenCalledTimes(1);
    release.release();
    expect(await winner).toEqual({ sizeBytes: 6 });

    const pending = await findCiArtifactBlob(seed.db, attemptId);
    if (!pending) throw new Error("Missing admitted blob");
    const digest = createHash("sha256").update("winner").digest("hex");
    expect(pending).toMatchObject({ sizeBytes: 6, sha256: digest });
    await seed.db.transaction((tx) => publishBlob(tx, pending.id));
    await expect(uploadCiArtifacts(rival.db, request("late!!"), attemptId)).rejects.toMatchObject({
      status: 409,
    });
    expect(put).toHaveBeenCalledTimes(1);
    const [live] = await seed.db.select().from(fileBlobs);
    expect(live).toMatchObject({ id: pending.id, state: "live", sizeBytes: 6, sha256: digest });
    expect(storage.objects.get(pending.objectKey)?.bytes.toString()).toBe("winner");
    expect(await seed.db.select().from(fileBlobs)).toHaveLength(1);
  });

  it("expires pending and staging blobs independently of recent reference checks", async () => {
    const clock = await timedClaim();
    const recent = await pending();
    const expiredPending = await pending();
    const staging = await pending("slack-staging");
    await seed.db.transaction(async (tx) => {
      await publishBlob(tx, recent.id, metadata);
      await publishBlob(tx, staging.id, metadata);
    });
    await seed.db.update(fileBlobs).set({ referenceCheckedAt: clock.now });
    const referenced = await pending("slack-staging");
    await seed.db.transaction((tx) => publishBlob(tx, referenced.id, metadata));
    const task = await scaffoldTask(seed.db, { withWorker: false });
    await seed.db.insert(uploads).values({
      id: randomUUID(),
      projectId: task.projectId,
      taskId: task.taskId,
      filename: "staged.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      blobId: referenced.id,
    });
    for (const id of [expiredPending.id, staging.id, referenced.id]) {
      await seed.db.update(fileBlobs).set({ expiresAt: clock.now }).where(eq(fileBlobs.id, id));
    }
    workerQueries.length = 0;
    expect(await transitionStorageBlobs(worker.db, clock)).toMatchObject({
      references: 0,
      pending: 1,
      staging: 2,
    });
    expect((await state(recent.id))?.state).toBe("live");
    expect((await state(expiredPending.id))?.state).toBe("deleting");
    expect((await state(staging.id))?.state).toBe("deleting");
    const [adopted] = await env.readCommitted<{
      state: string;
      kind: string;
      expires_at: Date | null;
      dedupe_key: string | null;
    }>(`SELECT state, kind, expires_at, dedupe_key FROM file_blobs WHERE id = $1`, [referenced.id]);
    expect(adopted).toEqual({ state: "live", kind: "upload", expires_at: null, dedupe_key: null });
    // The reference check runs in its own statement after the candidate locks, so its
    // snapshot sees references that linkers committed under the blob lock.
    const lockAt = workerQueries.findIndex(
      (query) => query.startsWith("WITH pending AS") && query.includes("= 'slack-staging'"),
    );
    const settleAt = workerQueries.findIndex((query) =>
      query.startsWith('WITH reclaimed AS (update "file_blobs"'),
    );
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(workerQueries[lockAt]).not.toContain("integration_delivery_attachments");
    expect(settleAt).toBeGreaterThan(lockAt);
    expect(workerQueries[settleAt]).toContain("integration_delivery_attachments");
  });

  it("skips a staging blob whose linker holds the lock, then adopts it after the link commits", async () => {
    const clock = await timedClaim();
    const blob = await pending("slack-staging");
    await seed.db.transaction((tx) => publishBlob(tx, blob.id, metadata));
    await seed.db.update(fileBlobs).set({ expiresAt: clock.now }).where(eq(fileBlobs.id, blob.id));
    const task = await scaffoldTask(seed.db, { withWorker: false });
    const linked = barrier(),
      release = barrier();
    const linking = holder.db.transaction(async (tx) => {
      await tx.select().from(fileBlobs).where(eq(fileBlobs.id, blob.id)).for("share");
      await tx.insert(uploads).values({
        id: randomUUID(),
        projectId: task.projectId,
        taskId: task.taskId,
        filename: "staged.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        blobId: blob.id,
      });
      linked.release();
      await release.wait;
    });
    await linked.wait;
    try {
      expect((await transitionStorageBlobs(worker.db, clock)).staging).toBe(0);
      await env.assertNotBlocked(worker);
      expect((await state(blob.id))?.state).toBe("live");
    } finally {
      release.release();
      await linking;
    }
    expect((await transitionStorageBlobs(worker.db, clock)).staging).toBe(1);
    const [row] = await env.readCommitted<{ state: string; kind: string }>(
      `SELECT state, kind FROM file_blobs WHERE id = $1`,
      [blob.id],
    );
    expect(row).toEqual({ state: "live", kind: "upload" });
  });

  it("gives one singleton maintenance lease to two scheduler replicas", async () => {
    await seed.db.update(storageMaintenance).set({ claimToken: null, claimUntil: null });
    const a = createStorageMaintenanceJob(worker.db);
    const b = createStorageMaintenanceJob(rival.db);
    const [left, right] = await Promise.all([
      a.claim(worker.db, { limit: 1 }),
      b.claim(rival.db, { limit: 1 }),
    ]);
    expect(left.length + right.length).toBe(1);
    const rows = await env.readCommitted<{ claim_token: string }>(
      "SELECT claim_token FROM storage_maintenance WHERE id = 'files'",
    );
    expect(rows[0]?.claim_token).toBeTruthy();
  });

  it("claims a singleton seeded earlier in the claim's millisecond", async () => {
    // One transaction pins now(): the claim clock is its millisecond-truncated
    // start, so a seed stamped later in that millisecond must still be due.
    await worker.db.transaction(async (tx) => {
      await tx.delete(storageMaintenance);
      await seedStorageMaintenance(tx);
      expect(await claimDueRows(tx, { ...storageMaintenanceColumns, limit: 1 })).toHaveLength(1);
    });
  });

  it("bases the next due time and delete retry on the database clock", async () => {
    const blob = await deleting();
    const [before] = await seed.query<{ at: string }>(
      "SELECT date_trunc('milliseconds', clock_timestamp())::text AS at",
    );
    if (!before) throw new Error("Missing database clock");
    const dayMs = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + dayMs });
    vi.spyOn(storage, "delete").mockRejectedValueOnce(new Error("delete failed"));
    const next = await runStorageMaintenance(worker.db, claim);
    vi.useRealTimers();
    const [after] = await seed.query<{ at: string }>(
      "SELECT date_trunc('milliseconds', clock_timestamp())::text AS at",
    );
    if (!after) throw new Error("Missing database clock");
    expect(next.getTime()).toBeGreaterThanOrEqual(new Date(before.at).getTime() + STORAGE_IDLE_MS);
    expect(next.getTime()).toBeLessThanOrEqual(new Date(after.at).getTime() + STORAGE_IDLE_MS);
    const [retry] = await seed.query<{ next_attempt_at: Date }>(
      "SELECT next_attempt_at FROM file_blobs WHERE id = $1",
      [blob.id],
    );
    const retryAt = retry?.next_attempt_at.getTime() ?? 0;
    expect(retryAt).toBeGreaterThanOrEqual(new Date(before.at).getTime() + 1000);
    expect(retryAt).toBeLessThanOrEqual(new Date(after.at).getTime() + 1000);
  });

  it("serializes concurrent legacy registration and deletion for a shared physical key", async () => {
    vi.stubEnv("UPLOADS_DIR", "/tmp/unc-shared-legacy");
    resetServerEnvCache();
    const s = await scaffoldTask(seed.db, { withWorker: false });
    const storedPath = "/tmp/unc-shared-legacy/shared.txt";
    const id = randomUUID();
    await seed.db.insert(uploads).values({
      id,
      projectId: s.projectId,
      taskId: s.taskId,
      uploadedBy: s.userId,
      filename: "shared.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      storedPath,
    });
    // Both sessions start from a legacy locator. The first transaction publishes
    // the registration; the delete queues on its unique physical-key owner.
    const entered = barrier();
    const release = barrier();
    const registering = worker.db.transaction(async (tx) => {
      expect(await registerLegacyPath(tx, storedPath, "upload")).toBe("registered");
      entered.release();
      await release.wait;
    });
    await entered.wait;
    let deleting: Promise<void> | undefined;
    try {
      deleting = rival.db.transaction(async (tx) => {
        await deleteUploadsWithLegacyRegistration(tx, eq(uploads.id, id));
      });
      await env.waitUntilBlocked(rival);
      expect(await env.readCommitted("SELECT id FROM file_blobs")).toEqual([]);
      expect(await env.readCommitted("SELECT id FROM uploads WHERE id = $1", [id])).toHaveLength(1);
    } finally {
      release.release();
      await registering;
      await deleting;
    }
    expect(await seed.db.select().from(uploads).where(eq(uploads.id, id))).toHaveLength(0);
    const [blob] = await seed.db.select().from(fileBlobs);
    expect(blob).toMatchObject({ state: "live", backend: "local", objectKey: "shared.txt" });
    if (!blob) throw new Error("Legacy cleanup owner disappeared");
    await seed.query(
      "UPDATE file_blobs SET created_at = clock_timestamp() - interval '1 hour' WHERE id = $1",
      [blob.id],
    );
    const transitions = await transitionStorageBlobs(worker.db, claim);
    const transitioned = await deletionEvidence(blob.id);
    expect(transitions, JSON.stringify(transitioned)).toMatchObject({ references: 1 });
    expect(transitioned, JSON.stringify(transitioned)).toMatchObject([{ state: "deleting" }]);
    const claimedRows = await claimBlobDeletes(worker.db, claim);
    expect(
      claimedRows.map((row) => row.id),
      JSON.stringify(await deletionEvidence(blob.id)),
    ).toEqual([blob.id]);
    const claimed = one(claimedRows);
    expect(await deleteClaimedBlob(worker.db, claimed)).toBe(true);
    expect(await seed.db.select().from(fileBlobs)).toHaveLength(0);
  });

  it("batched maintenance registration takes shared keys in sorted order behind a sequential registrant", async () => {
    vi.stubEnv("UPLOADS_DIR", "/tmp/unc-ordered-legacy");
    resetServerEnvCache();
    const s = await scaffoldTask(seed.db, { withWorker: false });
    const paths = ["/tmp/unc-ordered-legacy/a.txt", "/tmp/unc-ordered-legacy/b.txt"];
    await seed.db.insert(uploads).values(
      paths.map((storedPath) => ({
        id: randomUUID(),
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: path.basename(storedPath),
        mimeType: "text/plain",
        sizeBytes: 4,
        storedPath,
      })),
    );
    // Key a is a committed blob, so an insert alone would not wait on it. The holder
    // row-locks a; maintenance must queue on a before it reserves b, or the holder's
    // next path would deadlock against the batch.
    await seed.db.insert(fileBlobs).values({
      id: randomUUID(),
      backend: "local",
      kind: "upload",
      objectKey: "a.txt",
      state: "live",
    });
    const ownsA = barrier();
    const takeB = barrier();
    const holding = holder.db.transaction(async (tx) => {
      expect(await registerLegacyPath(tx, paths[0] ?? "", "upload")).toBe("existing");
      ownsA.release();
      await takeB.wait;
      expect(await registerLegacyPath(tx, paths[1] ?? "", "upload")).toBe("registered");
    });
    await ownsA.wait;
    const maintaining = runStorageMaintenance(worker.db, claim);
    const settled = Promise.allSettled([holding, maintaining]);
    try {
      await env.waitUntilBlocked(worker, { operation: maintaining });
    } finally {
      takeB.release();
    }
    const [held, maintained] = await settled;
    expect(held.status).toBe("fulfilled");
    expect(maintained.status).toBe("fulfilled");
    const blobs = await env.readCommitted<{ object_key: string; state: string }>(
      "SELECT object_key, state FROM file_blobs ORDER BY object_key",
    );
    expect(blobs).toEqual([
      { object_key: "a.txt", state: "live" },
      { object_key: "b.txt", state: "live" },
    ]);
    expect(await env.readCommitted("SELECT id FROM uploads WHERE blob_id IS NULL")).toEqual([]);
  });

  it.each([3, 1000])(
    "claims a transitioned blob after a %i ms backward clock step",
    async (stepMs) => {
      const blob = await pending();
      await seed.db.transaction((tx) => publishBlob(tx, blob.id, metadata));
      await seed.query(
        "UPDATE file_blobs SET created_at = clock_timestamp() - interval '1 hour' WHERE id = $1",
        [blob.id],
      );
      const [clock] = await seed.query<{ at: string }>(
        "SELECT date_trunc('milliseconds', clock_timestamp())::text AS at",
      );
      if (!clock) throw new Error("Missing test clock");
      const transitionedAt = new Date(clock.at);
      expect(
        await transitionStorageBlobs(worker.db, { ...claim, now: transitionedAt }),
      ).toMatchObject({ references: 1 });
      expect(await state(blob.id)).toMatchObject({ state: "deleting", attempts: 0 });
      const [deadline] = await seed.query<{ margin_ms: number }>(
        `SELECT (extract(epoch FROM ($2::timestamptz - next_attempt_at)) * 1000)::int AS margin_ms
         FROM file_blobs WHERE id = $1`,
        [blob.id, transitionedAt],
      );
      const claimed = await claimBlobDeletes(worker.db, {
        ...claim,
        now: new Date(transitionedAt.getTime() - stepMs),
      });
      expect(
        claimed.map((row) => row.id),
        JSON.stringify(await deletionEvidence(blob.id)),
      ).toEqual([blob.id]);
      expect(deadline?.margin_ms).toBe(1000);
      // The active per-blob lease still fences a second claimer at the earlier clock.
      expect(
        await claimBlobDeletes(rival.db, {
          ...claim,
          now: new Date(transitionedAt.getTime() - stepMs),
        }),
      ).toEqual([]);
      expect(await deleteClaimedBlob(worker.db, one(claimed))).toBe(true);
    },
  );

  it("backdates a DB-clock abandonment without advancing retry eligibility", async () => {
    const blob = await pending();
    const [clock] = await seed.query<{ at: string }>(
      "SELECT date_trunc('milliseconds', clock_timestamp())::text AS at",
    );
    if (!clock) throw new Error("Missing deletion clock");
    const abandonedAt = new Date(clock.at);
    // Only this transaction resolves clock_timestamp through the fixed test clock.
    // Other sessions and lease checks retain the real database clock.
    await seed.db.transaction(async (tx) => {
      await tx.execute(sql`CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz
        LANGUAGE sql AS $$ SELECT current_setting('unc.test_clock')::timestamptz $$`);
      await tx.execute(sql`SET LOCAL search_path = public, pg_catalog`);
      await tx.execute(
        sql`SELECT set_config('unc.test_clock', ${abandonedAt.toISOString()}, true)`,
      );
      await abandonBlob(tx, blob.id);
      await tx.execute(sql`DROP FUNCTION public.clock_timestamp()`);
    });
    const [stored] = await seed.db.select().from(fileBlobs).where(eq(fileBlobs.id, blob.id));
    const claimed = one(
      await claimBlobDeletes(worker.db, {
        ...claim,
        now: new Date(abandonedAt.getTime() - 3),
      }),
    );
    expect(stored?.nextAttemptAt?.getTime()).toBe(abandonedAt.getTime() - 1000);
    const failure = new Error("delete failed");
    vi.spyOn(storage, "delete").mockRejectedValueOnce(failure);
    expect(await deleteClaimedBlob(worker.db, claimed)).toBe(false);
    expect(await state(blob.id)).toMatchObject({
      attempts: 1,
      lease_token: null,
    });
    const retry = await retryDeadline(blob.id, clock.at);
    expect(await claimBlobDeletes(rival.db, { ...claim, now: new Date(retry.before) })).toEqual([]);
    expect(
      (await claimBlobDeletes(rival.db, { ...claim, now: new Date(retry.at) })).map(
        (row) => row.id,
      ),
    ).toEqual([blob.id]);
  });

  it("bounds delete claims and gives concurrent claimers disjoint immutable keys", async () => {
    const ids = Array.from({ length: STORAGE_DELETE_LIMIT + 1 }, () => randomUUID());
    await seed.db.insert(fileBlobs).values(
      ids.map((id) => ({
        id,
        backend: "local" as const,
        kind: "upload" as const,
        objectKey: `uploads/${id}`,
        state: "deleting" as const,
        nextAttemptAt: sql`clock_timestamp() - interval '1 second'`,
      })),
    );
    const batches = await Promise.all([
      claimBlobDeletes(worker.db, claim),
      claimBlobDeletes(rival.db, claim),
    ]);
    expect(batches.every((batch) => batch.length <= STORAGE_DELETE_LIMIT)).toBe(true);
    const all = batches.flat();
    expect(all).toHaveLength(ids.length);
    expect(new Set(all.map((row) => row.id))).toEqual(new Set(ids));
    expect(new Set(all.map((row) => row.leaseToken)).size).toBe(2);
    expect(await claimBlobDeletes(seed.db, claim)).toEqual([]);
    const rows = await env.readCommitted<{ id: string; lease_token: string; active: boolean }>(
      "SELECT id, lease_token, lease_expires_at > clock_timestamp() AS active FROM file_blobs",
    );
    expect(rows.every((row) => row.active && row.lease_token)).toBe(true);
  });

  it("bounds a delete claim when the planner favors nested-loop rescans", async () => {
    const ids = Array.from({ length: STORAGE_DELETE_LIMIT + 1 }, () => randomUUID());
    await seed.db.insert(fileBlobs).values(
      ids.map((id) => ({
        id,
        backend: "local" as const,
        kind: "upload" as const,
        objectKey: `uploads/${id}`,
        state: "deleting" as const,
        nextAttemptAt: sql`clock_timestamp() - interval '1 second'`,
      })),
    );
    await seed.query("ANALYZE file_blobs");
    const transaction: PostgresTestDb["transaction"] = (body, config) =>
      worker.db.transaction(async (tx) => {
        // A locking LIMIT inside a semi-join is not a statement-wide bound
        // when PostgreSQL can rescan it for each outer row.
        await tx.execute(sql`SET LOCAL enable_hashjoin = off`);
        await tx.execute(sql`SET LOCAL enable_mergejoin = off`);
        await tx.execute(sql`SET LOCAL enable_material = off`);
        await tx.execute(sql`SET LOCAL enable_hashagg = off`);
        await tx.execute(sql`SET LOCAL enable_sort = off`);
        return body(tx);
      }, config);
    const nestedLoops = new Proxy(worker.db, {
      get(source, property, receiver): PostgresTestDb[keyof PostgresTestDb] {
        return property === "transaction"
          ? transaction
          : (Reflect.get(source, property, receiver) as PostgresTestDb[keyof PostgresTestDb]);
      },
    });

    const first = await claimBlobDeletes(nestedLoops, claim);
    expect(first).toHaveLength(STORAGE_DELETE_LIMIT);
    const last = await claimBlobDeletes(rival.db, claim);
    expect(last).toHaveLength(1);
    expect(new Set([...first, ...last].map((row) => row.id))).toEqual(new Set(ids));
    expect(await claimBlobDeletes(seed.db, claim)).toEqual([]);
  });

  it("skips a deleting blob locked by another backend and claims it after release", async () => {
    const lockedBlob = await deleting();
    const free = await deleting();
    const locked = barrier();
    const release = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM file_blobs WHERE id = ${lockedBlob.id} FOR UPDATE`);
      locked.release();
      await release.wait;
    });
    await locked.wait;
    try {
      const batch = await claimBlobDeletes(worker.db, claim);
      expect(batch.map((row) => row.id)).toEqual([free.id]);
      await env.assertNotBlocked(worker);
    } finally {
      release.release();
      await holding;
    }
    expect((await claimBlobDeletes(rival.db, claim)).map((row) => row.id)).toEqual([lockedBlob.id]);
  });

  it.each(["success", "failure"] as const)(
    "fences an expired deleter's late %s after another replica reclaims its lease",
    async (outcome) => {
      const blob = await deleting();
      const original = one(await claimBlobDeletes(worker.db, claim));
      const entered = barrier();
      const release = barrier();
      const realDelete = storage.delete.bind(storage);
      vi.spyOn(storage, "delete").mockImplementationOnce(async (key) => {
        entered.release();
        await release.wait;
        if (outcome === "failure") throw new Error("late failure with a private URL");
        await realDelete(key);
      });
      const oldWorker = deleteClaimedBlob(worker.db, original);
      await entered.wait;
      let replacement: FileBlob;
      try {
        await seed.query(
          "UPDATE file_blobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
          [blob.id],
        );
        replacement = one(await claimBlobDeletes(rival.db, claim));
        expect(replacement.leaseToken).not.toBe(original.leaseToken);
      } finally {
        release.release();
      }
      expect(await oldWorker).toBe(false);
      expect(await state(blob.id)).toMatchObject({
        state: "deleting",
        lease_token: replacement.leaseToken,
        attempts: 0,
        last_error: null,
      });
      expect(await deleteClaimedBlob(worker.db, original)).toBe(false);
      expect(await deleteClaimedBlob(rival.db, replacement)).toBe(true);
      expect(await state(blob.id)).toBeUndefined();
      expect(storage.objects.has(blob.objectKey)).toBe(false);
    },
  );

  it("finalizes a maintenance delete batch without removing a row reclaimed during its I/O", async () => {
    const reclaimed = await deleting();
    const healthy = await deleting();
    const entered = barrier();
    const release = barrier();
    const realDelete = storage.delete.bind(storage);
    vi.spyOn(storage, "delete").mockImplementation(async (key) => {
      if (key === reclaimed.objectKey) {
        entered.release();
        await release.wait;
      }
      await realDelete(key);
    });
    const running = runStorageMaintenance(worker.db, claim);
    const settled = Promise.allSettled([running]);
    await entered.wait;
    let replacement: FileBlob;
    try {
      await seed.query(
        "UPDATE file_blobs SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
        [reclaimed.id],
      );
      replacement = one(await claimBlobDeletes(rival.db, claim));
      expect(replacement.id).toBe(reclaimed.id);
    } finally {
      release.release();
    }
    const [run] = await settled;
    expect(run.status).toBe("fulfilled");
    expect(await state(healthy.id)).toBeUndefined();
    expect(await state(reclaimed.id)).toMatchObject({
      state: "deleting",
      lease_token: replacement.leaseToken,
    });
    expect(await deleteClaimedBlob(rival.db, replacement)).toBe(true);
    expect(await state(reclaimed.id)).toBeUndefined();
  });

  const expiryClock = new Date("2025-01-02T00:00:00Z");
  const oldBlockedAt = new Date("2025-01-01T00:00:00Z");
  const expireStorageLinks = () =>
    runTasklessExpiry(worker.db, { tables: ["external_failure_blocked_work"], now: expiryClock });

  it("settles access failures without deleting bytes and recovers after a blocked link expires", async () => {
    const first = await deleting();
    const sibling = await deleting();
    const [claimed] = await claimBlobDeletes(worker.db, claim);
    if (!claimed) throw new Error("expected blob");
    const fail = vi.spyOn(storage, "delete").mockRejectedValue(
      Object.assign(new Error("private endpoint"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      }),
    );
    expect(await deleteClaimedBlob(worker.db, claimed)).toBe(false);
    expect((await state(claimed.id))?.state).toBe("delete_failed");
    const pending = await deleting();
    expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
    expect((await state(pending.id))?.state).toBe("delete_failed");
    expect(fail).toHaveBeenCalledOnce();
    expect(storage.objects.has(first.objectKey)).toBe(true);
    expect(storage.objects.has(sibling.objectKey)).toBe(true);
    await resetChangedStorageFailures(worker.db);
    expect((await state(claimed.id))?.state).toBe("delete_failed");
    await seed.db
      .update(externalFailureBlockedWork)
      .set({ blockedAt: oldBlockedAt })
      .where(eq(externalFailureBlockedWork.workId, claimed.id));
    expect((await expireStorageLinks()).deleted).toBe(1);
    expect(await state(claimed.id)).toMatchObject({ state: "deleting", lease_token: null });
    expect(await state(pending.id)).toMatchObject({ state: "delete_failed" });
    expect(await retryExternalFailureCauses(worker.db, { system: "storage" })).toBe(1);
    expect(await state(pending.id)).toMatchObject({ state: "deleting" });
    fail.mockRestore();
    const revived = (await claimBlobDeletes(worker.db, claim)).find((row) => row.id === claimed.id);
    if (!revived) throw new Error("expected the blob whose link expired");
    expect(await deleteClaimedBlob(worker.db, revived)).toBe(true);
    expect(await state(revived.id)).toBeUndefined();
    expect(storage.objects.has(revived.objectKey)).toBe(false);
  });

  it("defers expiry for a locked blob and relinks it when storage is still blocked", async () => {
    setFileStorageForTests("s3", storage);
    const blob = await deleting("s3");
    const claimed = one(await claimBlobDeletes(worker.db, claim));
    const fail = vi
      .spyOn(storage, "delete")
      .mockRejectedValue(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    expect(await deleteClaimedBlob(worker.db, claimed)).toBe(false);
    const [oldLink] = await seed.db
      .update(externalFailureBlockedWork)
      .set({ blockedAt: oldBlockedAt })
      .where(eq(externalFailureBlockedWork.workId, blob.id))
      .returning();
    expect(oldLink).toBeDefined();

    await holder.query("BEGIN");
    try {
      await holder.query("SELECT id FROM file_blobs WHERE id = $1 FOR UPDATE", [blob.id]);
      expect((await expireStorageLinks()).deleted).toBe(0);
      expect(await state(blob.id)).toMatchObject({ state: "delete_failed" });
      expect(await seed.db.select().from(externalFailureBlockedWork)).toEqual([oldLink]);
    } finally {
      await holder.query("ROLLBACK");
    }

    expect((await expireStorageLinks()).deleted).toBe(1);
    expect(await state(blob.id)).toMatchObject({ state: "deleting" });
    expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
    expect(await state(blob.id)).toMatchObject({ state: "delete_failed" });
    const [fresh] = await seed.db.select().from(externalFailureBlockedWork);
    expect(fresh).toMatchObject({ causeId: oldLink?.causeId, workId: blob.id });
    expect(fresh?.blockedAt.getTime()).toBeGreaterThan(expiryClock.getTime());
    expect(fail).toHaveBeenCalledOnce();
  });
  it.each(["absent", "reset"] as const)(
    "folds healthy %s delete admission into the sole fence read",
    async (kind) => {
      const blob = await deleting();
      const claimed = one(await claimBlobDeletes(worker.db, claim));
      if (kind === "reset")
        await seed.db.insert(externalFailureCauses).values({
          id: ulid(),
          ...storageFailureKey("local"),
          episode: 7,
          failureRevision: 9,
          resetAt: new Date(),
        });
      trace.start();
      expect(await deleteClaimedBlob(measured, claimed)).toBe(true);
      trace.stop();
      // Baseline:one pre-I/O fence SELECT plus one token-fenced physical-row DELETE.
      expect(trace.queries).toHaveLength(2);
      expect(trace.queries.filter((q) => /^\s*SELECT/i.test(q.sql))).toHaveLength(1);
      expect(trace.queries.filter((q) => /^\s*DELETE/i.test(q.sql))).toHaveLength(1);
      expect(trace.queries.some((q) => /FOR UPDATE|BEGIN|COMMIT|SAVEPOINT/i.test(q.sql))).toBe(
        false,
      );
      expect(await state(blob.id)).toBeUndefined();
      const causes = await seed.db.select().from(externalFailureCauses);
      if (kind === "reset")
        expect(causes[0]).toMatchObject({
          episode: 7,
          failureRevision: 9,
          firstFailedAt: null,
          blockedAt: null,
        });
      else expect(causes).toEqual([]);
    },
  );
  it("suppresses pending-unblock deletion without a lease or backend I/O", async () => {
    const blob = await deleting();
    const causeId = ulid();
    await seed.db
      .insert(externalFailureCauses)
      .values({ id: causeId, ...storageFailureKey("local"), episode: 2, resetAt: new Date() });
    await seed.db.insert(externalFailureBlockedWork).values({
      blockedAt: new Date(),
      causeId,
      workKind: "file_blobs",
      workId: blob.id,
      unblockEpisode: 2,
      unblockPendingAt: new Date(),
    });
    const send = vi.spyOn(storage, "delete");
    expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    const [pending] = await seed.db.select().from(fileBlobs).where(eq(fileBlobs.id, blob.id));
    expect(pending).toMatchObject({
      state: "deleting",
      leaseToken: null,
      leaseExpiresAt: null,
    });
    expect(storage.objects.has(blob.objectKey)).toBe(true);
  });
  it("keeps a unit deletion failure terminal after an unrelated successful delete", async () => {
    const failed = await deleting();
    const claimed = one(await claimBlobDeletes(worker.db, claim));
    const send = vi.spyOn(storage, "delete").mockRejectedValueOnce(
      Object.assign(new Error("private"), {
        name: "NoSuchBucket",
        $metadata: { httpStatusCode: 404 },
      }),
    );
    expect(await deleteClaimedBlob(worker.db, claimed)).toBe(false);
    expect((await state(failed.id))?.state).toBe("delete_failed");
    const healthy = await deleting();
    expect(await deleteClaimedBlob(worker.db, one(await claimBlobDeletes(worker.db, claim)))).toBe(
      true,
    );
    expect(await state(healthy.id)).toBeUndefined();
    expect((await state(failed.id))?.state).toBe("delete_failed");
    const [retained] = await seed.db.select().from(fileBlobs).where(eq(fileBlobs.id, failed.id));
    expect(retained?.lastError).toBe("NoSuchBucket");
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("stops a maintenance delete batch after its first access failure", async () => {
    const first = await deleting();
    const sibling = await deleting();
    const send = vi.spyOn(storage, "delete").mockRejectedValue(
      Object.assign(new Error("private"), {
        name: "AccessDenied",
        $metadata: { httpStatusCode: 403 },
      }),
    );
    await runStorageMaintenance(worker.db, claim);
    expect(send).toHaveBeenCalledOnce();
    expect((await state(first.id))?.state).toBe("delete_failed");
    expect((await state(sibling.id))?.state).toBe("delete_failed");
    expect(storage.objects.has(first.objectKey)).toBe(true);
    expect(storage.objects.has(sibling.objectKey)).toBe(true);
  });
  it("settles an exhausted persisted clock across new blobs before delete I/O", async () => {
    const old = await deleting();
    const next = await deleting();
    await seed.db
      .update(fileBlobs)
      .set({ deleteFirstFailedAt: sql`clock_timestamp() - interval '2 days'` })
      .where(eq(fileBlobs.id, old.id));
    const send = vi.spyOn(storage, "delete");
    expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
    expect((await state(old.id))?.state).toBe("delete_failed");
    expect((await state(next.id))?.state).toBe("delete_failed");
    expect(send).not.toHaveBeenCalled();
    expect(storage.objects.has(old.objectKey)).toBe(true);
  });
  it("unblocks on secret or path-style changes, not an unchanged scheduler start", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "same-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret-one");
    vi.stubEnv("S3_FORCE_PATH_STYLE", "false");
    resetServerEnvCache();
    try {
      const blob = await deleting();
      await seed.db.update(fileBlobs).set({ backend: "s3" }).where(eq(fileBlobs.id, blob.id));
      setFileStorageForTests("s3", storage);
      vi.spyOn(storage, "delete").mockRejectedValue(
        Object.assign(new Error("denied"), { name: "AccessDenied" }),
      );
      const first = one(await claimBlobDeletes(worker.db, claim));
      await deleteClaimedBlob(worker.db, first);
      await seedStorageMaintenance(worker.db);
      expect((await state(blob.id))?.state).toBe("delete_failed");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret-two");
      resetServerEnvCache();
      await seedStorageMaintenance(worker.db);
      expect((await state(blob.id))?.state).toBe("deleting");
      const second = one(await claimBlobDeletes(worker.db, claim));
      await deleteClaimedBlob(worker.db, second);
      vi.stubEnv("S3_FORCE_PATH_STYLE", "true");
      resetServerEnvCache();
      await seedStorageMaintenance(worker.db);
      expect((await state(blob.id))?.state).toBe("deleting");
    } finally {
      vi.unstubAllEnvs();
      resetServerEnvCache();
    }
  });
  it("fingerprints every S3 delete-affecting setting without retaining secrets", () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "same-id");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret-one");
    vi.stubEnv("S3_FORCE_PATH_STYLE", "false");
    resetServerEnvCache();
    const first = storageFailureKey("s3");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret-two");
    resetServerEnvCache();
    const rotated = storageFailureKey("s3");
    expect(rotated.credentialKey).not.toBe(first.credentialKey);
    vi.stubEnv("S3_FORCE_PATH_STYLE", "true");
    resetServerEnvCache();
    expect(storageFailureKey("s3").credentialKey).not.toBe(rotated.credentialKey);
    expect(JSON.stringify(first)).not.toContain("secret-one");
    vi.unstubAllEnvs();
    resetServerEnvCache();
  });
  it("keeps a failed deletion retryable without retaining its error message or stopping other deletes", async () => {
    const failed = await deleting();
    const healthy = await deleting();
    const realDelete = storage.delete.bind(storage);
    const error = new Error("https://private.test/object?X-Amz-Signature=private-secret");
    error.name = "ServiceUnavailable";
    const deleteSpy = vi.spyOn(storage, "delete").mockImplementation(async (key) => {
      if (key === failed.objectKey) throw error;
      await realDelete(key);
    });
    const batch = await claimBlobDeletes(worker.db, claim);
    expect(batch).toHaveLength(2);
    const [failureClock] = await seed.query<{ at: string }>(
      "SELECT date_trunc('milliseconds', clock_timestamp())::text AS at",
    );
    if (!failureClock) throw new Error("Missing failure clock");
    // Settle the failed attempt before a sibling's conclusive success resets the shared cause.
    await deleteClaimedBlob(worker.db, one(batch.filter((row) => row.id === failed.id)));
    await deleteClaimedBlob(worker.db, one(batch.filter((row) => row.id === healthy.id)));
    expect(await state(healthy.id)).toBeUndefined();
    expect(await state(failed.id)).toEqual({
      state: "deleting",
      lease_token: null,
      attempts: 1,
      last_error: "ServiceUnavailable",
    });
    expect(storage.objects.has(failed.objectKey)).toBe(true);
    const deadline = await retryDeadline(failed.id, failureClock.at);
    expect(await claimBlobDeletes(rival.db, { ...claim, now: new Date(deadline.before) })).toEqual(
      [],
    );
    deleteSpy.mockImplementation(realDelete);
    const retry = one(await claimBlobDeletes(rival.db, { ...claim, now: new Date(deadline.at) }));
    expect(await deleteClaimedBlob(rival.db, retry)).toBe(true);
    expect(await state(failed.id)).toBeUndefined();
  });

  it("refuses a stale singleton token before transitions or delete claims", async () => {
    const blob = await deleting();
    await expect(claimBlobDeletes(worker.db, { token: randomUUID() })).rejects.toThrow(
      "lease lost",
    );
    await seed.query(
      "UPDATE storage_maintenance SET claim_until = clock_timestamp() - interval '1 second'",
    );
    await expect(transitionStorageBlobs(rival.db, claim)).rejects.toThrow("lease lost");
    expect((await state(blob.id))?.lease_token).toBeNull();
    expect(storage.deletes).toEqual([]);
  });

  it("refuses publication while reference GC is parked immediately before object DELETE", async () => {
    const blob = await pending();
    await seed.db.transaction((tx) => publishBlob(tx, blob.id, metadata));
    await seed.query(
      "UPDATE file_blobs SET created_at = clock_timestamp() - interval '1 hour' WHERE id = $1",
      [blob.id],
    );
    await transitionStorageBlobs(worker.db, claim);
    const deletingBlob = one(await claimBlobDeletes(worker.db, claim));
    const entered = barrier();
    const release = barrier();
    const realDelete = storage.delete.bind(storage);
    vi.spyOn(storage, "delete").mockImplementationOnce(async (key) => {
      entered.release();
      await release.wait;
      await realDelete(key);
    });
    const cleanup = deleteClaimedBlob(worker.db, deletingBlob);
    await entered.wait;
    try {
      await expect(
        rival.db.transaction(async (tx) => {
          await lockPendingBlob(tx, blob.id);
          await tx.insert(sessionExports).values({
            id: randomUUID(),
            accountId: "account",
            projectId: "project",
            taskId: "task",
            agentId: 1,
            filename: "export.zip",
            state: "completed",
            blobId: blob.id,
            pendingExpiresAt: new Date(),
          });
          await publishBlob(tx, blob.id, metadata);
        }),
      ).rejects.toThrow("pending");
      expect(storage.objects.has(blob.objectKey)).toBe(true);
      expect(
        await env.readCommitted("SELECT id FROM session_exports WHERE blob_id = $1", [blob.id]),
      ).toEqual([]);
    } finally {
      release.release();
      await cleanup;
    }
    expect(await state(blob.id)).toBeUndefined();
    expect(storage.objects.has(blob.objectKey)).toBe(false);
  });

  it("keeps bytes when a publisher holds the pending lock while the reference pass runs", async () => {
    const blob = await pending();
    await seed.query(
      "UPDATE file_blobs SET created_at = clock_timestamp() - interval '1 hour' WHERE id = $1",
      [blob.id],
    );
    const locked = barrier();
    const release = barrier();
    const publishing = rival.db.transaction(async (tx) => {
      await lockPendingBlob(tx, blob.id);
      await tx.insert(sessionExports).values({
        id: randomUUID(),
        accountId: "account",
        projectId: "project",
        taskId: "task",
        agentId: 1,
        filename: "export.zip",
        state: "completed",
        blobId: blob.id,
        pendingExpiresAt: new Date(),
      });
      locked.release();
      await release.wait;
      await publishBlob(tx, blob.id, metadata);
    });
    await locked.wait;
    try {
      expect((await transitionStorageBlobs(worker.db, claim)).references).toBe(0);
      await env.assertNotBlocked(worker);
      expect((await state(blob.id))?.state).toBe("pending");
    } finally {
      release.release();
      await publishing;
    }
    await transitionStorageBlobs(worker.db, claim);
    expect((await state(blob.id))?.state).toBe("live");
    expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
    expect(storage.objects.has(blob.objectKey)).toBe(true);
  });

  it("lets a locked staging refresh finish before a later expiry pass", async () => {
    const blob = await pending("slack-staging");
    await seed.db.transaction((tx) => publishBlob(tx, blob.id, metadata));
    await seed.query(
      "UPDATE file_blobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [blob.id],
    );
    const refreshingTx = gateBeforeCommit(rival);
    const refreshing = refreshStagingBlob(refreshingTx.db, blob.dedupeKey ?? "", 4);
    await refreshingTx.entered;
    try {
      expect((await transitionStorageBlobs(worker.db, claim)).staging).toBe(0);
      await env.assertNotBlocked(worker);
    } finally {
      refreshingTx.release();
    }
    expect((await refreshing).status).toBe("refreshed");
    expect((await transitionStorageBlobs(worker.db, claim)).staging).toBe(0);
    expect((await state(blob.id))?.state).toBe("live");
    expect(storage.objects.has(blob.objectKey)).toBe(true);
  });

  it("rechecks a blocked refresh after the expiry transaction claims its staging key", async () => {
    const blob = await pending("slack-staging");
    await seed.db.transaction((tx) => publishBlob(tx, blob.id, metadata));
    await seed.query(
      "UPDATE file_blobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
      [blob.id],
    );
    const expiringTx = gateBeforeCommit(worker);
    const expiry = transitionStorageBlobs(expiringTx.db, claim);
    await expiringTx.entered;
    const refreshing = refreshStagingBlob(rival.db, blob.dedupeKey ?? "", 4);
    try {
      expect(await env.waitUntilBlocked(rival)).toContain(worker.pid);
    } finally {
      expiringTx.release();
      await expiry;
    }
    expect((await refreshing).status).toBe("missing");
    expect((await state(blob.id))?.state).toBe("deleting");
    expect((await refreshStagingBlob(rival.db, blob.dedupeKey ?? "", 4)).status).toBe("missing");
    const target = one(await claimBlobDeletes(worker.db, claim));
    expect(await deleteClaimedBlob(worker.db, target)).toBe(true);
    expect(storage.objects.has(blob.objectKey)).toBe(false);
  });

  function migrationStorage() {
    for (const [name, value] of Object.entries({
      FILE_STORAGE_BACKEND: "s3",
      S3_ENDPOINT: "http://storage.test:3900",
      S3_PUBLIC_ENDPOINT: "http://public.test:3900",
      S3_BUCKET: "test",
      S3_REGION: "garage",
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "secret",
    }))
      vi.stubEnv(name, value);
    resetServerEnvCache();
    const destination = new MemoryFileStorage("s3");
    setFileStorageForTests("s3", destination);
    return destination;
  }

  async function migrationSource() {
    const fixture = await seedProjectFixture(seed);
    const taskId = await insertTaskWithBaselineState(seed, fixture, { number: 1 });
    const blob = await pending();
    const uploadId = randomUUID();
    const artifactId = randomUUID();
    await seed.db.transaction(async (tx) => {
      await lockPendingBlob(tx, blob.id);
      await tx.insert(uploads).values({
        id: uploadId,
        projectId: fixture.projectId,
        taskId,
        filename: "shared.txt",
        storedPath: blob.objectKey,
        blobId: blob.id,
        sizeBytes: 4,
        mimeType: "text/plain",
      });
      await tx.insert(artifacts).values({
        id: artifactId,
        taskId,
        projectId: fixture.projectId,
        type: "text",
        title: "Shared provider file",
        blobId: blob.id,
        refData: { filename: "shared.txt", mimeType: "text/plain", storedPath: blob.objectKey },
      });
      await publishBlob(tx, blob.id, metadata);
    });
    await seed.query(
      "UPDATE file_blobs SET created_at = clock_timestamp() - interval '1 hour' WHERE id = $1",
      [blob.id],
    );
    return { blob, uploadId, artifactId };
  }

  it("skips migration row locks and preserves both references after the transfer commits", async () => {
    const destination = migrationStorage();
    const { blob, uploadId, artifactId } = await migrationSource();
    const gated = gateBeforeCommit(rival);
    const transfer = transferLocalFiles(gated.db);
    await gated.entered;
    try {
      expect((await transitionStorageBlobs(worker.db, claim)).references).toBe(0);
      expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
      await env.assertNotBlocked(worker);
      const before = await env.readCommitted<{ blob_id: string }>(
        "SELECT blob_id FROM uploads WHERE id = $1",
        [uploadId],
      );
      expect(before[0]?.blob_id).toBe(blob.id);
    } finally {
      gated.release();
    }
    expect(await transfer).toMatchObject({ transferred: 1 });
    const live = one(await seed.db.select().from(fileBlobs));
    expect(live).toMatchObject({
      backend: "s3",
      state: "live",
      sizeBytes: 4,
      sha256: metadata.sha256,
    });
    expect(live.objectKey).not.toBe(blob.objectKey);
    const refs = await env.readCommitted<{
      blob_id: string;
      stored_path: string | null;
      artifact_blob_id: string;
      ref_data: (typeof artifacts.$inferSelect)["refData"];
    }>(
      "SELECT u.blob_id, u.stored_path, a.blob_id AS artifact_blob_id, a.ref_data FROM uploads u CROSS JOIN artifacts a WHERE u.id = $1 AND a.id = $2",
      [uploadId, artifactId],
    );
    expect(refs[0]).toMatchObject({
      blob_id: live.id,
      stored_path: null,
      artifact_blob_id: live.id,
    });
    expect(refs[0]?.ref_data).not.toHaveProperty("storedPath");
    await seed.query("UPDATE file_blobs SET created_at = clock_timestamp() - interval '1 hour'");
    await transitionStorageBlobs(worker.db, claim);
    expect(await claimBlobDeletes(worker.db, claim)).toEqual([]);
    expect(destination.objects.get(live.objectKey)?.bytes).toEqual(Buffer.from("test"));
    expect(storage.objects.has(blob.objectKey)).toBe(true);
  });

  it("refuses a reference swap after maintenance claims the transfer's pending destination", async () => {
    const destination = migrationStorage();
    const { blob, uploadId, artifactId } = await migrationSource();
    const parked = barrier();
    const release = barrier();
    let destinationId: string | undefined;
    const transfer = transferLocalFiles(rival.db, {
      afterPut: async (id) => {
        destinationId = id;
        parked.release();
        await release.wait;
      },
    });
    const rejected = expect(transfer).rejects.toThrow("reservation expired");
    await parked.wait;
    try {
      if (!destinationId) throw new Error("Missing destination reservation");
      await seed.query(
        "UPDATE file_blobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
        [destinationId],
      );
      expect((await transitionStorageBlobs(worker.db, claim)).pending).toBe(1);
      expect((await state(blob.id))?.state).toBe("live");
    } finally {
      release.release();
    }
    await rejected;
    const [upload] = await seed.db.select().from(uploads).where(eq(uploads.id, uploadId));
    const [artifact] = await seed.db.select().from(artifacts).where(eq(artifacts.id, artifactId));
    expect(upload).toMatchObject({ blobId: blob.id, storedPath: blob.objectKey });
    expect(artifact).toMatchObject({ blobId: blob.id });
    expect(artifact?.refData).toHaveProperty("storedPath", blob.objectKey);
    for (const claimed of await claimBlobDeletes(worker.db, claim))
      expect(await deleteClaimedBlob(worker.db, claimed)).toBe(true);
    expect(destination.objects.size).toBe(0);
    expect(storage.objects.get(blob.objectKey)?.bytes).toEqual(Buffer.from("test"));
    expect((await state(blob.id))?.state).toBe("live");
  });

  function exportMeta() {
    return {
      exportId: ulid(),
      taskId: "task",
      agentId: 1,
      accountId: "account",
      requestedBy: "user",
      projectId: "project",
      filename: "session.zip",
      createdAt: Date.now(),
    };
  }

  async function exportWrite(id: string) {
    const blob = await reserveExportBlob(seed.db, id);
    const result = await storage.put(blob.objectKey, Buffer.from("test"), { contentLength: 4 });
    return { blob, result };
  }

  it("keeps runtime completion when it wins the fallback failure CAS", async () => {
    const meta = exportMeta();
    await registerExport(seed.db, meta);
    const { blob, result } = await exportWrite(meta.exportId);
    const gated = gateBeforeCommit(worker);
    const completion = completeExport(gated.db, meta.exportId, blob.id, result);
    await gated.entered;
    const failure = failExport(rival.db, meta.exportId);
    try {
      expect(await env.waitUntilBlocked(rival)).toContain(worker.pid);
    } finally {
      gated.release();
    }
    expect(await completion).toBe(true);
    expect(await failure).toBe(false);
    expect(await getDownloadableExport(seed.db, meta.exportId)).toMatchObject({
      state: "completed",
      blobId: blob.id,
    });
    expect((await state(blob.id))?.state).toBe("live");
    expect(await seed.db.select().from(sessionExports)).toHaveLength(1);
  });

  it("rejects runtime completion when fallback failure wins, then publishes a fresh fallback id", async () => {
    const meta = exportMeta();
    await registerExport(seed.db, meta);
    const { blob, result } = await exportWrite(meta.exportId);
    await holder.query("BEGIN");
    expect(await failExport(holder.db, meta.exportId)).toBe(true);
    const completion = completeExport(worker.db, meta.exportId, blob.id, result);
    try {
      expect(await env.waitUntilBlocked(worker)).toContain(holder.pid);
    } finally {
      await holder.query("COMMIT");
    }
    expect(await completion).toBe(false);
    await abandonBlob(worker.db, blob.id);
    expect(await getDownloadableExport(seed.db, meta.exportId)).toBeNull();
    const fallback = { ...meta, exportId: ulid() };
    const built = await buildEventsOnlyExport(
      rival.db,
      fallback,
      {
        exportId: fallback.exportId,
        taskId: meta.taskId,
        agentId: meta.agentId,
        agentName: "coordinator",
        adapter: "claude",
        sessionId: null,
        exportedAt: new Date().toISOString(),
      },
      ["Runtime transcript unavailable"],
    );
    expect(built.url).toBe(`/api/session-export/${fallback.exportId}/download`);
    expect(await getExport(seed.db, meta.exportId)).toMatchObject({
      state: "failed",
      blobId: null,
    });
    const ready = await getDownloadableExport(seed.db, fallback.exportId);
    expect(ready?.blobId).toBeTruthy();
    expect(ready?.blobId).not.toBe(blob.id);
    for (const claimed of await claimBlobDeletes(worker.db, claim))
      expect(await deleteClaimedBlob(worker.db, claimed)).toBe(true);
    expect(storage.objects.has(blob.objectKey)).toBe(false);
    expect(await seed.db.select().from(fileBlobs)).toHaveLength(1);
  });

  async function exportOwner() {
    setTestDb(seed.db);
    const unique = randomUUID();
    const user = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `${unique}@example.com`,
      password: "password12345",
      handle: `export${unique.slice(0, 8)}`,
      organizationHandle: `export-${unique.slice(0, 8)}`,
    });
    const task = await scaffoldTask(seed.db, {
      accountId: user.organizationId,
      userId: user.userId,
      taskSlug: `export-${unique.slice(0, 8)}`,
      withWorker: false,
    });
    const meta = {
      ...exportMeta(),
      accountId: user.organizationId,
      requestedBy: user.userId,
      projectId: task.projectId,
      taskId: task.taskId,
      agentId: task.coordinator.id,
    };
    await registerExport(seed.db, meta);
    const { blob, result } = await exportWrite(meta.exportId);
    expect(await completeExport(seed.db, meta.exportId, blob.id, result)).toBe(true);
    return { meta, blob, headers: user.headers };
  }

  function downloadExport(id: string, headers: Headers) {
    return downloadSessionExport(
      new Request(`http://localhost/api/session-export/${id}/download`, { headers }),
      { params: Promise.resolve({ exportId: id }) },
    );
  }

  it("lets two download routes consume once and perform one backend read", async () => {
    const { meta, blob, headers } = await exportOwner();
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM session_exports WHERE id = $1 FOR UPDATE", [meta.exportId]);
    setTestDb(worker.db);
    const left = downloadExport(meta.exportId, headers);
    let right: Promise<Response>;
    try {
      expect(await env.waitUntilBlocked(worker)).toContain(holder.pid);
      setTestDb(rival.db);
      right = downloadExport(meta.exportId, headers);
      await env.waitUntilBlockedBy([worker, rival], holder);
      expect(storage.reads).toHaveLength(0);
    } finally {
      await holder.query("COMMIT");
    }
    const responses = await Promise.all([left, right]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 404]);
    const winner = responses.find((response) => response.status === 200);
    if (!winner) throw new Error("Missing consume winner");
    expect(winner.headers.get("Location")).toBeNull();
    expect(await winner.text()).toBe("test");
    expect(storage.reads).toEqual([{ key: blob.objectKey, range: undefined }]);
    await vi.waitFor(async () => {
      expect((await getExport(seed.db, meta.exportId))?.blobId).toBeNull();
    });
    expect((await getExport(seed.db, meta.exportId))?.state).toBe("consumed");
    expect((await state(blob.id))?.state).toBe("deleting");
  });

  it("abandons an in-flight runtime POST after another session marks the export failed", async () => {
    const meta = exportMeta();
    await registerExport(seed.db, meta);
    const token = await signSessionExportToken(meta.exportId);
    const parked = barrier();
    const release = barrier();
    const put = storage.put.bind(storage);
    const putting = vi.spyOn(storage, "put").mockImplementationOnce(async (...args) => {
      const result = await put(...args);
      parked.release();
      await release.wait;
      return result;
    });
    const request = () =>
      postSessionExport(
        new Request(
          `http://localhost/api/session-export/${meta.exportId}?token=${encodeURIComponent(token)}`,
          {
            method: "POST",
            body: "test",
            headers: { "Content-Length": "4" },
          },
        ),
        { params: Promise.resolve({ exportId: meta.exportId }) },
      );
    setTestDb(worker.db);
    const posting = request();
    await parked.wait;
    try {
      expect(await failExport(rival.db, meta.exportId)).toBe(true);
      expect(one(await seed.db.select().from(fileBlobs)).state).toBe("pending");
    } finally {
      release.release();
    }
    expect((await posting).status).toBe(204);
    const blob = one(await seed.db.select().from(fileBlobs));
    expect(blob.state).toBe("deleting");
    expect(await getExport(seed.db, meta.exportId)).toMatchObject({
      state: "failed",
      blobId: null,
    });
    for (const claimed of await claimBlobDeletes(rival.db, claim))
      expect(await deleteClaimedBlob(rival.db, claimed)).toBe(true);
    expect(storage.objects.size).toBe(0);
    expect((await request()).status).toBe(204);
    expect(putting).toHaveBeenCalledTimes(1);
    expect(await seed.db.select().from(fileBlobs)).toEqual([]);
  });

  it("destroys a parked export stream at one hour while crash release still protects its blob", async () => {
    const { meta, blob, headers } = await exportOwner();
    const parked = new Readable({
      read() {
        return undefined;
      },
    });
    vi.spyOn(storage, "read").mockResolvedValueOnce(parked);
    const controller = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (ms !== EXPORT_DOWNLOAD_DEADLINE_MS) return nativeTimeout(ms);
      setTimeout(() => {
        controller.abort(new DOMException("Export download deadline", "TimeoutError"));
      }, ms);
      return controller.signal;
    });
    try {
      setTestDb(worker.db);
      const response = await downloadExport(meta.exportId, headers);
      expect(response.status).toBe(200);
      expect(deadline).toHaveBeenCalledWith(60 * 60 * 1000);
      expect(EXPORT_CRASH_RELEASE_MS).toBe(6 * 60 * 60 * 1000);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing response body");
      const rejected = expect(reader.read()).rejects.toThrow();
      const consumed = await getExport(seed.db, meta.exportId);
      if (!consumed?.consumedAt) throw new Error("Missing export consumption timestamp");
      const beforeDeadline = new Date(
        consumed.consumedAt.getTime() + EXPORT_DOWNLOAD_DEADLINE_MS - 1,
      );
      await seed.db.transaction((tx) => maintainSessionExports(tx, beforeDeadline, 200));
      expect((await getExport(seed.db, meta.exportId))?.blobId).toBe(blob.id);
      await vi.advanceTimersByTimeAsync(EXPORT_DOWNLOAD_DEADLINE_MS - 1);
      expect(parked.destroyed).toBe(false);
      expect((await state(blob.id))?.state).toBe("live");
      await vi.advanceTimersByTimeAsync(1);
      await rejected;
      expect(parked.destroyed).toBe(true);
      vi.useRealTimers();
      await vi.waitFor(async () => {
        expect((await getExport(seed.db, meta.exportId))?.blobId).toBeNull();
      });
      expect((await state(blob.id))?.state).toBe("deleting");
      expect(storage.objects.has(blob.objectKey)).toBe(true);
      for (const claimed of await claimBlobDeletes(rival.db, claim))
        expect(await deleteClaimedBlob(rival.db, claimed)).toBe(true);
      expect(storage.objects.has(blob.objectKey)).toBe(false);
    } finally {
      controller.abort();
      parked.destroy();
      vi.useRealTimers();
      deadline.mockRestore();
    }
  });

  it("aborts a parked PUT before pending expiry and reclaims its tracked reservation", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "unc-storage-deadline-"));
    const local = new LocalFileStorage(root);
    setFileStorageForTests("local", local);
    const blob = await reserveBlob(seed.db, {
      backend: "local",
      kind: "upload",
      key: `uploads/${randomUUID()}`,
    });
    const timeout = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const started = barrier();
    let sent = false;
    const body = new Readable({
      read() {
        if (!sent) {
          sent = true;
          this.push(Buffer.from("test"));
          started.release();
        }
      },
    });
    const writing = local.put(blob.objectKey, body, { contentLength: 8 });
    const rejected = expect(writing).rejects.toThrow();
    try {
      await started.wait;
      expect(deadline).toHaveBeenCalledWith(WRITE_TIMEOUT_MS);
      expect(WRITE_TIMEOUT_MS).toBeLessThan(PENDING_BLOB_TTL_MS);
      const [clock] = await env.readCommitted<{ remaining_ms: number }>(
        "SELECT extract(epoch FROM expires_at - clock_timestamp()) * 1000 AS remaining_ms FROM file_blobs WHERE id = $1",
        [blob.id],
      );
      expect(Number(clock?.remaining_ms)).toBeGreaterThan(WRITE_TIMEOUT_MS);
      expect((await transitionStorageBlobs(worker.db, claim)).pending).toBe(0);
      timeout.abort(new DOMException("Write deadline exceeded", "TimeoutError"));
      await rejected;
      expect(body.destroyed).toBe(true);
      expect(await local.stat(blob.objectKey)).toBeNull();
      await expect(fs.stat(path.join(root, `${blob.objectKey}.partial`))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await seed.query(
        "UPDATE file_blobs SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
        [blob.id],
      );
      expect((await transitionStorageBlobs(worker.db, claim)).pending).toBe(1);
      await expect(
        rival.db.transaction((tx) => publishBlob(tx, blob.id, metadata)),
      ).rejects.toThrow("pending");
      expect(
        await deleteClaimedBlob(worker.db, one(await claimBlobDeletes(worker.db, claim))),
      ).toBe(true);
      expect(await state(blob.id)).toBeUndefined();
    } finally {
      timeout.abort();
      body.destroy();
      await writing.catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  /** Driver statements per maintenance run until the singleton returns to idle cadence. */
  async function measureToCompletion(clock: { token: string; now: Date }) {
    const runs: number[] = [];
    for (let run = 0; run < 10; run++) {
      trace.start();
      const due = await runStorageMaintenance(measured, clock);
      trace.stop();
      runs.push(trace.queries.length);
      if (due.getTime() === clock.now.getTime() + STORAGE_IDLE_MS) break;
    }
    const total = runs.reduce((sum, count) => sum + count, 0);
    return { runs, total };
  }

  async function oldBlobs(count: number, now: Date, referenced: boolean) {
    const task = await scaffoldTask(seed.db, { withWorker: false });
    const ids = Array.from({ length: count }, () => randomUUID());
    if (!ids.length) return ids;
    await seed.db.insert(fileBlobs).values(
      ids.map((id) => ({
        id,
        backend: "local" as const,
        kind: "upload" as const,
        objectKey: `uploads/${id}`,
        state: "live" as const,
        createdAt: new Date(now.getTime() - 60 * 60 * 1000),
      })),
    );
    if (referenced)
      await seed.db.insert(uploads).values(
        ids.map((id) => ({
          id: randomUUID(),
          blobId: id,
          projectId: task.projectId,
          taskId: task.taskId,
          uploadedBy: task.userId,
          filename: "retained.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
        })),
      );
    return ids;
  }

  it("budgets SQL for a full batch of referenced live blobs", async () => {
    const clock = await timedClaim();
    await oldBlobs(STORAGE_TRANSITION_LIMIT, clock.now, true);
    const { runs, total } = await measureToCompletion(clock);
    console.info("STORAGE_BUDGET referenced", JSON.stringify({ runs, total }));
    expect(runs).toHaveLength(1);
    expect(total).toBeLessThanOrEqual(12);
    const rows = await seed.db.select().from(fileBlobs);
    expect(rows.every((blob) => blob.state === "live")).toBe(true);
    expect(rows.every((blob) => blob.referenceCheckedAt?.getTime() === clock.now.getTime())).toBe(
      true,
    );
  });

  it("budgets SQL for a mixed batch that reclaims unreferenced blobs", async () => {
    const clock = await timedClaim();
    const kept = await oldBlobs(150, clock.now, true);
    const orphaned = await oldBlobs(STORAGE_DELETE_LIMIT, clock.now, false);
    const { runs, total } = await measureToCompletion(clock);
    console.info("STORAGE_BUDGET mixed", JSON.stringify({ runs, total }));
    // The full admission folds into each existing fence read. Healthy claims
    // and success add no backend gate, transaction or clear statements.
    expect(runs).toHaveLength(2);
    expect(runs[0]).toBeLessThanOrEqual(12 + STORAGE_DELETE_LIMIT);
    expect(total).toBeLessThanOrEqual(22 + STORAGE_DELETE_LIMIT);
    expect(total / (kept.length + orphaned.length)).toBeLessThan(0.4);
    const rows = await seed.db.select().from(fileBlobs);
    expect(rows.map((blob) => blob.id).sort()).toEqual([...kept].sort());
    expect(rows.every((blob) => blob.state === "live")).toBe(true);
    expect(orphaned).toHaveLength(STORAGE_DELETE_LIMIT);
  });

  it("budgets SQL for a run with nothing due", async () => {
    const clock = await timedClaim();
    const { runs, total } = await measureToCompletion(clock);
    console.info("STORAGE_BUDGET idle", JSON.stringify({ runs, total }));
    expect(runs).toHaveLength(1);
    expect(total).toBeLessThanOrEqual(10);
  });

  it("budgets SQL for legacy registration of upload and artifact paths", async () => {
    vi.stubEnv("UPLOADS_DIR", "/tmp/unc-budget-legacy");
    resetServerEnvCache();
    const clock = await timedClaim();
    const task = await scaffoldTask(seed.db, { withWorker: false });
    const count = 50;
    const uploadIds = Array.from({ length: count }, () => randomUUID());
    const artifactIds = Array.from({ length: count }, () => ulid());
    await seed.db.insert(uploads).values(
      uploadIds.map((id, i) => ({
        id,
        projectId: task.projectId,
        taskId: task.taskId,
        uploadedBy: task.userId,
        filename: "legacy.txt",
        mimeType: "text/plain",
        sizeBytes: 4,
        // Every fifth upload shares its bytes with an artifact.
        storedPath: `/tmp/unc-budget-legacy/${i % 5 === 0 ? `shared-${i}` : `upload-${i}`}.txt`,
      })),
    );
    await seed.db.insert(artifacts).values(
      artifactIds.map((id, i) => ({
        id,
        taskId: task.taskId,
        projectId: task.projectId,
        type: "text" as const,
        title: "Legacy artifact",
        refData: {
          filename: "legacy.txt",
          mimeType: "text/plain",
          storedPath: `/tmp/unc-budget-legacy/${i % 5 === 0 ? `shared-${i}` : `artifact-${i}`}.txt`,
        },
      })),
    );
    const { runs, total } = await measureToCompletion(clock);
    console.info("STORAGE_BUDGET legacy", JSON.stringify({ runs, total }));
    expect(runs).toHaveLength(1);
    expect(total).toBeLessThanOrEqual(14);
    expect(total / (2 * count)).toBeLessThan(0.15);
    const blobs = await seed.db.select().from(fileBlobs);
    expect(blobs).toHaveLength(2 * count - count / 5);
    expect(blobs.every((blob) => blob.state === "live" && blob.backend === "local")).toBe(true);
    const unregistered = await env.readCommitted(
      `SELECT id FROM uploads WHERE blob_id IS NULL
       UNION ALL SELECT id FROM artifacts WHERE blob_id IS NULL`,
    );
    expect(unregistered).toEqual([]);
    const shared = await env.readCommitted<{ uploads: string; artifacts: string }>(
      `SELECT count(DISTINCT u.id) AS uploads, count(DISTINCT a.id) AS artifacts
         FROM uploads u JOIN artifacts a ON a.blob_id = u.blob_id`,
    );
    expect(shared).toEqual([{ uploads: String(count / 5), artifacts: String(count / 5) }]);
  });
});
