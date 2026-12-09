/**
 * The diff router's two reads must prove BOTH halves of their input.
 *
 * `projectId` is what the access check reads and `taskId` is what the query
 * reads; a caller who is a member of project A can therefore pass A's id
 * alongside a task from project B and, without the second check, read B's
 * diffs. Each read must verify that the task belongs to the project used for
 * authorization.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";

describe("diff router — cross-project access", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let mine: ScaffoldResult;
  let theirs: ScaffoldResult;
  let caller: ReturnType<typeof appRouter.createCaller>;
  let outsider: ReturnType<typeof appRouter.createCaller>;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const auth = await getAuth();

    const owner = await signUpAndCreateOrganization({
      auth,
      email: "diff-owner@example.com",
      password: "password12345",
      handle: "diff-owner",
      organizationHandle: "diff-owner-org",
    });
    mine = await scaffoldTask(db, {
      accountId: owner.organizationId,
      userId: owner.userId,
      taskNumber: 71,
      taskSlug: "diff-mine",
    });

    const other = await signUpAndCreateOrganization({
      auth,
      email: "diff-other@example.com",
      password: "password12345",
      handle: "diff-other",
      organizationHandle: "diff-other-org",
    });
    theirs = await scaffoldTask(db, {
      accountId: other.organizationId,
      userId: other.userId,
      taskNumber: 72,
      taskSlug: "diff-theirs",
    });

    const ctx = await createTRPCContext(owner.headers);
    ctx.db = db;
    caller = appRouter.createCaller(ctx);

    const outsiderCtx = await createTRPCContext(other.headers);
    outsiderCtx.db = db;
    outsider = appRouter.createCaller(outsiderCtx);
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("getScopeDiff refuses a taskId from another project", async () => {
    await expect(
      caller.diff.getScopeDiff({
        // A project this caller really is a member of…
        projectId: mine.projectId,
        // …paired with a task that is not in it.
        taskId: theirs.taskId,
        scope: "commit",
        sha: "7094b08",
      }),
    ).rejects.toThrow(/Task not found/);
  });

  it("getSnapshotContent refuses a taskId from another project", async () => {
    await expect(
      caller.diff.getSnapshotContent({
        projectId: mine.projectId,
        taskId: theirs.taskId,
        snapshotId: "missing-snapshot",
        side: "old",
        path: "app/src/x.ts",
      }),
    ).rejects.toThrow(/Task not found/);
  });

  it("getFileDiff refuses a taskId from another project", async () => {
    await expect(
      caller.diff.getFileDiff({
        projectId: mine.projectId,
        taskId: theirs.taskId,
        snapshotId: "missing-snapshot",
        path: "app/src/x.ts",
      }),
    ).rejects.toThrow(/Task not found/);
  });

  it("getScopeDiff refuses an agentId belonging to another task", async () => {
    const foreign = theirs.worker ?? theirs.coordinator;
    await expect(
      caller.diff.getScopeDiff({
        projectId: mine.projectId,
        taskId: mine.taskId,
        // Scope `uncommitted` is the one that honours the id at all, so it is
        // the one where a foreign id could read another task's worktree.
        scope: "uncommitted",
        agentId: foreign.id,
      }),
    ).rejects.toThrow(/Agent not found/);
  });

  it("getScopeDiff refuses a project the caller is not a member of", async () => {
    await expect(
      outsider.diff.getScopeDiff({
        projectId: mine.projectId,
        taskId: mine.taskId,
        scope: "task",
      }),
    ).rejects.toThrow(/Project not found/);
  });

  it("getSnapshotContent refuses a project the caller is not a member of", async () => {
    await expect(
      outsider.diff.getSnapshotContent({
        projectId: mine.projectId,
        taskId: mine.taskId,
        snapshotId: "missing-snapshot",
        side: "old",
        path: "app/src/x.ts",
      }),
    ).rejects.toThrow(/Project not found/);
  });

  it("getFileDiff refuses a project the caller is not a member of", async () => {
    await expect(
      outsider.diff.getFileDiff({
        projectId: mine.projectId,
        taskId: mine.taskId,
        snapshotId: "missing-snapshot",
        path: "app/src/x.ts",
      }),
    ).rejects.toThrow(/Project not found/);
  });

  it("accepts a matching project/task pair", async () => {
    // No runtime and no reachable provider in this fixture, so every tier
    // declines — but it must decline with an EMPTY RESULT, not an error. A
    // reviewer opening a task whose runtime is gone sees an empty diff, not a
    // 500.
    const result = await caller.diff.getScopeDiff({
      projectId: mine.projectId,
      taskId: mine.taskId,
      scope: "commit",
      sha: "7094b08",
    });
    expect(result.files).toEqual([]);
    expect(result.snapshotId).toBeNull();
  });

  it("scope commit without a sha is rejected outright", async () => {
    await expect(
      caller.diff.getScopeDiff({
        projectId: mine.projectId,
        taskId: mine.taskId,
        scope: "commit",
      }),
    ).rejects.toThrow(/Commit SHA required/);
  });
});
