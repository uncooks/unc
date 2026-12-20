import type { LocalReadySession } from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agents, gitPushRequests, projects } from "@/server/db/schema";
import { driveGitPush, insertGitPushRequest } from "@/server/engine/git-push-requests";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { setGitPatAccess } from "@/server/git/pat-lifecycle";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { hostExecutionTarget, scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { seedTestGitPat } from "../helpers/secrets";

const runtimeSessions = new Map<string, LocalReadySession>();
vi.mock("@/server/runtime/connection", async (original) => {
  const actual = await original<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  const ready = () => [...runtimeSessions.values()];
  return {
    ...currentRuntimeConnectionMock(actual, {
      runtimeHasCapability: vi.fn(() => true),
      authorityForRuntime: (runtimeId) => {
        const session = runtimeSessions.get(runtimeId);
        return session
          ? sessionAuthority(runtimeId, session.connectionId, session.activeConnectionSeq)
          : null;
      },
    }),
    localReadySessions: ready,
    readyRuntimeSessions: ready,
  };
});
vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

describePostgres("attachment connection coverage fence", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let writer: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "connection_coverage", schema: { kind: "app" } });
    seed = await env.session("fixture");
    first = await env.session("dispatch");
    writer = await env.session("coverage writer");
    runtimeSessions.clear();
    vi.mocked(sendRuntimeCommand).mockReset();
  }, 120_000);

  afterEach(async () => {
    await env.destroy();
  });

  async function fixture() {
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      coordinatorState: "idle",
      repository: { repoUrl: "https://github.com/o/fence", forgeRepoId: "7" },
    });
    const repository = await defaultProjectRemote(seed.db, s);
    if (!repository) throw new Error("Missing attachment");
    const ref = { accountId: s.accountId, projectId: s.projectId, remoteId: repository.id };
    const integrate = () =>
      seedTestGitPat(seed.db, {
        accountId: s.accountId,
        gitProvider: "github",
        origin: repository.origin,
        projectIds: [s.projectId],
        repositories: [repository],
      });
    const integrationId = await integrate();
    const { runtimeId } = await createTestRuntime(seed.db, { accountId: s.accountId });
    const session = { runtimeId, connectionId: `test:${runtimeId}`, activeConnectionSeq: 1 };
    runtimeSessions.set(runtimeId, session);
    await connectTestRuntime(seed.db, runtimeId, { session });
    const execution = await hostExecutionTarget(seed.db, s.projectId);
    await seed.db
      .update(agents)
      .set({
        runtimeId,
        branchName: "b1",
        turnIncarnationId: randomUUID(),
        worktreePath: "/tmp/fence-checkout",
        executionRepo: execution.snapshot,
      })
      .where(eq(agents.id, s.coordinator.id));
    return { ...s, ref, runtimeId, integrationId, integrate };
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const revoke = (f: Fixture) =>
    setGitPatAccess(writer.db, {
      accountId: f.accountId,
      integrationId: f.integrationId,
      actorUserId: f.userId,
      lifecycleRevision: 0,
      accessRevision: 0,
      access: { mode: "selected_projects", projectIds: [] },
    });

  function pauseAtSend() {
    const entered = barrier(),
      release = barrier();
    const dispatched = vi.fn();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      entered.release();
      await release.wait;
      await runSendBoundary(args, dispatched);
      const command = args[1];
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
        result:
          command.type === "GitPush"
            ? { pushId: command.pushId, started: true }
            : { ok: true, value: { exists: true } },
      };
    });
    return {
      entered: entered.wait,
      release: () => {
        release.release();
      },
      dispatched,
    };
  }

  it.each(["revoked", "revoked with a replacement", "unchanged"] as const)(
    "revalidates the original PAT at the provider send boundary (grant %s)",
    async (status) => {
      const f = await fixture();
      const { anchor } = await requireRemoteSelection(first.db, f.ref);
      const provider = await createRemoteProvider(first.db, f.ref, anchor);
      const runtime = pauseAtSend();
      const pending = provider.checkBranch("main");
      const drained = Promise.allSettled([pending]);
      try {
        await Promise.race([runtime.entered, pending]);
        expect(runtime.dispatched).not.toHaveBeenCalled();
        if (status !== "unchanged") {
          await revoke(f);
          if (status === "revoked with a replacement") {
            const replacementId = await f.integrate();
            expect((await requireRemoteSelection(writer.db, f.ref)).anchor.integrationId).toBe(
              replacementId,
            );
          }
        }
      } finally {
        runtime.release();
        await drained;
      }
      if (status === "unchanged") {
        await expect(pending).resolves.toEqual({ exists: true });
        expect(runtime.dispatched).toHaveBeenCalledTimes(1);
      } else {
        await expect(pending).rejects.toBeInstanceOf(CoverageChangedError);
        expect(runtime.dispatched).not.toHaveBeenCalled();
      }
    },
  );

  it("fails a queued push without sending when its exact grant is revoked", async () => {
    const f = await fixture();
    const [project] = await seed.db.select().from(projects).where(eq(projects.id, f.projectId));
    if (!project) throw new Error("Missing project");
    const pushId = randomUUID();
    await expect(
      seed.db.transaction((tx) =>
        insertGitPushRequest(tx, {
          pushId,
          origin: "manual",
          taskId: f.taskId,
          project,
          coordinator: { id: f.coordinator.id, branchName: "b1" },
          runtimeId: f.runtimeId,
          ownerEffectId: null,
        }),
      ),
    ).resolves.toBe("inserted");
    await revoke(f);
    const runtime = pauseAtSend();
    runtime.release();
    await driveGitPush(first.db, pushId, { credential: { kind: "token" } });
    expect(runtime.dispatched).not.toHaveBeenCalled();
    const [row] = await seed.db
      .select()
      .from(gitPushRequests)
      .where(eq(gitPushRequests.id, pushId));
    expect(row).toMatchObject({ state: "failed", sendAttempts: 0 });
  });
});
