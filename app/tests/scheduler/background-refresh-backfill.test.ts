import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { ArtifactRefData } from "@/server/db/json-types";
import {
  accounts,
  artifacts,
  memoryGraphWork,
  projects,
  providerEventReceipts,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  resultReviews,
  taskResults,
  taskStates,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { must } from "../helpers/assert";

const migrationPath = resolve(
  "drizzle/migrations/20261012205252_background_refresh_backfill/migration.sql",
);
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => destroyTestDatabase(pglite));

async function backfill(): Promise<Date> {
  const migration = await readFile(migrationPath, "utf8");
  return db.transaction(async (tx) => {
    const clock = await tx.execute<{ now: string }>(sql`SELECT now()::text AS now`);
    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.execute(sql.raw(statement));
    }
    return new Date(must(clock.rows[0], "migration clock").now);
  });
}

const repairCases = [
  "stale matched",
  "pending",
  "unmatched",
  "already repaired",
  "current attempt reviewed",
  "pending review",
  "no review",
  "closed result",
  "invalidated attempt",
  "task still open",
  "different closure cause",
  "closed PR",
] as const;
type RepairCase = (typeof repairCases)[number];

async function seedRepairCandidate(testCase: RepairCase): Promise<string> {
  const f = await scaffoldTask(db, { withWorker: false });
  const resultId = ulid();
  const reviewedAttemptId = ulid();
  const currentAttemptId = ulid();
  const itemId = ulid();
  const publicationId = ulid();
  const receiptId = ulid();
  const eventKind = testCase === "closed PR" ? "pull_request_closed" : "pull_request_merged";
  await db.insert(taskResults).values({
    id: resultId,
    projectId: f.projectId,
    taskId: f.taskId,
    cycle: 1,
    number: 1,
    state: testCase === "closed result" ? "cancelled" : "open",
  });
  await db.insert(resultAttempts).values(
    [reviewedAttemptId, currentAttemptId].map((id, index) => ({
      id,
      projectId: f.projectId,
      taskId: f.taskId,
      resultId,
      cycle: 1,
      attemptNumber: index + 1,
      commandId: `submit-${String(index)}`,
      summary: "Repository result",
      requestHash: "a".repeat(64),
      validationRequired: false,
    })),
  );
  await db
    .update(taskResults)
    .set({
      currentAttemptId:
        testCase === "current attempt reviewed" ? reviewedAttemptId : currentAttemptId,
    })
    .where(eq(taskResults.id, resultId));
  if (testCase === "invalidated attempt") {
    await db
      .update(resultAttempts)
      .set({ state: "invalidated" })
      .where(eq(resultAttempts.id, currentAttemptId));
  }
  await db.insert(resultItems).values({
    id: itemId,
    projectId: f.projectId,
    attemptId: reviewedAttemptId,
    position: 0,
    registeredType: "repository_snapshot",
    role: "primary",
    title: "Repository snapshot",
    displayMetadata: {},
    snapshotSourceTaskId: f.taskId,
    snapshotBranch: "result-branch",
    snapshotHeadSha: "a".repeat(40),
  });
  await db.insert(resultAttemptPublications).values({
    id: publicationId,
    projectId: f.projectId,
    taskId: f.taskId,
    resultId,
    attemptId: reviewedAttemptId,
    primaryItemId: itemId,
    provider: "github",
    providerPullRequestId: "pr-17",
    providerPullRequestNumber: 17,
    providerPullRequestUrl: "https://github.com/o/r/pull/17",
    baseBranch: "main",
    headBranch: "result-branch",
    submittedHeadSha: "a".repeat(40),
    publicationCommandId: "publish-result",
  });
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
  const matched = testCase !== "pending" && testCase !== "unmatched";
  const receipt = {
    projectId: f.projectId,
    provider: "github" as const,
    payloadHash: "a".repeat(64),
    eventKind,
    subjectKind: "pull_request" as const,
    providerSubjectId: "pr-17",
    providerSubjectNumber: 17,
    taskId: f.taskId,
    eventPayload: {
      providerPullRequestId: "pr-17",
      number: 17,
      headBranch: "result-branch",
      terminalHeadSha: "a".repeat(40),
      mergeCommitSha: "b".repeat(40),
      occurredAt: "2026-10-01T00:00:00.000Z",
    },
  } satisfies Omit<typeof providerEventReceipts.$inferInsert, "id" | "deliveryId">;
  await db.insert(providerEventReceipts).values({
    ...receipt,
    id: receiptId,
    deliveryId: "source-merge",
    resultPublicationId: matched ? publicationId : null,
    resolution: matched ? "matched" : testCase === "pending" ? "pending" : "unmatched",
    resolvedAt: testCase === "pending" ? null : new Date(),
    ingressLifecycleSubjectKind: matched ? "task" : null,
    ingressLifecycleEventId: matched ? must(state, "task state").lastLifecycleEventId : null,
  });
  if (matched && testCase !== "no review") {
    await db.insert(resultReviews).values({
      id: ulid(),
      projectId: f.projectId,
      taskId: f.taskId,
      resultId,
      attemptId: reviewedAttemptId,
      itemId,
      decision: testCase === "closed PR" ? "provider_close" : "provider_merge",
      ingress: "git_webhook",
      providerEventReceiptId: receiptId,
      providerEventKind: eventKind,
      resultPublicationId: publicationId,
      commandId: "review-merge",
      requestHash: "a".repeat(64),
      actionRevision: 1,
      state: testCase === "pending review" ? "pending" : "committed",
    });
  }
  if (testCase === "already repaired") {
    await db.insert(providerEventReceipts).values({
      ...receipt,
      id: ulid(),
      deliveryId: `provider-status:result-binding-repair:${f.taskId}:${currentAttemptId}`,
    });
  }
  if (testCase !== "task still open") {
    await db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: testCase === "different closure cause" ? "user" : "pr_merged",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, f.taskId));
  }
  return receiptId;
}

async function seedArtifact(
  f: ScaffoldResult,
  refData: ArtifactRefData,
  options: { type?: "pr" | "commit"; prNumber?: number | null } = {},
): Promise<string> {
  const id = ulid();
  await db.insert(artifacts).values({
    id,
    projectId: f.projectId,
    taskId: f.taskId,
    type: options.type ?? "pr",
    prNumber: options.prNumber === undefined ? 17 : options.prNumber,
    refData,
    mergeabilityCheckAttempts: 2,
  });
  return id;
}

describe("background refresh custom migration", () => {
  it("arms only stale matched provider merge receipts", async () => {
    const seeded: { testCase: RepairCase; id: string }[] = [];
    for (const testCase of repairCases)
      seeded.push({ testCase, id: await seedRepairCandidate(testCase) });
    const now = await backfill();
    const rows = await db.select().from(providerEventReceipts);
    for (const { testCase, id } of seeded) {
      expect(
        must(
          rows.find((row) => row.id === id),
          testCase,
        ).repairDueAt,
        testCase,
      ).toEqual(testCase === "stale matched" ? now : null);
    }
    expect(rows.filter((row) => row.repairDueAt !== null)).toHaveLength(1);
  });

  it("arms running CI only on PRs belonging to non-closed tasks", async () => {
    const active = await scaffoldTask(db, { withWorker: false });
    const closed = await scaffoldTask(db, { withWorker: false, taskStatus: "completed" });
    const due = [
      await seedArtifact(active, { ci_build: "running" }),
      await seedArtifact(active, {
        ci_test: "success",
        ci_lint: "running",
        ci_test_err: "running",
      }),
    ];
    const clean = [
      await seedArtifact(active, { ci_build_err: "running" }),
      await seedArtifact(active, { build: "running", prefix_ci_build: "running" }),
      await seedArtifact(active, { ci_build: "success", ci_test: "failure" }),
      await seedArtifact(active, { ci_build: "pending" }),
      await seedArtifact(active, {}),
      await seedArtifact(active, { ci_build: "running" }, { type: "commit" }),
      await seedArtifact(active, { ci_build: "running" }, { prNumber: null }),
      await seedArtifact(closed, { ci_build: "running" }),
    ];
    const now = await backfill();
    const rows = await db.select().from(artifacts);
    for (const id of due)
      expect(
        must(
          rows.find((row) => row.id === id),
          id,
        ).ciNextCheckAt,
      ).toEqual(now);
    for (const id of clean)
      expect(
        must(
          rows.find((row) => row.id === id),
          id,
        ).ciNextCheckAt,
      ).toBeNull();
    expect(rows.every((row) => row.mergeabilityNextCheckAt === null)).toBe(true);
  });

  it("arms checking mergeability only for opted-in PRs and resets eligible attempts", async () => {
    const enabled = await scaffoldTask(db, { withWorker: false });
    const disabled = await scaffoldTask(db, { withWorker: false });
    await db
      .update(projects)
      .set({ nudgeOnMergeConflict: false })
      .where(eq(projects.id, disabled.projectId));
    const due = await seedArtifact(enabled, { merge_conflict: "checking" });
    const clean = [
      await seedArtifact(disabled, { merge_conflict: "checking" }),
      await seedArtifact(enabled, { merge_conflict: "checking" }, { type: "commit" }),
      await seedArtifact(enabled, { merge_conflict: "checking" }, { prNumber: null }),
      await seedArtifact(enabled, { merge_conflict: "true" }),
      await seedArtifact(enabled, { merge_conflict: "false" }),
      await seedArtifact(enabled, {}),
    ];
    const now = await backfill();
    const rows = await db.select().from(artifacts);
    expect(
      must(
        rows.find((row) => row.id === due),
        "checking PR",
      ),
    ).toMatchObject({
      mergeabilityNextCheckAt: now,
      mergeabilityCheckAttempts: 0,
    });
    for (const id of clean)
      expect(
        must(
          rows.find((row) => row.id === id),
          id,
        ),
      ).toMatchObject({
        mergeabilityNextCheckAt: null,
        mergeabilityCheckAttempts: 2,
      });
    expect(rows.every((row) => row.ciNextCheckAt === null)).toBe(true);
  });

  it("moves dirty flags to graph work, heals malformed timestamps and keeps unrelated flags", async () => {
    const accountId = ulid();
    await db
      .insert(accounts)
      .values({ id: accountId, slug: "graph-backfill", createdAt: new Date() });
    const valid = { dirtySince: "2026-10-01T00:00:00.000Z", writtenAt: "2026-10-01T00:00:01.000Z" };
    const offset = {
      dirtySince: "2026-10-01T01:00:00+01:00",
      writtenAt: "2026-10-01T01:00:01+01:00",
    };
    const signals = [
      { name: "valid", signal: valid, valid: true },
      { name: "offset", signal: offset, valid: true },
      { name: "malformed", signal: { ...valid, writtenAt: "bad" }, valid: false },
      {
        name: "invalid calendar",
        signal: { ...valid, dirtySince: "2026-02-30T00:00:00Z" },
        valid: false,
      },
      { name: "missing writtenAt", signal: { dirtySince: valid.dirtySince }, valid: false },
      { name: "missing dirtySince", signal: { writtenAt: valid.writtenAt }, valid: false },
      { name: "empty", signal: {}, valid: false },
      { name: "null", signal: null, valid: false },
      { name: "non-object", signal: "corrupt", valid: false },
    ];
    const seeded: { id: string; valid: boolean; token: string }[] = [];
    for (const [index, testCase] of signals.entries()) {
      const id = ulid();
      const token = `delete-owner-${String(index)}`;
      await db.insert(projects).values({
        id,
        accountId,
        slug: `dirty-${String(index)}`,
        repoUrl: "https://github.com/o/r",
      });
      await db
        .update(projects)
        .set({
          flags: sql`${JSON.stringify({ chunkGraphRefresh: testCase.signal, providerReportDeletionToken: token })}::jsonb`,
        })
        .where(eq(projects.id, id));
      seeded.push({ id, valid: testCase.valid, token });
    }
    const cleanIds = [ulid(), ulid(), ulid()];
    for (const [index, id] of cleanIds.entries()) {
      await db.insert(projects).values({
        id,
        accountId,
        slug: `clean-${String(index)}`,
        repoUrl: "https://github.com/o/r",
        flags:
          index === 0 ? null : index === 1 ? {} : { providerReportDeletionToken: "clean-owner" },
      });
    }
    const now = await backfill();
    const work = await db.select().from(memoryGraphWork);
    expect(work).toHaveLength(signals.length);
    for (const { id, valid: validTimestamps, token } of seeded) {
      expect(
        must(
          work.find((row) => row.projectId === id),
          id,
        ),
      ).toMatchObject({
        dirtySince: validTimestamps ? new Date(valid.dirtySince) : now,
        writtenAt: validTimestamps ? new Date(valid.writtenAt) : now,
        revision: 1,
        availableAt: now,
        claimToken: null,
        claimUntil: null,
      });
      const [project] = await db
        .select({ flags: projects.flags })
        .from(projects)
        .where(eq(projects.id, id));
      expect(must(project, id).flags).toEqual({ providerReportDeletionToken: token });
    }
    for (const [index, id] of cleanIds.entries()) {
      expect(work.some((row) => row.projectId === id)).toBe(false);
      const [project] = await db
        .select({ flags: projects.flags })
        .from(projects)
        .where(eq(projects.id, id));
      expect(must(project, id).flags).toEqual(
        index === 0 ? null : index === 1 ? {} : { providerReportDeletionToken: "clean-owner" },
      );
    }
  });
});
