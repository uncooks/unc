import * as userSignals from "@/server/engine/user-signals";
/** Optional host capabilities and toolchain retention. */
import { eq, sql } from "drizzle-orm";
import { agents, projects, runtimes, type AgentExecutionRepo } from "@/server/db/schema";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { normalizeRepoName } from "@/lib/repo-name";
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
  it("normalizes repo names using the same fixture as Rust", () => {
    const repoNames = z
      .array(z.strictObject({ url: z.string(), key: z.string() }))
      .parse(
        JSON.parse(
          readFileSync(
            new URL("../../../runtime/tests/fixtures/repo-names.json", import.meta.url),
            "utf8",
          ),
        ),
      );
    expect(repoNames.length).toBeGreaterThan(0);
    for (const { url, key } of repoNames) expect(normalizeRepoName(url), url).toBe(key);
  });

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
        });
        await db
          .update(projects)
          .set({ repoUrl, taskDataRetentionDays: days })
          .where(eq(projects.id, task.projectId));
        await db
          .update(agents)
          .set({ executionRepo: null })
          .where(eq(agents.id, task.coordinator.id));
        return task;
      }
      const linked = await seed("https://github.com/org/max", 7);
      await seed("https://github.com/org/max.git", 45);
      await seed("https://github.com/org/max", null, otherRuntime);
      await seed("https://github.com/org/scoped", 7);
      const neverUsed = await seed("https://github.com/org/scoped", null);
      await db
        .update(agents)
        .set({ runtimeId: null })
        .where(eq(agents.id, neverUsed.coordinator.id));
      await seed("https://github.com/org/conservative", 7);
      const blank = await seed("https://github.com/org/conservative.git", null);
      await db.update(agents).set({ worktreePath: "" }).where(eq(agents.id, blank.coordinator.id));

      const snap: AgentExecutionRepo = {
        kind: "git",
        projectId: linked.projectId,
        repoUrl: "https://github.com/org/captured.git",
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: true,
      };
      const host = await seed("https://github.com/org/host", 90);
      await db
        .update(agents)
        .set({ executionRepo: snap })
        .where(eq(agents.id, host.coordinator.id));
      const missing = await seed("https://github.com/org/removed", null);
      await db
        .update(agents)
        .set({ executionRepo: { ...snap, projectId: "deleted-project" } })
        .where(eq(agents.id, missing.coordinator.id));
      const scratch = await seed("https://github.com/org/scratch", 10);
      await db
        .update(agents)
        .set({
          executionRepo: { kind: "scratch", projectId: scratch.projectId, readOnly: false },
        })
        .where(eq(agents.id, scratch.coordinator.id));

      expect((await readToolchainsConfiguration(db, runtimeId)).repoRetentionDays).toEqual([
        { repo: "github.com-org-captured", days: 7 },
        { repo: "github.com-org-conservative", days: null },
        { repo: "github.com-org-max", days: 45 },
        { repo: "github.com-org-scoped", days: 7 },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails closed without dispatching a truncated map over 16,384 keys", async () => {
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
      await db.execute(sql`
        insert into agents (task_id, role_id, runtime_id, state, agent_config, worktree_path,
                            branch_name, wire_name, instance_index, execution_repo)
        select task_id, role_id, ${runtimeId}, 'unknown', agent_config, '', '', 'repo-' || n, n + 1,
               jsonb_build_object('kind', 'git', 'projectId', ${task.projectId}::text,
                                  'repoUrl', 'https://example.test/org/repo-' || n)
        from agents cross join generate_series(1, 16385) as n
        where id = ${task.coordinator.id}
      `);
      const sleep = vi.fn(() => Promise.reject(new Error("unexpected retry")));
      await sendConfigureToolchains(runtimeId, authority, { db, sleep });
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("16384 repository keys; not sending ConfigureToolchains"),
      );
      expect(send).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
    } finally {
      resetRuntimeConnectionsForTests();
      await destroyTestDatabase(pglite);
    }
  });
});
