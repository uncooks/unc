/**
 * Direct memory creates lock the project before allocating from its seq counter.
 * A holder session takes the project row `FOR NO KEY UPDATE`, so concurrent
 * direct creates park before reserving consecutive seqs.
 */
import { eq } from "drizzle-orm";
import { stageWriteHooks } from "@/server/engine/memory/stage-store";
import { allocateMemorySeq } from "@/server/engine/memory/seq";
import {
  seedMemoryStageFixture,
  siblingMemoryStageFixture,
  stagedWrite,
} from "../helpers/memory-stage-postgres";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  MEMORY_VISIBILITY_ALL,
  memories,
  memoryKinds,
  memoryStages,
  memorySeqCounters,
  tasks,
} from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { memoryRouter } from "@/server/trpc/routers/memory";
import {
  buildMcpSession,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  call,
  makeFencedMemoryRunner,
  makeMockServer,
  makeRunTool,
  type ToolResult,
} from "../helpers/memory-tool-harness";
import { deadlockCount } from "../helpers/postgres-lock-probes";

// The concurrency lane never loads the real model: a cold load would outlast
// `waitUntilBlockedBy`.
vi.mock("@/server/engine/memory/embedding/embed", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/engine/memory/embedding/embed")>();
  const vector = (): number[] => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0));
  return {
    ...original,
    embed: (texts: readonly string[]) => Promise.resolve(texts.map(() => vector())),
    embedOne: () => Promise.resolve(vector()),
  };
});

interface SeqFixture {
  scaffold: ScaffoldResult;
  kindId: string;
  kindName: string;
}

function trpcCtx(session: PostgresSession, scaffold: ScaffoldResult) {
  return {
    db: session.db,
    session: {
      session: {
        id: `memory-seq-${scaffold.userId}`,
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: scaffold.userId,
        email: `${scaffold.userId}@example.com`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

function saveHandler(
  session: PostgresSession,
  fixture: SeqFixture,
  source: "client_mcp" | "runtime",
) {
  const mcpSession = buildMcpSession(fixture.scaffold, "coordinator", { source });
  const mock = makeMockServer();
  registerMemoryTools(
    mock.server,
    session.db,
    mcpSession,
    makeRunTool(),
    new Set(),
    undefined,
    true,
    undefined,
    makeFencedMemoryRunner(session.db, mcpSession).runner,
  );
  return (description: string): Promise<ToolResult> =>
    call(mock.handlers, "save_memory", {
      description,
      kind: fixture.kindName,
      content: `Concurrent create ${description} allocates its seq under the project lock.`,
    });
}

function savedSeq(result: ToolResult): number {
  const text = result.content[0]?.text ?? "{}";
  const value = JSON.parse(text.replace(/^version: [^\n]+\n\n?/, "")) as {
    id?: number;
    error?: string;
  };
  if (value.id === undefined) throw new Error(`save_memory failed: ${text}`);
  return value.id;
}

describePostgres("memory seq allocation", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "memory-seq", schema: { kind: "app" } });
    seed = await env.session("seed");
  }, 120_000);

  afterAll(async () => env.destroy());

  async function seedFixture(suffix: string): Promise<SeqFixture> {
    const scaffold = await scaffoldTask(seed.db, { withWorker: false, taskSlug: `seq-${suffix}` });
    const kindId = ulid();
    const kindName = `general-${suffix}`;
    await seed.db.insert(memoryKinds).values({
      id: kindId,
      projectId: scaffold.projectId,
      name: kindName,
      description: "General test memory",
    });
    await seed.db.insert(memories).values({
      id: ulid(),
      projectId: scaffold.projectId,
      kindId,
      seq: 1,
      description: "existing memory",
      content: "Existing fact.",
      visibility: MEMORY_VISIBILITY_ALL,
    });
    return { scaffold, kindId, kindName };
  }

  async function holdProject(projectId: string): Promise<PostgresSession> {
    const holder = await env.session("project holder");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE", [projectId]);
    return holder;
  }

  async function committedSeqs(projectId: string): Promise<number[]> {
    const rows = await env.readCommitted<{ seq: number }>(
      "SELECT seq FROM memories WHERE project_id = $1 ORDER BY seq",
      [projectId],
    );
    return rows.map((row) => row.seq);
  }

  // The holder's release hands every parked writer the project at once. A writer
  // that held it FOR SHARE and upgraded to NO KEY UPDATE would deadlock its peer
  // (masked by `withDbRetry`), so the deadlock counter must not move.
  it("two concurrent PAT save_memory calls commit with distinct seqs", async () => {
    const fixture = await seedFixture("pat");
    const first = await env.session("pat save A");
    const second = await env.session("pat save B");
    const holder = await holdProject(fixture.scaffold.projectId);
    const beforeDeadlocks = await deadlockCount(env, [first, second]);

    const saveA = saveHandler(first, fixture, "client_mcp")("pat A");
    const saveB = saveHandler(second, fixture, "client_mcp")("pat B");
    await env.waitUntilBlockedBy([first, second], holder);
    await holder.query("COMMIT");

    const seqs = [savedSeq(await saveA), savedSeq(await saveB)].sort((a, b) => a - b);
    expect(seqs).toEqual([2, 3]);
    expect(await committedSeqs(fixture.scaffold.projectId)).toEqual([1, 2, 3]);
    expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
  });

  it("two concurrent runtime save_memory calls for different tasks in one project commit with distinct seqs", async () => {
    const fixture = await seedFixture("runtime");
    const sibling = await siblingMemoryStageFixture(seed, fixture);
    // Optional Results route runtime writes to shared memory under the project lock.
    for (const taskId of [fixture.scaffold.taskId, sibling.scaffold.taskId])
      await updateTaskPolicy(seed.db, taskId, { resultRequirement: "optional" });
    const first = await env.session("runtime save A");
    const second = await env.session("runtime save B");
    const holder = await holdProject(fixture.scaffold.projectId);
    const beforeDeadlocks = await deadlockCount(env, [first, second]);

    const saveA = saveHandler(first, fixture, "runtime")("runtime A");
    const saveB = saveHandler(second, sibling, "runtime")("runtime B");
    await env.waitUntilBlockedBy([first, second], holder);
    await holder.query("COMMIT");

    const seqs = [savedSeq(await saveA), savedSeq(await saveB)].sort((a, b) => a - b);
    expect(seqs).toEqual([2, 3]);
    expect(await committedSeqs(fixture.scaffold.projectId)).toEqual([1, 2, 3]);
    expect(await deadlockCount(env, [first, second])).toBe(beforeDeadlocks);
  });

  it("two concurrent tRPC memory.create calls commit with distinct seqs", async () => {
    const fixture = await seedFixture("trpc");
    const first = await env.session("trpc create A");
    const second = await env.session("trpc create B");
    const holder = await holdProject(fixture.scaffold.projectId);

    const create = (session: PostgresSession, description: string) =>
      memoryRouter.createCaller(trpcCtx(session, fixture.scaffold)).create({
        projectId: fixture.scaffold.projectId,
        kindId: fixture.kindId,
        description,
        content: `Concurrent create ${description} allocates its seq under the project lock.`,
      });
    const createA = create(first, "trpc A");
    const createB = create(second, "trpc B");
    await env.waitUntilBlockedBy([first, second], holder);
    await holder.query("COMMIT");

    const seqs = [(await createA).seq, (await createB).seq].sort((a, b) => a - b);
    expect(seqs).toEqual([2, 3]);
    expect(await committedSeqs(fixture.scaffold.projectId)).toEqual([1, 2, 3]);
  });
  it.each(["PAT", "tRPC", "stage"] as const)(
    "bootstraps a missing counter with a staged create racing %s",
    async (other) => {
      const fixture = await seedMemoryStageFixture(seed);
      await seed.db.insert(memories).values({
        id: ulid(),
        projectId: fixture.scaffold.projectId,
        kindId: fixture.kindId,
        seq: 7,
        description: "Explicit shared reservation",
        content: "Shared knowledge",
      });
      await seed.db.insert(memoryStages).values({
        id: ulid(),
        projectId: fixture.scaffold.projectId,
        ownerTaskId: fixture.scaffold.taskId,
        cycle: 1,
        seq: 11,
        op: "create",
        baseKind: "none",
        description: "Explicit stage reservation",
        content: "Staged knowledge",
        kindId: fixture.kindId,
      });
      await seed.db
        .delete(memorySeqCounters)
        .where(eq(memorySeqCounters.projectId, fixture.scaffold.projectId));
      const writer = await env.session("staged seq writer");
      const rival = await env.session("competing seq writer");
      const entered = barrier(),
        release = barrier();
      stageWriteHooks.beforeCommit = async () => {
        entered.release();
        await release.wait;
      };
      const first = stagedWrite(writer, fixture, "save_memory", {
        description: "Staged create",
        content: "A reusable staged fact",
        kind: fixture.kindName,
      });
      const observed = Promise.allSettled([first]);
      let second: Promise<number> | undefined;
      let observedSecond: Promise<PromiseSettledResult<number>[]> | undefined;
      try {
        await entered.wait;
        delete stageWriteHooks.beforeCommit;
        // A second task avoids serializing the staged/staged case on the owner task.
        const rivalFixture =
          other === "stage" ? await siblingMemoryStageFixture(seed, fixture) : fixture;
        second =
          other === "PAT"
            ? saveHandler(rival, fixture, "client_mcp")("PAT rival").then(savedSeq)
            : other === "tRPC"
              ? memoryRouter
                  .createCaller(trpcCtx(rival, fixture.scaffold))
                  .create({
                    projectId: fixture.scaffold.projectId,
                    kindId: fixture.kindId,
                    description: "Human rival",
                    content: "Human reusable fact",
                  })
                  .then((r) => r.seq)
              : stagedWrite(rival, rivalFixture, "save_memory", {
                  description: "Other task",
                  content: "Independent staged fact",
                  kind: fixture.kindName,
                }).then((r) => r.id);
        observedSecond = Promise.allSettled([second]);
        expect(await env.waitUntilBlocked(rival, { operation: second })).toContain(writer.pid);
        expect(
          await env.readCommitted("SELECT * FROM memory_seq_counters WHERE project_id=$1", [
            fixture.scaffold.projectId,
          ]),
        ).toEqual([]);
      } finally {
        delete stageWriteHooks.beforeCommit;
        release.release();
        await observed;
        if (observedSecond) await observedSecond;
      }
      expect([(await first).id, await second].sort((a, b) => a - b)).toEqual([12, 13]);
      expect(
        await env.readCommitted("SELECT next_seq FROM memory_seq_counters WHERE project_id=$1", [
          fixture.scaffold.projectId,
        ]),
      ).toEqual([{ next_seq: 14 }]);
    },
  );

  it("never reuses a committed stage reservation after discard and owner deletion", async () => {
    const fixture = await seedMemoryStageFixture(seed);
    const actor = await env.session("reservation owner");
    const reserved = await stagedWrite(actor, fixture, "save_memory", {
      description: "Reserved knowledge",
      content: "Durable numbering",
      kind: fixture.kindName,
    });
    await seed.db
      .update(memoryStages)
      .set({ status: "discarded" })
      .where(eq(memoryStages.id, reserved.stageId));
    const afterDiscard = await seed.db.transaction((tx) =>
      allocateMemorySeq(tx, fixture.scaffold.projectId),
    );
    await seed.db.delete(tasks).where(eq(tasks.id, fixture.scaffold.taskId));
    const afterDeletion = await seed.db.transaction((tx) =>
      allocateMemorySeq(tx, fixture.scaffold.projectId),
    );
    expect([reserved.id, afterDiscard, afterDeletion]).toEqual([1, 2, 3]);
  });
});
