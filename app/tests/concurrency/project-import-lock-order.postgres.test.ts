import { attachFixtureRepository } from "../helpers/fixtures";
/**
 * Project import against a runtime `save_memory` in the target project.
 *
 * Import locks the project FOR NO KEY UPDATE first, inserts memories at seqs
 * past the committed max, then writes guardrail settings on the project. A
 * running runtime save stages a private head. Both writers reserve from the
 * project sequence allocator, so the stage waits for import's reservation and
 * then takes a distinct seq without publishing shared memory.
 */
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setTestDb } from "@/server/db/client";
import { agents, memories, memoryKinds, projects, runtimes } from "@/server/db/schema";
import { registerMemoryTools } from "@/server/mcp/tools/memory";
import { projectTransferRouter } from "@/server/trpc/routers/project-transfer";
import { seedProjectGitToken } from "../helpers/secrets";
import { buildMcpSession, mcpTaskState, scaffoldTask } from "../helpers/fixtures";
import {
  call,
  makeFencedMemoryRunner,
  makeMockServer,
  makeRunTool,
} from "../helpers/memory-tool-harness";
import {
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  installAttemptCounter,
  installTriggerGate,
  nowaitProbe,
} from "../helpers/postgres-lock-probes";

const fakeEmbedding = vi.hoisted(
  () => (): number[] => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0)),
);

vi.mock("@/server/engine/memory/embedding/embed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: string[]) => Promise.resolve(texts.map(() => fakeEmbedding())),
  embedOne: () => Promise.resolve(fakeEmbedding()),
}));

const IMPORT_MARKER = "imported lock order marker";
const SAVE_MARKER = "runtime save during import";

describePostgres("project import lock order", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixtureCount = 0;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "project_import_order", schema: { kind: "app" } });
    seeder = await env.session("import order seeder");
    setTestDb(seeder.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  function callerFor(
    db: PostgresSession["db"],
    scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
  ) {
    const now = new Date();
    return projectTransferRouter.createCaller({
      db,
      session: {
        session: {
          id: `sess-${ulid()}`,
          userId: scaffold.userId,
          expiresAt: new Date(now.getTime() + 86_400_000),
          token: "test",
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
  }

  /**
   * Target: a scaffolded project with a runtime-connected coordinator and one
   * committed memory at seq 1. Source: a project in the same account with one
   * global memory and poll guardrail settings, exported to a ZIP.
   */
  async function importFixture() {
    fixtureCount += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskSlug: `import-order-${String(fixtureCount)}`,
    });
    const kindName = `general-${ulid()}`;
    const kindId = ulid();
    await seeder.db.insert(memoryKinds).values({
      id: kindId,
      projectId: scaffold.projectId,
      name: kindName,
      description: "General test memory",
    });
    await seeder.db.insert(memories).values({
      id: ulid(),
      projectId: scaffold.projectId,
      kindId,
      seq: 1,
      description: "committed target memory",
      content: "Committed before the import.",
    });
    const runtimeId = `runtime-${ulid()}`;
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: scaffold.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
      ],
    });
    await seeder.db
      .update(agents)
      .set({ runtimeId, executionGeneration: 0 })
      .where(eq(agents.id, scaffold.coordinator.id));

    const sourceId = ulid();
    await seeder.db.insert(projects).values({
      id: sourceId,
      slug: `import-source-${sourceId.toLowerCase()}`,
      accountId: scaffold.accountId,
      pollGuardrailSettings: {
        version: 1,
        revision: 3,
        mode: "nudge",
        audienceMask: 5,
        windowMs: 45_000,
        nudgeThreshold: 5,
        interruptThreshold: 7,
        interruptDelayMs: 700,
      },
    });
    await attachFixtureRepository(
      seeder.db,
      { accountId: scaffold.accountId, projectId: sourceId },
      { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
    );

    await seedProjectGitToken(seeder.db, {
      accountId: scaffold.accountId,
      projectId: sourceId,
      plaintext: "synthetic-import-git-token",
    });
    const sourceKindId = ulid();
    await seeder.db.insert(memoryKinds).values({
      id: sourceKindId,
      projectId: sourceId,
      name: kindName,
      description: "General test memory",
    });
    await seeder.db.insert(memories).values({
      id: ulid(),
      projectId: sourceId,
      kindId: sourceKindId,
      seq: 1,
      description: IMPORT_MARKER,
      content: "Carried over by the import.",
    });
    const { zipBase64 } = await callerFor(seeder.db, scaffold).export({ projectId: sourceId });

    const session = buildMcpSession(scaffold, "coordinator", {
      agentRuntimeId: runtimeId,
      executionGeneration: 0,
      taskState: mcpTaskState("running"),
      source: "runtime",
    });
    return { scaffold, kindName, zipBase64, session };
  }

  type ImportFixture = Awaited<ReturnType<typeof importFixture>>;

  function runtimeSave(db: PostgresSession["db"], fixture: ImportFixture) {
    const runner = makeFencedMemoryRunner(db, fixture.session);
    const mock = makeMockServer();
    registerMemoryTools(
      mock.server,
      db,
      fixture.session,
      makeRunTool(),
      new Set(),
      undefined,
      false,
      undefined,
      runner.runner,
    );
    const saving = call(mock.handlers, "save_memory", {
      description: SAVE_MARKER,
      kind: fixture.kindName,
      content: "Saved while the import is open.",
    });
    return { saving, runner };
  }

  async function memorySeqs(projectId: string) {
    return env.readCommitted<{ description: string; seq: number }>(
      `SELECT description, seq FROM memories WHERE project_id = $1 ORDER BY seq`,
      [projectId],
    );
  }

  it("import holds the project before its first memory insert", async () => {
    const fixture = await importFixture();
    const keeper = await env.session("import order keeper");
    const importer = await env.session("import order importer");
    const prober = await env.session("import order prober");
    const gate = await installTriggerGate(
      keeper,
      "memories",
      "INSERT",
      `NEW.description = '${IMPORT_MARKER}' AND NEW.project_id = '${fixture.scaffold.projectId}'`,
    );
    await gate.close();
    const importing = callerFor(importer.db, fixture.scaffold).import({
      projectId: fixture.scaffold.projectId,
      zipBase64: fixture.zipBase64,
    });
    try {
      await env.waitUntilBlocked(importer);
      expect(
        await nowaitProbe(prober, `SELECT 1 FROM projects WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [
          fixture.scaffold.projectId,
        ]),
      ).toBe("locked");
    } finally {
      await gate.open();
    }
    const summary = await importing;
    expect(summary.memories.created).toBe(1);
    expect(summary.pollGuardrailSettings.updated).toBe(true);
    await gate.drop();
  });

  it("import and a runtime save commit once each with distinct seqs", async () => {
    const fixture = await importFixture();
    const keeper = await env.session("import race keeper");
    const importer = await env.session("import race importer");
    const saver = await env.session("import race saver");
    const deadlocksBefore = await env.readCommitted<{ deadlocks: number }>(
      "SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname = current_database()",
    );
    const importAttempts = await installAttemptCounter(
      keeper,
      "memories",
      "INSERT",
      `NEW.description = '${IMPORT_MARKER}' AND NEW.project_id = '${fixture.scaffold.projectId}'`,
    );
    const saveAttempts = await installAttemptCounter(
      keeper,
      "memory_stages",
      "INSERT",
      `NEW.description = '${SAVE_MARKER}' AND NEW.project_id = '${fixture.scaffold.projectId}'`,
    );
    // AFTER INSERT: import parks with its first memory written at seq 2.
    const gate = await installTriggerGate(
      keeper,
      "memories",
      "INSERT",
      `NEW.description = '${IMPORT_MARKER}' AND NEW.project_id = '${fixture.scaffold.projectId}'`,
      "AFTER",
    );
    await gate.close();
    const importing = callerFor(importer.db, fixture.scaffold).import({
      projectId: fixture.scaffold.projectId,
      zipBase64: fixture.zipBase64,
    });
    let save: ReturnType<typeof runtimeSave>;
    try {
      await env.waitUntilBlocked(importer);
      save = runtimeSave(saver.db, fixture);
      await env.waitUntilBlockedBy([saver], importer);
    } finally {
      await gate.open();
    }
    const [imported, saved] = await Promise.allSettled([importing, save.saving]);
    for (const result of [imported, saved]) {
      if (result.status === "rejected") {
        const error =
          result.reason instanceof Error ? result.reason : new Error(String(result.reason));
        expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
        throw error;
      }
    }
    if (saved.status !== "fulfilled" || imported.status !== "fulfilled")
      throw new Error("unreachable");
    expect(saved.value.isError).not.toBe(true);
    for (const error of save.runner.errors) expect(pgErrorInfo(error).code).not.toBe("40P01");
    expect(imported.value.memories.created).toBe(1);
    expect(await importAttempts.count()).toBe(1);
    expect(await saveAttempts.count()).toBe(1);
    const deadlocksAfter = await env.readCommitted<{ deadlocks: number }>(
      "SELECT deadlocks::int AS deadlocks FROM pg_stat_database WHERE datname = current_database()",
    );
    expect(deadlocksAfter[0]?.deadlocks).toBe(deadlocksBefore[0]?.deadlocks);
    expect(await memorySeqs(fixture.scaffold.projectId)).toEqual([
      { description: "committed target memory", seq: 1 },
      { description: IMPORT_MARKER, seq: 2 },
    ]);
    expect(
      await env.readCommitted<{ description: string; seq: number; status: string }>(
        "SELECT description, seq, status FROM memory_stages WHERE owner_task_id = $1 ORDER BY seq",
        [fixture.scaffold.taskId],
      ),
    ).toEqual([{ description: SAVE_MARKER, seq: 3, status: "pending" }]);
    await gate.drop();
    await importAttempts.drop();
    await saveAttempts.drop();
  });
});
