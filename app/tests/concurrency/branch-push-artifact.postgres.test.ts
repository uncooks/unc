/**
 * Two callers recording the same push.
 *
 * A Result publication pushes the frozen head and records it; the coordinator's
 * own push path records the same branch and sha from its ack. Both run
 * `recordBranchPushArtifact`, whose existence check is only worth anything
 * while the writer holds the task card row. PGlite runs one connection, so the
 * lock can never be seen doing its job there — this belongs on real PostgreSQL.
 */
import { setTestDb } from "@/server/db/client";
import {
  agents,
  artifacts,
  events,
  gitPushRequests,
  projects,
  resultItems,
  resultMemberMergeCommands,
  resultReviews,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { recordBranchPushArtifact } from "@/server/engine/push";
import { projectRepoSelection } from "@/server/engine/repo";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { expectProjectLockBeforeTaskLock, firstTransaction } from "../helpers/postgres-lock-probes";

interface CountRow {
  n: string;
  [key: string]: string;
}

const BRANCH = "unc/publication-race/coordinator";
const HEAD_SHA = "c".repeat(40);

describePostgres("branch-pushed artifact under two racing recorders", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let holder: PostgresSession;
  let logged: PostgresSession;
  const loggedQueries: string[] = [];

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "branch-push", schema: { kind: "app" } });
    session = await env.session("publication recorder");
    holder = await env.session("push recorder");
    logged = await env.session("owned push recorder", {
      onQuery: (query) => {
        loggedQueries.push(query);
      },
    });
    setTestDb(session.db);
  }, 120_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture() {
    const scaffold = await scaffoldTask(session.db, {
      withWorker: false,
      taskStatus: "running",
      taskSlug: `branch-push-${crypto.randomUUID().slice(0, 8)}`,
    });
    await session.db
      .update(projects)
      .set({ forgeRepoId: "7" })
      .where(eq(projects.id, scaffold.projectId));
    const [project] = await session.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, scaffold.projectId));
    if (!project) throw new Error("project missing");
    return { scaffold, project };
  }

  async function pushedCount(taskId: string): Promise<number> {
    const rows = await env.readCommitted<CountRow>(
      `SELECT count(*)::text AS n FROM artifacts
        WHERE task_id = $1 AND type = 'branch-pushed' AND ref_data->>'sha' = $2`,
      [taskId, HEAD_SHA],
    );
    return Number(rows[0]?.n ?? "0");
  }

  async function cardSeq(taskId: string): Promise<number> {
    const [task] = await session.db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    return task?.seq ?? 0;
  }

  it("blocks on the card row and then skips the push a sibling already recorded", async () => {
    const f = await fixture();
    const taskId = f.scaffold.taskId;
    const baseline = await cardSeq(taskId);

    await holder.query("BEGIN");
    const owner = await holder.query<{ project_id: string }>(
      "SELECT project_id FROM tasks WHERE id = $1 FOR KEY SHARE",
      [taskId],
    );
    const projectId = owner[0]?.project_id;
    if (!projectId) throw new Error("missing project owner");
    const serial = await holder.query<{ value: number }>(
      `INSERT INTO project_artifact_serials (project_id, value)
       VALUES ($1, 1)
       ON CONFLICT (project_id) DO UPDATE
       SET value = project_artifact_serials.value + 1
       RETURNING value`,
      [projectId],
    );
    const artifactSeq = serial[0]?.value;
    if (!artifactSeq) throw new Error("missing allocated artifact serial");

    const recording = recordBranchPushArtifact(session.db, {
      taskId,
      project: f.project,
      repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
      agentId: f.scaffold.coordinator.id,
      branch: BRANCH,
      headSha: HEAD_SHA,
      repositoryHeadAdvance: false,
    });

    expect(await env.waitUntilBlocked(session)).toContain(holder.pid);
    expect(await settleState(recording)).toBe("pending");

    await holder.query(
      `INSERT INTO artifacts (id, task_id, project_id, seq, agent_id, type, title, ref_data)
       VALUES ($1, $2, $3, $4, $5, 'branch-pushed', $6, jsonb_build_object('sha', $7::text, 'branch', $6::text, 'message', $8::text, 'repository', jsonb_build_object('provider', 'github', 'host', 'github.com', 'forgeRepoId', '7')))`,
      [
        ulid(),
        taskId,
        projectId,
        artifactSeq,
        f.scaffold.coordinator.id,
        BRANCH,
        HEAD_SHA,
        `Pushed ${BRANCH}`,
      ],
    );
    await holder.query("COMMIT");

    await recording;

    expect(await pushedCount(taskId)).toBe(1);
    // The reservation it took is released, so the sibling's raw insert is the
    // only thing that touched the card.
    expect(await cardSeq(taskId)).toBe(baseline);
    const created = await env.readCommitted<CountRow>(
      `SELECT count(*)::text AS n FROM events
        WHERE task_id = $1 AND event_type = 'ArtifactCreated'`,
      [taskId],
    );
    expect(Number(created[0]?.n ?? "0")).toBe(0);
  });

  it("records once when nothing else holds the card", async () => {
    const f = await fixture();
    const taskId = f.scaffold.taskId;
    const baseline = await cardSeq(taskId);

    await recordBranchPushArtifact(session.db, {
      taskId,
      project: f.project,
      repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
      agentId: f.scaffold.coordinator.id,
      branch: BRANCH,
      headSha: HEAD_SHA,
      repositoryHeadAdvance: false,
    });
    await env.assertNotBlocked(session);

    expect(await pushedCount(taskId)).toBe(1);
    expect(await cardSeq(taskId)).toBeGreaterThan(baseline);
    const created = await session.db
      .select({ eventType: events.eventType })
      .from(events)
      .where(eq(events.taskId, taskId));
    expect(created.filter((row) => row.eventType === "ArtifactCreated")).toHaveLength(1);
  });

  it("locks the project before the task card when the recorder checks ownership", async () => {
    const f = await fixture();
    loggedQueries.length = 0;
    await recordBranchPushArtifact(logged.db, {
      taskId: f.scaffold.taskId,
      project: f.project,
      repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
      agentId: f.scaffold.coordinator.id,
      branch: BRANCH,
      headSha: HEAD_SHA,
      repositoryHeadAdvance: false,
      // Ownership checks read the project FOR SHARE, as the push owner does.
      stillOwned: async (tx) => (await lockProjectRow(tx, f.project.id, "share")) !== null,
    });
    const statements = firstTransaction(loggedQueries);
    expectProjectLockBeforeTaskLock(statements);
    expect(statements.at(-1)).toMatch(/^commit/i);
    expect(await pushedCount(f.scaffold.taskId)).toBe(1);
  });
});

// Independent sessions prove the immutable source check precedes every insertion.
describePostgres("successful push source authority", () => {
  let env: PostgresTestEnv;
  let recorder: PostgresSession;
  let repointer: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "push-source", schema: { kind: "app" } });
    recorder = await env.session("push source recorder");
    repointer = await env.session("push source repointer");
    setTestDb(recorder.db);
  }, 120_000);
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  it.each(["github", "gitlab"] as const)(
    "%s: retry of A's succeeded push after real same-path replacement cannot mint B evidence",
    async (provider) => {
      const { db } = recorder;
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const host = provider === "github" ? "github.com" : "gitlab.example";
      const repoUrl = `https://${host}/o/r`;
      await db
        .update(projects)
        .set({ repoUrl, gitProvider: provider, forgeRepoId: "7" })
        .where(eq(projects.id, s.projectId));
      const { seedProjectGitToken } = await import("../helpers/secrets");
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: s.projectId });
      const { createTestRuntime } = await import("../helpers/runtime-fixtures");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          executionProjectId: s.projectId,
          executionRepo: {
            kind: "git",
            projectId: s.projectId,
            repoUrl,
            gitProvider: provider,
            defaultBranch: "main",
            readOnly: false,
          },
        })
        .where(eq(agents.id, s.coordinator.id));
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project) throw new Error("missing project");
      const { armOriginKeyEffects, preallocateEffectIntents, stableTaskEffectOriginKey } =
        await import("@/server/task-state/effects/arm");
      const { insertGitPushRequest, settleGitPush, GIT_PUSH_IGNORED_REASON } =
        await import("@/server/engine/git-push-requests");
      const pushId = ulid();
      const intents = preallocateEffectIntents([
        { kind: "git_push", target: pushId, payload: { pushId } },
      ]);
      const effectId = intents[0]?.id;
      if (!effectId) throw new Error("missing effect id");
      await db.transaction(async (tx) => {
        await lockProjectRow(tx, s.projectId, "share");
        const [state] = await tx.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        if (!state) throw new Error("missing state");
        await armOriginKeyEffects(
          tx,
          {
            taskId: s.taskId,
            originKey: stableTaskEffectOriginKey("git_push", pushId),
            originCycle: state.cycle,
          },
          intents,
        );
        expect(
          await insertGitPushRequest(tx, {
            pushId,
            origin: "manual",
            taskId: s.taskId,
            project,
            coordinator: { id: s.coordinator.id, branchName: "b1" },
            runtimeId,
            ownerEffectId: effectId,
          }),
        ).toBe("inserted");
      });
      expect(
        (await db.select().from(gitPushRequests).where(eq(gitPushRequests.id, pushId)))[0]
          ?.forgeRepoId,
      ).toBe("7");
      await settleGitPush(db, { pushId, outcome: { state: "succeeded", headSha: HEAD_SHA } });
      const factory = await import("@/server/git/provider");
      const providerSpy = vi
        .spyOn(factory, "createGitProviderForProject")
        .mockRejectedValue(new Error("transient PR lookup failure"));
      try {
        const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
        const { effectRetryClock } = await import("../helpers/effect-retry-clock");
        await runEffectSweep(db, { effectIds: [effectId], limit: 1 });
        expect(providerSpy).toHaveBeenCalledTimes(1);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)))[0]?.state,
        ).toBe("pending");
        const originalArtifacts = await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.taskId, s.taskId));
        expect(originalArtifacts).toHaveLength(1);
        expect(originalArtifacts[0]?.refData.repository).toEqual({
          provider,
          host,
          forgeRepoId: "7",
        });
        const { repointProjectRepository } = await import("@/server/git/webhook-setup");
        const { invalidateAgentExecutionTargets } =
          await import("@/server/engine/agent-execution-repo");
        expect(
          await repointProjectRepository(db, project, { repoUrl, forgeRepoId: "8" }, () =>
            invalidateAgentExecutionTargets(db, { executionProjectId: s.projectId }),
          ),
        ).toBe("ok");
        const [invalidated] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(invalidated).toMatchObject({
          errorType: "execution_repo_invalidated",
          executionGeneration: 1,
        });
        await runEffectSweep(db, {
          effectIds: [effectId],
          limit: 1,
          now: await effectRetryClock(db, { effectIds: [effectId] }),
        });
        expect(providerSpy).toHaveBeenCalledTimes(1);
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId));
        expect(effect).toMatchObject({ state: "dead", lastError: GIT_PUSH_IGNORED_REASON });
        const [currentProject] = await db
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, s.projectId));
        if (!currentProject) throw new Error("missing repointed project");
        const { handleCheckCompletedInTransaction } =
          await import("@/server/integrations/forge/artifact-state");
        const beforeForeignTask = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const beforeForeignState = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        const beforeForeignEffects = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, s.taskId));
        await db.transaction((tx) =>
          handleCheckCompletedInTransaction(tx, currentProject, {
            branchRef: "b1",
            headSha: HEAD_SHA,
            failed: ["foreign-tests"],
            succeeded: [],
          }),
        );
        expect(await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId))).toEqual(
          originalArtifacts,
        );
        expect(await db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual(
          beforeForeignTask,
        );
        expect(await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId))).toEqual(
          beforeForeignState,
        );
        expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).toEqual(
          beforeForeignEffects,
        );
        const failures = await db.select().from(events).where(eq(events.taskId, s.taskId));
        expect(
          failures.filter((row) => row.eventType === "SystemPushFailed").map((row) => row.payload),
        ).toEqual([{ type: "SystemPushFailed", reason: GIT_PUSH_IGNORED_REASON }]);
        expect(failures.filter((row) => row.eventType === "WebhookCheckFailed")).toHaveLength(0);
      } finally {
        providerSpy.mockRestore();
      }
    },
  );

  it("rechecks frozen identity after waiting for the project fence, before allocating any artifact serial", async () => {
    const s = await scaffoldTask(recorder.db, { withWorker: false });
    await recorder.db
      .update(projects)
      .set({ forgeRepoId: "7" })
      .where(eq(projects.id, s.projectId));
    const [project] = await recorder.db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, s.projectId));
    if (!project) throw new Error("missing project");
    await repointer.query("BEGIN");
    try {
      await repointer.query("UPDATE projects SET forge_repo_id = '8' WHERE id = $1", [s.projectId]);
      const recording = recordBranchPushArtifact(recorder.db, {
        taskId: s.taskId,
        project,
        repository: { provider: "github", repoUrl: "https://github.com/o/r", forgeRepoId: "7" },
        agentId: s.coordinator.id,
        branch: "b1",
        headSha: HEAD_SHA,
      });
      expect(await env.waitUntilBlocked(recorder, { operation: recording })).toContain(
        repointer.pid,
      );
      await repointer.query("COMMIT");
      expect(await recording).toBe("not-owned");
      expect(
        await recorder.db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId)),
      ).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT value FROM project_artifact_serials WHERE project_id = $1",
          [s.projectId],
        ),
      ).toEqual([]);
    } finally {
      await repointer.query("ROLLBACK");
    }
  });
});

// The custom deletion is intentionally not a source backfill.
describePostgres("unsupported forge artifact deletion", () => {
  it("deletes only PR/branch artifacts without valid immutable source metadata", async () => {
    const { readFile } = await import("node:fs/promises");
    const env = await createPostgresTestEnv({
      label: "unbound-artifacts",
      schema: { kind: "app" },
    });
    try {
      const session = await env.session("artifact cleanup");
      const s = await scaffoldTask(session.db, { withWorker: false });
      const entries: Pick<typeof artifacts.$inferInsert, "id" | "type" | "refData">[] = [
        { id: "unbound-pr", type: "pr", refData: {} },
        { id: "unbound-branch", type: "branch-pushed", refData: {} },
        { id: "null-source", type: "pr", refData: { repository: null } },
        {
          id: "missing-id",
          type: "pr",
          refData: { repository: { provider: "github", host: "github.com" } },
        },
        {
          id: "bound-pr",
          type: "pr",
          refData: { repository: { provider: "github", host: "github.com", forgeRepoId: "7" } },
        },
        {
          id: "bound-branch",
          type: "branch-pushed",
          refData: { repository: { provider: "gitlab", host: "gitlab.example", forgeRepoId: "8" } },
        },
        { id: "other-artifact", type: "commit", refData: {} },
      ];
      for (const row of entries)
        await session.db.insert(artifacts).values({ ...row, taskId: s.taskId, title: row.id });
      const { seedSubmittedResult } = await import("../helpers/result-fixtures");
      const result = await seedSubmittedResult(session.db, s.taskId, "Artifact cleanup");
      for (const [index, artifactId] of ["unbound-pr", "bound-pr"].entries()) {
        const itemId = `item-${artifactId}`;
        await session.db.insert(resultItems).values({
          id: itemId,
          projectId: s.projectId,
          attemptId: result.attemptId,
          position: index,
          registeredType: "artifact",
          role: "supporting",
          title: artifactId,
          displayMetadata: {},
          artifactTaskId: s.taskId,
          artifactId,
        });
        const reviewId = `review-${artifactId}`;
        await session.db.insert(resultReviews).values({
          id: reviewId,
          projectId: s.projectId,
          taskId: s.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          itemId,
          decision: "accept",
          actorUserId: s.userId,
          ingress: "browser",
          commandId: reviewId,
          requestHash: "a".repeat(64),
          actionRevision: index + 1,
        });
      }
      await session.db.insert(resultMemberMergeCommands).values({
        id: "legacy-artifact-merge",
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
        cycle: 1,
        actorUserId: s.userId,
        commandId: "legacy-artifact-merge",
        requestHash: "b".repeat(64),
        provider: "github",
        prNumber: 42,
        branch: "b1",
        submittedHeadSha: HEAD_SHA,
        state: "committed",
        reviewId: "review-unbound-pr",
        committedAt: new Date(),
        acceptedHeadSha: HEAD_SHA,
        mergeSha: HEAD_SHA,
      });
      const beforeTask = await session.db.select().from(tasks).where(eq(tasks.id, s.taskId));
      const beforeState = await session.db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, s.taskId));
      const migration = await readFile(
        "drizzle/migrations/20261027170008_goal_data_repairs/migration.sql",
        "utf8",
      );
      await session.query(migration);
      expect((await session.db.select().from(resultItems)).map((row) => row.id)).toEqual([
        "item-bound-pr",
      ]);
      expect((await session.db.select().from(resultReviews)).map((row) => row.id)).toEqual([
        "review-bound-pr",
      ]);
      expect(await session.db.select().from(resultMemberMergeCommands)).toEqual([]);
      expect(await session.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual(
        beforeTask,
      );
      expect(
        await session.db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)),
      ).toEqual(beforeState);
      expect(
        (await session.db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId)))
          .map((row) => row.id)
          .sort(),
      ).toEqual(["bound-branch", "bound-pr", "other-artifact"]);
      await session.query(migration);
      expect((await session.db.select().from(resultItems)).map((row) => row.id)).toEqual([
        "item-bound-pr",
      ]);
      expect((await session.db.select().from(resultReviews)).map((row) => row.id)).toEqual([
        "review-bound-pr",
      ]);
      expect(await session.db.select().from(resultMemberMergeCommands)).toEqual([]);
      expect(await session.db.select().from(tasks).where(eq(tasks.id, s.taskId))).toEqual(
        beforeTask,
      );
      expect(
        await session.db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)),
      ).toEqual(beforeState);
      expect(
        (await session.db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId)))
          .map((row) => row.id)
          .sort(),
      ).toEqual(["bound-branch", "bound-pr", "other-artifact"]);
    } finally {
      await env.destroy();
    }
  }, 120_000);
});
