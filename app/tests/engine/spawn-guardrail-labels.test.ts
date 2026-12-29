import { requestHardDeletion } from "@/server/engine/hard-deletion";
/**
 * `executeSpawnWorker` at the SpawnAgent send.
 *
 * Guardrail labels include the name and reason in addition to command prefixes.
 *
 * Every credential the payload carries (its own repo and each linked repo) has
 * its coverage re-checked at the send, whichever caller dispatches it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { PGlite } from "@electric-sql/pglite";
import type { CoverageFence } from "@/lib/connection-label";
import {
  accountIntegrations,
  projectCommandGuardrails,
  projects,
  projectLinks,
  runtimes,
} from "@/server/db/schema";
import { dispatchSpawnFenced, executeSpawnWorker } from "@/server/engine/lifecycle";
import { CONNECTION_CHANGED_MESSAGE } from "@/server/git/coverage-changed-error";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { runtimeHasCapability } from "@/server/runtime/connection";
import { sessionAuthority, SessionSupersededError } from "@/server/runtime/session-authority";
import { type RuntimeCommandBody } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { bumpFakeAccessRevision, seedFakeIntegration } from "../helpers/fake-coverage";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { eq } from "drizzle-orm";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  runtimeHasCapability: vi.fn(() => true),
}));

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

let db: TestDb;
let pglite: PGlite;

beforeEach(async () => {
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
  ({ db, pglite } = await createTestDatabase());
});

afterEach(async () => {
  await destroyTestDatabase(pglite);
});

async function spawnGuardrailPolicy() {
  const s = await scaffoldTask(db);
  await db.insert(projectCommandGuardrails).values({
    id: ulid(),
    projectId: s.projectId,
    name: "no sleep",
    reason: "Poll readiness instead.",
    commandPrefix: ["sleep"],
    modelMatch: "",
    audienceMask: 63,
    enabled: true,
    position: 1,
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
  });
  await executeSpawnWorker({
    db,
    coordinatorRuntimeId: runtimeId,
    workerAgentId: s.coordinator.id,
    executionGeneration: 0,
    initialPrompt: "prompt",
    mcpSessionToken: "test-jwt",
    adapterType: "claude",
    model: "opus",
    autoResumeOnQuota: false,
  });
  const spawn = vi
    .mocked(sendRuntimeCommand)
    .mock.calls.map(([, command]) => command)
    .find((command) => command.type === "SpawnAgent");
  if (spawn?.type !== "SpawnAgent") throw new Error("no SpawnAgent command was sent");
  return spawn.config.guardrailPolicy;
}

describe("guardrail labels in the lifecycle spawn", () => {
  it("sends the name and reason to the runtime", async () => {
    expect(await spawnGuardrailPolicy()).toEqual({
      commandPrefixes: [["sleep"]],
      commandLabels: [{ name: "no sleep", reason: "Poll readiness instead." }],
    });
  });
});

describe("coverage at the lifecycle spawn send", () => {
  async function coveredSpawn() {
    const s = await scaffoldTask(db, {});
    await db
      .update(projects)
      .set({ managerRoleId: s.coordinatorRoleId })
      .where(eq(projects.id, s.projectId));
    await updateTaskPolicy(db, s.taskId, { kind: "manager" });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: s.accountId,
    });
    vi.mocked(runtimeHasCapability).mockReturnValue(true);
    await db
      .update(runtimes)
      .set({ activeConnectionId: "conn-live", activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtimeId));
    const target = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      repository: { repoUrl: "https://github.com/o/be", forgeRepoId: "398", defaultBranch: "main" },
    });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: target.projectId,
    });
    const own = await seedFakeIntegration(db, { accountId: s.accountId });
    const linked = await seedFakeIntegration(db, { accountId: s.accountId });
    const sent: RuntimeCommandBody[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent.push(args[1]);
      });
      return acceptRuntimeCommand(...args);
    });
    const fence = async (integrationId: string): Promise<CoverageFence> => {
      const [row] = await db
        .select({
          lifecycleRevision: accountIntegrations.lifecycleRevision,
          accessRevision: accountIntegrations.accessRevision,
        })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, integrationId));
      if (!row) throw new Error("integration vanished");
      return { integrationId, ...row };
    };
    const spawn = async (opts: {
      fenced: boolean;
      revokeBeforeSend?: string;
      connectionId?: string;
      deletionScope?: "account" | "project";
      noCredentials?: boolean;
    }) => {
      const ownFence = await fence(own);
      const linkedFence = await fence(linked);
      // Access edits commit after the credentials were issued, before the send.
      if (opts.revokeBeforeSend) await bumpFakeAccessRevision(db, opts.revokeBeforeSend);
      if (opts.deletionScope)
        await requestHardDeletion(db, {
          target:
            opts.deletionScope === "account"
              ? { kind: "account", accountId: s.accountId }
              : { kind: "project", accountId: s.accountId, projectId: s.projectId },
          actorUserId: s.userId,
          forceAbandonSlackCanvases: false,
          forceAbandonSlackTokens: false,
        });
      return executeSpawnWorker({
        db,
        coordinatorRuntimeId: runtimeId,
        workerAgentId: s.coordinator.id,
        executionGeneration: 0,
        initialPrompt: "prompt",
        mcpSessionToken: "test-jwt",
        adapterType: "claude",
        model: "opus",
        autoResumeOnQuota: false,
        authority: opts.connectionId
          ? sessionAuthority(runtimeId, opts.connectionId, 1)
          : undefined,
        gitConfig: opts.noCredentials
          ? undefined
          : {
              repoUrl: "https://github.com/o/r",
              verifiedOwner: {
                provider: "github",
                forgeOrigin: "https://github.com",
                repositoryId: "123",
              },
              gitToken: null,
              authScheme: null,
              worktree: { type: "Detached", parentBranch: "main" },
              coverageFence: ownFence,
            },
        linkedRepos: opts.noCredentials
          ? undefined
          : [
              {
                dirName: "be",
                credentialProjectId: target.projectId,
                repoUrl: "https://github.com/o/be",
                verifiedOwner: {
                  provider: "github",
                  forgeOrigin: "https://github.com",
                  repositoryId: "398",
                },
                gitToken: null,
                authScheme: null,
                defaultBranch: "main",
                coverageFence: linkedFence,
              },
            ],
        // Explicit fork owner or default manager/reviewer owner.
        spawnDispatchFence: opts.fenced
          ? (dispatch, coverageFences) =>
              dispatchSpawnFenced(
                db,
                {
                  agentId: s.coordinator.id,
                  taskId: s.taskId,
                  executionGeneration: 0,
                  coverageFences,
                },
                dispatch,
              )
          : undefined,
      });
    };
    return { own, linked, sent, spawn };
  }

  it.each(["account", "project"] as const)(
    "refuses %s deletion at explicit, default and credential-less sends",
    async (deletionScope) => {
      for (const mode of ["explicit", "default", "credential-less"] as const) {
        const { sent, spawn } = await coveredSpawn();
        await expect(
          spawn({
            fenced: mode === "explicit",
            noCredentials: mode === "credential-less",
            deletionScope,
          }),
        ).rejects.toThrow(/being deleted/i);
        expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);
      }
    },
  );

  it("sends while every credential is still covered, with the fences kept off the wire", async () => {
    const { sent, spawn } = await coveredSpawn();
    await spawn({ fenced: true });
    const command = sent.find((c) => c.type === "SpawnAgent");
    if (command?.type !== "SpawnAgent") throw new Error("no SpawnAgent command was sent");
    expect(command.gitConfig).not.toHaveProperty("coverageFence");
    expect(command.linkedRepos?.[0]).not.toHaveProperty("coverageFence");
  });

  it("refuses the fork spawn when its own credential lost coverage before the send", async () => {
    const { own, sent, spawn } = await coveredSpawn();
    await expect(spawn({ fenced: true, revokeBeforeSend: own })).rejects.toThrow(
      CONNECTION_CHANGED_MESSAGE,
    );
    expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);
  });

  it("refuses an unfenced spawn when a linked repo's credential lost coverage", async () => {
    const { linked, sent, spawn } = await coveredSpawn();
    await expect(spawn({ fenced: false, revokeBeforeSend: linked })).rejects.toThrow(
      CONNECTION_CHANGED_MESSAGE,
    );
    expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);
  });

  it("requires bound credentials and still fences credential-less spawn by session", async () => {
    const { sent, spawn } = await coveredSpawn();
    await expect(spawn({ fenced: false, connectionId: "conn-live" })).rejects.toThrow(
      /requires bound credential evidence/,
    );
    await expect(
      spawn({ fenced: false, connectionId: "conn-superseded", noCredentials: true }),
    ).rejects.toThrow(SessionSupersededError);
    expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);

    await spawn({ fenced: false, connectionId: "conn-live", noCredentials: true });
    expect(sent.filter((c) => c.type === "SpawnAgent")).toHaveLength(1);
  });
});
