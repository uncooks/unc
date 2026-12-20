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
import { artifacts, events, projectGitRemotes, tasks } from "@/server/db/schema";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import { recordBranchPushArtifact } from "@/server/engine/push";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import type { Tx } from "@/server/task-state/tx";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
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

async function exactRecorder(session: PostgresSession, provider: "github" | "gitlab" = "github") {
  const host = provider === "github" ? "github.com" : "gitlab.example";
  const repoUrl = `https://${host}/o/r`;
  const scaffold = await scaffoldTask(session.db, {
    withWorker: false,
    taskStatus: "running",
    taskSlug: `branch-push-${crypto.randomUUID().slice(0, 8)}`,
    repository: { repoUrl, forgeRepoId: "7" },
  });
  const remote = await defaultProjectRemote(session.db, scaffold);
  if (!remote) throw new Error("Missing attachment");
  const project = { id: scaffold.projectId };
  const stillOwned = async (tx: Tx) => {
    const [current] = await tx
      .select({ attachment: projectGitRemotes, base: tasks.baseBranch })
      .from(tasks)
      .innerJoin(projectGitRemotes, eq(tasks.remoteId, projectGitRemotes.id))
      .where(eq(tasks.id, scaffold.taskId))
      .for("share", { of: projectGitRemotes });
    return (
      current?.attachment.id === remote.id &&
      current.attachment.projectId === project.id &&
      current.attachment.state === "attached" &&
      current.attachment.gitProvider === provider &&
      current.attachment.forgeRepoId === "7" &&
      current.attachment.repoUrl === repoUrl &&
      current.base === "main"
    );
  };
  return {
    scaffold,
    remote,
    project,
    input: {
      taskId: scaffold.taskId,
      project,
      repository: { provider, repoUrl, forgeRepoId: "7" },
      agentId: scaffold.coordinator.id,
      branch: BRANCH,
      headSha: HEAD_SHA,
      repositoryHeadAdvance: false,
      stillOwned,
    },
  };
}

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
    const f = await exactRecorder(session);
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

    const recording = recordBranchPushArtifact(session.db, f.input);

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
    const f = await exactRecorder(session);
    const taskId = f.scaffold.taskId;
    const baseline = await cardSeq(taskId);

    await recordBranchPushArtifact(session.db, f.input);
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
    const f = await exactRecorder(session);
    loggedQueries.length = 0;
    await recordBranchPushArtifact(logged.db, {
      ...f.input,
      stillOwned: async (tx) =>
        (await lockProjectRow(tx, f.project.id, "share")) !== null &&
        (await f.input.stillOwned(tx)),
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
    "%s: replay of a succeeded push cannot attribute A's commit to a same-path replacement",
    async (provider) => {
      const fixture = await exactRecorder(recorder, provider);
      const { db } = recorder;
      expect(await recordBranchPushArtifact(db, fixture.input)).toBe("recorded");
      const original = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.taskId, fixture.scaffold.taskId));
      expect(original).toMatchObject([
        {
          refData: {
            repository: { provider, host: new URL(fixture.remote.origin).host, forgeRepoId: "7" },
          },
        },
      ]);

      // The saved URL is unchanged; the attachment's identity is not interchangeable.
      await repointer.db.transaction(async (tx) => {
        await lockProjectRow(tx, fixture.project.id, "no key update");
        await tx
          .update(projectGitRemotes)
          .set({ state: "quarantined", isDefault: false })
          .where(eq(projectGitRemotes.id, fixture.remote.id));
      });
      const before = await db
        .select()
        .from(events)
        .where(eq(events.taskId, fixture.scaffold.taskId));
      expect(await recordBranchPushArtifact(db, fixture.input)).toBe("not-owned");
      expect(
        await db.select().from(artifacts).where(eq(artifacts.taskId, fixture.scaffold.taskId)),
      ).toEqual(original);
      expect(
        await db.select().from(events).where(eq(events.taskId, fixture.scaffold.taskId)),
      ).toEqual(before);
    },
  );

  it("rechecks the frozen attachment after waiting on the project fence and allocates no artifact serial", async () => {
    const fixture = await exactRecorder(recorder);
    const { taskId } = fixture.scaffold;
    await repointer.query("BEGIN");
    try {
      await repointer.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [
        fixture.project.id,
      ]);
      await repointer.query(
        "UPDATE project_git_remotes SET state = 'quarantined', is_default = false WHERE id = $1",
        [fixture.remote.id],
      );
      const recording = recordBranchPushArtifact(recorder.db, fixture.input);
      expect(await env.waitUntilBlocked(recorder, { operation: recording })).toContain(
        repointer.pid,
      );
      await repointer.query("COMMIT");
      expect(await recording).toBe("not-owned");
      expect(
        await recorder.db.select().from(artifacts).where(eq(artifacts.taskId, taskId)),
      ).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT value FROM project_artifact_serials WHERE project_id = $1",
          [fixture.project.id],
        ),
      ).toEqual([{ value: 0 }]);
    } finally {
      await repointer.query("ROLLBACK");
    }
  });
});
