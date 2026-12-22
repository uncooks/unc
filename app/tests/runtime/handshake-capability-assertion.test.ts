import * as userSignals from "@/server/engine/user-signals";
/** Optional host capabilities and toolchain retention. */
import { eq, sql } from "drizzle-orm";
import { agents, projects, runtimes, type AgentExecutionRepo } from "@/server/db/schema";
import {
  readToolchainsConfiguration,
  sendConfigureToolchains,
} from "@/server/runtime/toolchains-sync";
import { scaffoldTask } from "../helpers/fixtures";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { trace } from "@opentelemetry/api";
import { completeTestHandshake as handleHandshakeSignal } from "../helpers/runtime-admission";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  markRuntimeReady,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  stubRuntimeSocketForTests,
} from "@/server/runtime/connection";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { TOOLCHAINS_CAPABILITY } from "@/server/runtime/protocol";
import { TEST_CONNECTION_ID, testSignalContext } from "../helpers/runtime-signal";

function fakeCtx(): RuntimeSignalContext {
  return testSignalContext({ runtimeId: null, acceptHandshake: vi.fn(() => true) });
}

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  vi.spyOn(userSignals, "publishForRuntime").mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function handshake(capabilities: readonly string[] | undefined) {
  const { db, pglite } = await createTestDatabase();
  try {
    const { runtimeId, apiKey } = await createTestRuntime(db, {
      accountId: crypto.randomUUID(),
    });
    const span = trace.getTracer("test").startSpan("test");
    await handleHandshakeSignal(
      db,
      {
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        apiKey,
        version: "0.0.0-test",
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
        ...(capabilities === undefined ? {} : { capabilities }),
      },
      fakeCtx(),
      span,
    );
    span.end();
    const [persisted] = await db
      .select({ capabilities: runtimes.capabilities })
      .from(runtimes)
      .where(eq(runtimes.id, runtimeId));
    expect(persisted?.capabilities).toEqual([...(capabilities ?? [])]);
    return runtimeId;
  } finally {
    await destroyTestDatabase(pglite);
  }
}

it("persists optional host capability advertisements", async () => {
  await handshake([TOOLCHAINS_CAPABILITY]);
  await handshake(undefined);
});

describe("toolchain worktree retention scope", () => {
  const verifiedOwner = {
    provider: "github",
    forgeOrigin: "https://github.com",
    repositoryId: "7",
  } as const;

  it("uses Git agent ownership, snapshot URLs and conservative aggregation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { runtimeId: otherRuntime } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      async function seed(repoUrl: string, days: number | null, assignedRuntime = runtimeId) {
        const task = await scaffoldTask(db, {
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: assignedRuntime },
          repository: { repoUrl, forgeRepoId: verifiedOwner.repositoryId },
        });
        await db
          .update(projects)
          .set({ taskDataRetentionDays: days })
          .where(eq(projects.id, task.projectId));
        await db
          .update(agents)
          .set({
            executionRepo: {
              kind: "git",
              projectId: task.projectId,
              repoUrl,
              effectiveRepoUrl: repoUrl,
              gitProvider: "github",
              defaultBranch: "main",
              readOnly: false,
              verifiedOwner,
            },
          })
          .where(eq(agents.id, task.coordinator.id));
        return task;
      }
      const linked = await seed("https://github.com/org/max", 7);
      await seed("https://github.com/org/max", 45);
      await seed("https://github.com/org/max", null, otherRuntime);
      await seed("https://github.com/org/scoped", 7);
      const neverUsed = await seed("https://github.com/org/scoped", null);
      await db
        .update(agents)
        .set({ runtimeId: null })
        .where(eq(agents.id, neverUsed.coordinator.id));
      await seed("https://github.com/org/conservative", 7);
      const blank = await seed("https://github.com/org/conservative", null);
      await db.update(agents).set({ worktreePath: "" }).where(eq(agents.id, blank.coordinator.id));

      const snap: AgentExecutionRepo = {
        kind: "git",
        projectId: linked.projectId,
        repoUrl: "https://github.com/org/captured.git",
        effectiveRepoUrl: "https://github.com/org/captured.git",
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: true,
        verifiedOwner,
      };
      const host = await seed("https://github.com/org/host", 90);
      await db
        .update(agents)
        .set({ executionRepo: snap })
        .where(eq(agents.id, host.coordinator.id));
      const scratch = await seed("https://github.com/org/scratch", 10);
      await db
        .update(agents)
        .set({
          executionRepo: { kind: "scratch", projectId: scratch.projectId, readOnly: false },
        })
        .where(eq(agents.id, scratch.coordinator.id));

      expect((await readToolchainsConfiguration(db, runtimeId)).repoRetentionDays).toEqual([
        { repoUrl: "https://github.com/org/captured.git", verifiedOwner, days: 7 },
        { repoUrl: "https://github.com/org/conservative", verifiedOwner, days: null },
        { repoUrl: "https://github.com/org/max", verifiedOwner, days: 45 },
        { repoUrl: "https://github.com/org/scoped", verifiedOwner, days: 7 },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["missing owner", "scope exceeds the key cap"])(
    "does not send or retry when %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const { runtimeId } = await createTestRuntime(db, {
          accountId: crypto.randomUUID(),
        });
        const task = await scaffoldTask(db, { withWorker: false });
        const authority = registerStubRuntimeSocket(runtimeId, [TOOLCHAINS_CAPABILITY]);
        markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
        const socket = stubRuntimeSocketForTests(runtimeId);
        if (!socket) throw new Error("stub runtime socket missing");
        const send = vi.spyOn(socket, "send");
        if (failure === "missing owner") {
          await db
            .update(agents)
            .set({
              runtimeId,
              executionRepo: {
                kind: "git",
                projectId: task.projectId,
                repoUrl: "https://github.com/org/unverified",
                gitProvider: "github",
                defaultBranch: "main",
                readOnly: false,
              },
            })
            .where(eq(agents.id, task.coordinator.id));
        } else {
          await db.execute(sql`
        insert into agents (task_id, role_id, runtime_id, state, agent_config, worktree_path,
                            branch_name, wire_name, instance_index, execution_repo)
        select task_id, role_id, ${runtimeId}, 'unknown', agent_config, '', '', 'repo-' || n, n + 1,
               jsonb_build_object('kind', 'git', 'projectId', ${task.projectId}::text,
                                  'gitProvider', 'github', 'defaultBranch', 'main',
                                  'readOnly', false,
                                  'verifiedOwner', ${JSON.stringify(verifiedOwner)}::jsonb,
                                  'effectiveRepoUrl', 'https://github.com/org/repo-' || n,
                                  'repoUrl', 'https://github.com/org/repo-' || n)
        from agents cross join generate_series(1, 16385) as n
        where id = ${task.coordinator.id}
        `);
        }
        const sleep = vi.fn(() => Promise.reject(new Error("unexpected retry")));
        await sendConfigureToolchains(runtimeId, authority, { db, sleep });
        expect(error).toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(sleep).not.toHaveBeenCalled();
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
